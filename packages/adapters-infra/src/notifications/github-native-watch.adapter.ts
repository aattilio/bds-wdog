import type { GithubConfig, GithubNativeChannelConfig } from "@parthenope/config-data";
import type {
  ClockPort,
  LoggerPort,
  NotificationPort,
  NotificationReceipt,
  PageChangedEvent,
} from "@parthenope/contracts";
import type { FetchLike, SleepFn } from "../http/resilient-http-fetcher.js";
import { renderTemplate } from "../template.js";
import { buildTemplateVariables } from "./format-event.js";
import { GitHubIssuesClient, type GitHubIssue } from "./github-issues.client.js";

export interface GithubNativeWatchAdapterOptions {
  readonly config: GithubNativeChannelConfig;
  readonly github: GithubConfig;
  readonly owner: string;
  readonly repository: string;
  readonly token: string;
  readonly tokenEnvName: string;
  readonly userAgent: string;
  readonly clock: ClockPort;
  readonly logger: LoggerPort;
  readonly fetchFn?: FetchLike;
  readonly sleep?: SleepFn;
  readonly random?: () => number;
}

interface IssueDraft {
  readonly marker: string;
  readonly title: string;
  readonly body: string;
}

/**
 * Real GitHub-native adapter: opens (or deduplicates) an issue in the configured
 * repository. GitHub then delivers its own notification emails according to each
 * user's Watch settings. Stargazers are mentioned in groups of at most
 * `stargazers.mentionsPerIssue`; when the list exceeds that size the event is
 * split across multiple issues, each carrying its own deterministic marker so a
 * retry only creates the missing parts.
 */
export class GithubNativeWatchAdapter implements NotificationPort {
  public readonly channel = "github-native" as const;
  public readonly provider: string;
  private readonly config: GithubNativeChannelConfig;
  private readonly client: GitHubIssuesClient;
  private readonly token: string;
  private readonly tokenEnvName: string;
  private readonly logger: LoggerPort;

  public constructor(options: GithubNativeWatchAdapterOptions) {
    this.config = options.config;
    this.provider = options.config.provider;
    this.token = options.token;
    this.tokenEnvName = options.tokenEnvName;
    this.logger = options.logger.child({ component: "github-native-watch-adapter" });
    this.client = new GitHubIssuesClient({
      config: options.github,
      owner: options.owner,
      repository: options.repository,
      token: options.token,
      userAgent: options.userAgent,
      clock: options.clock,
      logger: options.logger,
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
      ...(options.random === undefined ? {} : { random: options.random }),
    });
  }

  public async notify(event: PageChangedEvent): Promise<NotificationReceipt> {
    const base = {
      channel: this.channel,
      provider: this.provider,
      eventId: event.eventId,
      targetUrl: event.targetUrl,
    } as const;
    if (this.token.length === 0) {
      return {
        ...base,
        status: "failed",
        externalId: null,
        detail: `missing GitHub token (${this.tokenEnvName})`,
      };
    }

    try {
      const variables = buildTemplateVariables(event);
      const baseMarker = renderTemplate(this.config.dedupeMarkerTemplate, variables);
      const existing = await this.client.listIssues({
        labels: [this.config.dedupeLabel],
        state: this.config.searchState,
        perPage: this.config.searchPerPage,
      });
      const existingBase = existing.find((issue) => issue.body?.includes(baseMarker) === true);
      if (existingBase !== undefined) {
        this.logger.info("native issue already exists; skipping duplicate creation", {
          eventId: event.eventId,
          issue: existingBase.number,
        });
        return {
          ...base,
          status: "duplicate",
          externalId: existingBase.htmlUrl,
          detail: `equivalent GitHub issue #${existingBase.number} already exists`,
        };
      }

      let stargazerLogins: readonly string[] = [];
      if (this.config.stargazers.enabled) {
        try {
          stargazerLogins = await this.fetchStargazerLogins();
        } catch (error: unknown) {
          this.logger.warn("could not fetch stargazers; continuing without stargazer mentions", {
            eventId: event.eventId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const chunks = this.chunkLogins(stargazerLogins);
      const drafts = this.buildDrafts(chunks, variables);
      const labels = this.config.labels.includes(this.config.dedupeLabel)
        ? this.config.labels
        : [...this.config.labels, this.config.dedupeLabel];

      const created: GitHubIssue[] = [];
      const skipped: GitHubIssue[] = [];
      for (const draft of drafts) {
        const duplicate = existing.find((issue) => issue.body?.includes(draft.marker) === true);
        if (duplicate !== undefined) {
          skipped.push(duplicate);
          continue;
        }
        const issue = await this.client.createIssue({
          title: draft.title,
          body: draft.body,
          labels,
          assignees: this.config.assignees,
        });
        created.push(issue);
        this.logger.info("GitHub issue created for native watchers", {
          eventId: event.eventId,
          issue: issue.number,
          htmlUrl: issue.htmlUrl,
          assignees: this.config.assignees,
        });
      }

      if (created.length === 0) {
        const duplicate = skipped[0];
        if (duplicate === undefined) {
          throw new Error("no GitHub issue drafts were generated");
        }
        this.logger.info("native issue already exists; skipping duplicate creation", {
          eventId: event.eventId,
          issue: duplicate.number,
        });
        return {
          ...base,
          status: "duplicate",
          externalId: duplicate.htmlUrl,
          detail: `equivalent GitHub issue #${duplicate.number} already exists`,
        };
      }

      const first = created[0] ?? skipped[0];
      if (first === undefined) {
        throw new Error("no GitHub issue was created or found");
      }
      const issueList = [...created, ...skipped].map((issue) => `#${issue.number}`).join(", ");
      const detail =
        drafts.length > 1
          ? `GitHub issues ${issueList} created (${String(drafts.length)} parts, up to ${String(this.config.stargazers.mentionsPerIssue)} stargazer mentions each); GitHub notifies mentioned users`
          : this.config.assignees.length > 0
            ? `GitHub issue #${first.number} created and assigned to ${this.config.assignees.join(", ")}; GitHub notifies assignees and watchers`
            : `GitHub issue #${first.number} created; GitHub notifies users watching this repository for issues`;
      return {
        ...base,
        status: "delivered",
        externalId: first.htmlUrl,
        detail,
      };
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.error("GitHub native notification failed", {
        eventId: event.eventId,
        error: detail,
      });
      return {
        ...base,
        status: "failed",
        externalId: null,
        detail,
      };
    }
  }

  private buildDrafts(
    chunks: readonly (readonly string[])[],
    variables: Readonly<Record<string, string>>,
  ): readonly IssueDraft[] {
    const settings = this.config.stargazers;
    const baseMarker = renderTemplate(this.config.dedupeMarkerTemplate, variables);
    const baseTitle = renderTemplate(this.config.titleTemplate, variables);
    const assigneeMentions = this.config.assignees.map((login) => `@${login}`).join(" ");
    const extraMentions = this.config.extraMentions.join(" ");
    const multi = chunks.length > 1;

    return chunks.map((logins, index) => {
      const chunkNumber = index + 1;
      const chunkVariables = {
        ...variables,
        chunkNumber: String(chunkNumber),
        chunkCount: String(chunks.length),
      };
      const marker = multi
        ? renderTemplate(settings.partMarkerTemplate, chunkVariables)
        : baseMarker;
      const title = multi
        ? `${baseTitle}${renderTemplate(settings.partTitleSuffixTemplate, chunkVariables)}`
        : baseTitle;
      let body = renderTemplate(this.config.bodyTemplate, {
        ...variables,
        dedupeMarker: marker,
        assigneeMentions,
        extraMentions,
      });
      if (logins.length > 0) {
        body = `${body}${renderTemplate(settings.mentionTemplate, {
          mentions: logins.map((login) => `@${login}`).join(" "),
          count: String(logins.length),
        })}`;
      }
      if (!body.includes(marker)) {
        body = `${body}\n\n${marker}`;
      }
      return { marker, title, body };
    });
  }

  private chunkLogins(logins: readonly string[]): readonly (readonly string[])[] {
    const settings = this.config.stargazers;
    const maxTotal = settings.mentionsPerIssue * settings.maxIssues;
    if (logins.length > maxTotal) {
      this.logger.warn("stargazer mention cap reached; remaining stargazers are skipped", {
        fetched: logins.length,
        cap: maxTotal,
      });
    }
    const limited = logins.slice(0, maxTotal);
    if (limited.length === 0) {
      return [[]];
    }
    const chunks: string[][] = [];
    for (let offset = 0; offset < limited.length; offset += settings.mentionsPerIssue) {
      chunks.push(limited.slice(offset, offset + settings.mentionsPerIssue));
    }
    return chunks;
  }

  private async fetchStargazerLogins(): Promise<readonly string[]> {
    const settings = this.config.stargazers;
    const maxTotal = settings.mentionsPerIssue * settings.maxIssues;
    const seen = new Set<string>(this.config.assignees.map((login) => login.toLowerCase()));
    for (const mention of this.config.extraMentions) {
      if (mention.startsWith("@") && !mention.includes("/")) {
        seen.add(mention.slice(1).toLowerCase());
      }
    }
    const logins: string[] = [];
    for (let page = 1; page <= settings.maxPages; page += 1) {
      const batch = await this.client.listStargazers({
        perPage: settings.perPage,
        page,
      });
      for (const login of batch) {
        const key = login.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          logins.push(login);
        }
        if (logins.length >= maxTotal) {
          break;
        }
      }
      if (batch.length < settings.perPage || logins.length >= maxTotal) {
        break;
      }
    }
    return logins;
  }
}
