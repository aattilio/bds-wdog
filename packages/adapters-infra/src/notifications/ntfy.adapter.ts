import type { NtfyChannelConfig } from "@parthenope/config-data";
import type {
  LoggerPort,
  NotificationPort,
  NotificationReceipt,
  PageChangedEvent,
} from "@parthenope/contracts";
import type { FetchLike } from "../http/resilient-http-fetcher.js";
import { renderTemplate } from "../template.js";
import { buildTemplateVariables } from "./format-event.js";

export interface NtfyAdapterOptions {
  readonly config: NtfyChannelConfig;
  readonly topic: string;
  readonly userAgent: string;
  readonly logger: LoggerPort;
  readonly fetchFn?: FetchLike;
}

const NTFY_TOPIC_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Free push notification adapter for ntfy-compatible servers. The topic is
 * supplied from a secret environment variable; if absent the channel is
 * skipped so the zero-config setup keeps working. The topic is never logged.
 */
export class NtfyAdapter implements NotificationPort {
  public readonly channel = "ntfy" as const;
  public readonly provider: string;
  private readonly config: NtfyChannelConfig;
  private readonly topic: string;
  private readonly userAgent: string;
  private readonly logger: LoggerPort;
  private readonly fetchFn: FetchLike;

  public constructor(options: NtfyAdapterOptions) {
    this.config = options.config;
    this.provider = options.config.provider;
    this.topic = options.topic.trim();
    this.userAgent = options.userAgent;
    this.logger = options.logger.child({ component: "ntfy-adapter" });
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  }

  public async notify(event: PageChangedEvent): Promise<NotificationReceipt> {
    const base = {
      channel: this.channel,
      provider: this.provider,
      eventId: event.eventId,
      targetUrl: event.targetUrl,
    } as const;
    if (this.topic.length === 0) {
      return {
        ...base,
        status: "skipped",
        externalId: null,
        detail: `no ntfy topic configured (${this.config.topicEnv})`,
      };
    }
    if (!NTFY_TOPIC_PATTERN.test(this.topic)) {
      return {
        ...base,
        status: "failed",
        externalId: null,
        detail: `invalid ntfy topic in ${this.config.topicEnv}: expected 1-64 chars of [A-Za-z0-9_-]`,
      };
    }

    const variables = buildTemplateVariables(event);
    const title = renderTemplate(this.config.titleTemplate, variables);
    const message = renderTemplate(this.config.textTemplate, variables);
    const click = renderTemplate(this.config.clickTemplate, variables);
    const payload = {
      topic: this.topic,
      title,
      message,
      priority: this.config.priority,
      tags: this.config.tags,
      click,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.config.timeoutMs);
    try {
      const response = await this.fetchFn(this.config.endpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": this.userAgent,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > this.config.maxResponseBytes) {
        return {
          ...base,
          status: "failed",
          externalId: null,
          detail: "ntfy response exceeded maxResponseBytes",
        };
      }
      if (!response.ok) {
        const detail = `ntfy HTTP ${response.status}: ${body.slice(0, 300)}`;
        this.logger.error("ntfy notification failed", {
          eventId: event.eventId,
          status: response.status,
        });
        return { ...base, status: "failed", externalId: null, detail };
      }
      let messageId: string | null = null;
      try {
        const parsed: unknown = JSON.parse(body);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "id" in parsed &&
          typeof parsed.id === "string"
        ) {
          messageId = parsed.id;
        }
      } catch {
        // A 2xx response without JSON is still a successful acceptance.
      }
      this.logger.info("ntfy push accepted by server", {
        eventId: event.eventId,
        messageId,
      });
      return {
        ...base,
        status: "delivered",
        externalId: messageId,
        detail: `ntfy push accepted by ${this.provider}`,
      };
    } catch (error: unknown) {
      const isTimeout = error instanceof Error && error.name === "AbortError";
      const detail = isTimeout
        ? `ntfy request timed out after ${this.config.timeoutMs}ms`
        : `ntfy request failed: ${error instanceof Error ? error.message : String(error)}`;
      this.logger.error("ntfy request error", { eventId: event.eventId, detail });
      return { ...base, status: "failed", externalId: null, detail };
    } finally {
      clearTimeout(timer);
    }
  }
}
