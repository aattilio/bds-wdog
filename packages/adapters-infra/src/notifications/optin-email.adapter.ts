import type { OptInEmailChannelConfig } from "@parthenope/config-data";
import type {
  LoggerPort,
  NotificationPort,
  NotificationReceipt,
  PageChangedEvent,
} from "@parthenope/contracts";
import type { FetchLike } from "../http/resilient-http-fetcher.js";
import { renderTemplate } from "../template.js";
import { buildTemplateVariables } from "./format-event.js";

export interface OptInEmailAdapterOptions {
  readonly config: OptInEmailChannelConfig;
  readonly apiKey: string;
  readonly recipients: readonly string[];
  readonly userAgent: string;
  readonly logger: LoggerPort;
  readonly fetchFn?: FetchLike;
}

/**
 * Real email adapter for explicit opt-in recipients only. It calls a
 * Resend-compatible HTTP endpoint and forwards a deterministic idempotency key.
 * It never derives recipients from GitHub stars or from GitHub profile data.
 */
export class OptInEmailAdapter implements NotificationPort {
  public readonly channel = "optin-email" as const;
  public readonly provider: string;
  private readonly config: OptInEmailChannelConfig;
  private readonly apiKey: string;
  private readonly recipients: readonly string[];
  private readonly userAgent: string;
  private readonly logger: LoggerPort;
  private readonly fetchFn: FetchLike;

  public constructor(options: OptInEmailAdapterOptions) {
    this.config = options.config;
    this.provider = options.config.provider;
    this.apiKey = options.apiKey;
    this.recipients = options.recipients;
    this.userAgent = options.userAgent;
    this.logger = options.logger.child({ component: "optin-email-adapter" });
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  }

  public async notify(event: PageChangedEvent): Promise<NotificationReceipt> {
    const base = {
      channel: this.channel,
      provider: this.provider,
      eventId: event.eventId,
      targetUrl: event.targetUrl,
    } as const;
    if (this.recipients.length === 0) {
      return {
        ...base,
        status: "skipped",
        externalId: null,
        detail: "no explicit opt-in recipients configured",
      };
    }
    if (this.apiKey.length === 0) {
      return {
        ...base,
        status: "failed",
        externalId: null,
        detail: `missing email provider API key (${this.config.apiKeyEnv})`,
      };
    }

    const variables = buildTemplateVariables(event);
    const subject = renderTemplate(this.config.subjectTemplate, variables);
    const text = renderTemplate(this.config.textTemplate, variables);
    const idempotencyKey = renderTemplate(this.config.idempotencyKeyTemplate, variables);
    const payload: Record<string, unknown> = {
      from: this.config.from,
      to: [...this.recipients],
      subject,
      text,
    };
    if (this.config.replyTo !== null) {
      payload.reply_to = this.config.replyTo;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.config.timeoutMs);
    try {
      const response = await this.fetchFn(this.config.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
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
          detail: "email provider response exceeded maxResponseBytes",
        };
      }
      if (!response.ok) {
        const detail = `email provider HTTP ${response.status}: ${body.slice(0, 300)}`;
        this.logger.error("opt-in email delivery failed", {
          eventId: event.eventId,
          status: response.status,
          recipients: this.recipients.length,
        });
        return { ...base, status: "failed", externalId: null, detail };
      }
      let providerMessageId: string | null = null;
      try {
        const parsed: unknown = JSON.parse(body);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "id" in parsed &&
          typeof parsed.id === "string"
        ) {
          providerMessageId = parsed.id;
        }
      } catch {
        // A 2xx response without JSON is still a successful acceptance.
      }
      this.logger.info("opt-in email accepted by provider", {
        eventId: event.eventId,
        providerMessageId,
        recipients: this.recipients.length,
      });
      return {
        ...base,
        status: "delivered",
        externalId: providerMessageId,
        detail: `email accepted by ${this.provider} for ${this.recipients.length} explicit recipient(s)`,
      };
    } catch (error: unknown) {
      const isTimeout = error instanceof Error && error.name === "AbortError";
      const detail = isTimeout
        ? `email provider request timed out after ${this.config.timeoutMs}ms`
        : `email provider request failed: ${error instanceof Error ? error.message : String(error)}`;
      this.logger.error("opt-in email request error", { eventId: event.eventId, detail });
      return { ...base, status: "failed", externalId: null, detail };
    } finally {
      clearTimeout(timer);
    }
  }
}
