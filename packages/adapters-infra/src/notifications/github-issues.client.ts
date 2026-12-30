import type { GithubConfig } from "@parthenope/config-data";
import type { ClockPort, LoggerPort, RetryPolicy } from "@parthenope/contracts";
import type { FetchLike, SleepFn } from "../http/resilient-http-fetcher.js";

export class GitHubApiError extends Error {
  public readonly status: number | null;
  public readonly rateLimited: boolean;
  public readonly url: string;

  public constructor(
    message: string,
    options: { status: number | null; rateLimited: boolean; url: string; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "GitHubApiError";
    this.status = options.status;
    this.rateLimited = options.rateLimited;
    this.url = options.url;
  }
}

export interface GitHubIssue {
  readonly number: number;
  readonly htmlUrl: string;
  readonly title: string;
  readonly body: string | null;
}

export interface ListIssuesParams {
  readonly labels: readonly string[];
  readonly state: "all" | "open" | "closed";
  readonly perPage: number;
}

export interface CreateIssueParams {
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly assignees?: readonly string[];
}

export interface ListStargazersParams {
  readonly perPage: number;
  readonly page: number;
}

export interface GitHubIssuesClientOptions {
  readonly config: GithubConfig;
  readonly owner: string;
  readonly repository: string;
  readonly token: string;
  readonly userAgent: string;
  readonly clock: ClockPort;
  readonly logger: LoggerPort;
  readonly fetchFn?: FetchLike;
  readonly sleep?: SleepFn;
  readonly random?: () => number;
}

const defaultSleep: SleepFn = (milliseconds) =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIssue(value: unknown): GitHubIssue {
  if (
    !isRecord(value) ||
    typeof value.number !== "number" ||
    typeof value.html_url !== "string" ||
    typeof value.title !== "string"
  ) {
    throw new GitHubApiError("Unexpected GitHub issue payload", {
      status: null,
      rateLimited: false,
      url: "github",
    });
  }
  const body = value.body;
  return {
    number: value.number,
    htmlUrl: value.html_url,
    title: value.title,
    body: typeof body === "string" ? body : null,
  };
}

function parseRetryAfterMs(value: string | null, nowMs: number): number | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs);
}

function errorMessageFromBody(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed) && typeof parsed.message === "string") {
      return parsed.message;
    }
  } catch {
    // Non-JSON error body: fall through to a bounded raw preview.
  }
  return body.slice(0, 200);
}

/**
 * Small GitHub REST client for issues with explicit timeout, bounded retries
 * and primary/secondary rate-limit handling (`Retry-After`, `X-RateLimit-*`).
 */
export class GitHubIssuesClient {
  private readonly config: GithubConfig;
  private readonly owner: string;
  private readonly repository: string;
  private readonly token: string;
  private readonly userAgent: string;
  private readonly clock: ClockPort;
  private readonly logger: LoggerPort;
  private readonly fetchFn: FetchLike;
  private readonly sleep: SleepFn;
  private readonly random: () => number;

  public constructor(options: GitHubIssuesClientOptions) {
    this.config = options.config;
    this.owner = options.owner;
    this.repository = options.repository;
    this.token = options.token;
    this.userAgent = options.userAgent;
    this.clock = options.clock;
    this.logger = options.logger.child({ component: "github-issues-client" });
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
  }

  public async listIssues(params: ListIssuesParams): Promise<readonly GitHubIssue[]> {
    const query = new URLSearchParams({
      state: params.state,
      labels: params.labels.join(","),
      per_page: String(params.perPage),
      sort: "created",
      direction: "desc",
    });
    const payload = await this.request("GET", `${this.issuesUrl()}?${query.toString()}`);
    if (!Array.isArray(payload)) {
      throw new GitHubApiError("Unexpected GitHub issue list payload", {
        status: null,
        rateLimited: false,
        url: this.issuesUrl(),
      });
    }
    return payload.map(parseIssue);
  }

  public async createIssue(params: CreateIssueParams): Promise<GitHubIssue> {
    const assignees = params.assignees ?? [];
    const payload = await this.request("POST", this.issuesUrl(), {
      title: params.title,
      body: params.body,
      labels: params.labels,
      ...(assignees.length === 0 ? {} : { assignees }),
    });
    return parseIssue(payload);
  }

  public async listStargazers(params: ListStargazersParams): Promise<readonly string[]> {
    const query = new URLSearchParams({
      per_page: String(params.perPage),
      page: String(params.page),
    });
    const payload = await this.request(
      "GET",
      `${this.repoUrl("/stargazers")}?${query.toString()}`,
    );
    if (!Array.isArray(payload)) {
      throw new GitHubApiError("Unexpected GitHub stargazers payload", {
        status: null,
        rateLimited: false,
        url: this.repoUrl("/stargazers"),
      });
    }
    const logins: string[] = [];
    for (const entry of payload) {
      if (isRecord(entry) && typeof entry.login === "string" && entry.login.length > 0) {
        logins.push(entry.login);
      }
    }
    return logins;
  }

  private repoUrl(suffix: string): string {
    const base = this.config.apiBaseUrl.replace(/\/+$/, "");
    return `${base}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repository)}${suffix}`;
  }

  private issuesUrl(): string {
    return this.repoUrl("/issues");
  }

  private backoff(policy: RetryPolicy, attempt: number): number {
    const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
    const jitter = exponential * policy.jitterRatio * (this.random() * 2 - 1);
    return Math.max(0, Math.round(exponential + jitter));
  }

  private async request(method: "GET" | "POST", url: string, body?: unknown): Promise<unknown> {
    const retry = this.config.request.retry;

    for (let attempt = 1; ; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, this.config.request.timeoutMs);
      try {
        const headers: Record<string, string> = {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.token}`,
          "X-GitHub-Api-Version": this.config.apiVersion,
          "User-Agent": this.userAgent,
        };
        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
        }
        const init: RequestInit = {
          method,
          headers,
          signal: controller.signal,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        };
        const response = await this.fetchFn(url, init);
        const text = await response.text();
        if (Buffer.byteLength(text, "utf8") > this.config.request.maxResponseBytes) {
          throw new GitHubApiError("GitHub response exceeded maxResponseBytes", {
            status: response.status,
            rateLimited: false,
            url,
          });
        }

        if (response.ok) {
          if (text.length === 0) {
            return null;
          }
          try {
            return JSON.parse(text) as unknown;
          } catch (error: unknown) {
            throw new GitHubApiError("GitHub returned invalid JSON", {
              status: response.status,
              rateLimited: false,
              url,
              cause: error,
            });
          }
        }

        const rateLimited = this.isRateLimited(response);
        const waitMs = rateLimited ? this.rateLimitWaitMs(response) : null;
        if (rateLimited && waitMs !== null && attempt < retry.maxAttempts) {
          if (waitMs > retry.maxRetryAfterMs) {
            throw new GitHubApiError(
              `GitHub rate limit wait ${waitMs}ms exceeds maxRateLimitWaitMs=${retry.maxRetryAfterMs}`,
              { status: response.status, rateLimited: true, url },
            );
          }
          this.logger.warn("GitHub rate limit encountered; waiting before retry", {
            status: response.status,
            attempt,
            maxAttempts: retry.maxAttempts,
            waitMs,
          });
          await this.sleep(waitMs);
          continue;
        }

        const retryableStatus = statusIsRetryable(response.status, retry.retryableStatuses, rateLimited);
        if (retryableStatus && !rateLimited && attempt < retry.maxAttempts) {
          const delay = this.backoff(retry, attempt);
          this.logger.warn("retrying GitHub request after server error", {
            status: response.status,
            attempt,
            maxAttempts: retry.maxAttempts,
            waitMs: delay,
          });
          await this.sleep(delay);
          continue;
        }

        throw new GitHubApiError(
          `GitHub API ${response.status}: ${errorMessageFromBody(text)}`,
          { status: response.status, rateLimited, url },
        );
      } catch (error: unknown) {
        if (error instanceof GitHubApiError) {
          throw error;
        }
        const isTimeout = error instanceof Error && error.name === "AbortError";
        if (!retry.retryOnNetworkError || attempt >= retry.maxAttempts) {
          throw new GitHubApiError(
            isTimeout
              ? `GitHub request timed out after ${this.config.request.timeoutMs}ms`
              : `GitHub request failed: ${error instanceof Error ? error.message : String(error)}`,
            { status: null, rateLimited: false, url, cause: error },
          );
        }
        const delay = this.backoff(retry, attempt);
        this.logger.warn("retrying GitHub request after network error", {
          attempt,
          maxAttempts: retry.maxAttempts,
          waitMs: delay,
        });
        await this.sleep(delay);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private isRateLimited(response: Response): boolean {
    if (response.status !== 403 && response.status !== 429) {
      return false;
    }
    return (
      response.status === 429 ||
      response.headers.get("x-ratelimit-remaining") === "0" ||
      response.headers.get("retry-after") !== null
    );
  }

  private rateLimitWaitMs(response: Response): number | null {
    const nowMs = this.clock.now().getTime();
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), nowMs);
    if (retryAfterMs !== null) {
      return retryAfterMs;
    }
    const reset = response.headers.get("x-ratelimit-reset");
    if (reset !== null && /^\d+$/.test(reset)) {
      return Math.max(0, Number(reset) * 1000 - nowMs);
    }
    return null;
  }
}

function statusIsRetryable(
  status: number,
  retryableStatuses: readonly number[],
  rateLimited: boolean,
): boolean {
  if (status === 403 && !rateLimited) {
    return false;
  }
  return retryableStatuses.includes(status);
}
