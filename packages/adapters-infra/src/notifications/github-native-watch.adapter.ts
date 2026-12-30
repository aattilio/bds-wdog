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
import { GitHubIssuesClient } from "./github-issues.client.js";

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

/**
 * Real GitHub-native adapter: opens (or deduplicates) an issue in the configured
 * repository. GitHub then delivers its own notification emails according to each
 * user's Watch settings. A star alone does not enable issue notifications, and
 * this adapter never claims to know or email a stargazer's private address.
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
      const marker = renderTemplate(this.config.dedupeMarkerTemplate, variables);
      const title = renderTemplate(this.config.titleTemplate, variables);
      const assigneeMentions = this.config.assignees.map((login) => `@${login}`).join(" ");
      let body = renderTemplate(this.config.bodyTemplate, {
        ...variables,
        dedupeMarker: marker,
        assigneeMentions,
        extraMentions: this.config.extraMentions.join(" "),
      });
      if (!body.includes(marker)) {
        body = `${body}\n\n${marker}`;
      }

      const existing = await this.client.listIssues({
        labels: [this.config.dedupeLabel],
        state: this.config.searchState,
        perPage: this.config.searchPerPage,
      });
      const duplicate = existing.find((issue) => issue.body?.includes(marker) === true);
      if (duplicate !== undefined) {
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

      if (this.config.stargazers.enabled) {
        try {
          const stargazerMentions = await this.buildStargazerMentions();
          if (stargazerMentions.length > 0) {
            body = `${body}${stargazerMentions}`;
          }
        } catch (error: unknown) {
          this.logger.warn("could not fetch stargazers; continuing without stargazer mentions", {
            eventId: event.eventId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const labels = this.config.labels.includes(this.config.dedupeLabel)
        ? this.config.labels
        : [...this.config.labels, this.config.dedupeLabel];
      const issue = await this.client.createIssue({
        title,
        body,
        labels,
        assignees: this.config.assignees,
      });
      this.logger.info("GitHub issue created for native watchers", {
        eventId: event.eventId,
        issue: issue.number,
        htmlUrl: issue.htmlUrl,
        assignees: this.config.assignees,
      });
      return {
        ...base,
        status: "delivered",
        externalId: issue.htmlUrl,
        detail:
          this.config.assignees.length > 0
            ? `GitHub issue #${issue.number} created and assigned to ${this.config.assignees.join(", ")}; GitHub notifies assignees and watchers`
            : `GitHub issue #${issue.number} created; GitHub notifies users watching this repository for issues`,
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

  private async buildStargazerMentions(): Promise<string> {
    const settings = this.config.stargazers;
    const seen = new Set<string>(this.config.assignees.map((login) => login.toLowerCase()));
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
        if (logins.length >= settings.maxMentions) {
          break;
        }
      }
      if (batch.length < settings.perPage || logins.length >= settings.maxMentions) {
        break;
      }
    }
    if (logins.length === 0) {
      return "";
    }
    return renderTemplate(settings.mentionTemplate, {
      mentions: logins.map((login) => `@${login}`).join(" "),
      count: String(logins.length),
    });
  }
}
