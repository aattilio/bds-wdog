import { createHash } from "node:crypto";
import type { AppConfig } from "@parthenope/config-data";
import type { ClockPort, LoggerPort, MetricsPort } from "@parthenope/contracts";
import type { AuditLedger } from "./audit-ledger.js";

export interface WebhookResponse {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface WebhookProcessorOptions {
  readonly config: AppConfig;
  readonly ledger: AuditLedger;
  readonly clock: ClockPort;
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(container: unknown, key: string): string | null {
  if (!isRecord(container)) {
    return null;
  }
  const value = container[key];
  return typeof value === "string" ? value : null;
}

function readAction(payload: Record<string, unknown>): string | null {
  if (typeof payload.action === "string") {
    return payload.action;
  }
  // `repository_dispatch` payloads use `action` for the event_type, but some
  // senders also include `event_type`; support both compactly.
  if (typeof payload.event_type === "string") {
    return payload.event_type;
  }
  return null;
}

/**
 * Policy-driven webhook processor for `star`, `watch` and `repository_dispatch`.
 * The shipped policy is deliberately `audit-only`: GitHub does not expose
 * stargazer emails and a star is not a watch/issue subscription, so accepting
 * one here must never be reported as an email delivery.
 */
export class WebhookEventProcessor {
  private readonly config: AppConfig;
  private readonly ledger: AuditLedger;
  private readonly clock: ClockPort;
  private readonly logger: LoggerPort;
  private readonly metrics: MetricsPort;

  public constructor(options: WebhookProcessorOptions) {
    this.config = options.config;
    this.ledger = options.ledger;
    this.clock = options.clock;
    this.logger = options.logger.child({ component: "webhook-processor" });
    this.metrics = options.metrics;
  }

  public async process(
    eventName: string,
    deliveryId: string,
    rawBody: Buffer,
    payload: unknown,
  ): Promise<WebhookResponse> {
    const webhook = this.config.webhook;
    if (this.ledger.has(deliveryId)) {
      this.metrics.increment("watchdog_webhook_events_total", 1, {
        event: eventName,
        outcome: "duplicate",
      });
      return {
        status: 202,
        body: { accepted: true, duplicate: true, deliveryId, event: eventName, outcome: "duplicate" },
      };
    }

    if (!(webhook.handledEvents as readonly string[]).includes(eventName)) {
      this.metrics.increment("watchdog_webhook_events_total", 1, {
        event: eventName,
        outcome: "ignored-unhandled",
      });
      return {
        status: 202,
        body: { accepted: true, deliveryId, event: eventName, outcome: "ignored-unhandled" },
      };
    }

    if (!isRecord(payload)) {
      return {
        status: 400,
        body: { accepted: false, deliveryId, event: eventName, error: "payload must be a JSON object" },
      };
    }

    const receivedAt = this.clock.now().toISOString();
    const payloadSha256 = createHash("sha256").update(rawBody).digest("hex");
    const sender = readString(payload.sender, "login");
    const repository = readString(payload.repository, "full_name");
    const action = readAction(payload);
    const baseAudit = {
      receivedAt,
      deliveryId,
      event: eventName,
      action,
      sender,
      repository,
      payloadSha256,
    } as const;

    if (eventName === "ping") {
      await this.ledger.record({
        ...baseAudit,
        outcome: "pong",
        detail: "GitHub webhook ping acknowledged",
      });
      return {
        status: 200,
        body: { accepted: true, deliveryId, event: "ping", outcome: "pong" },
      };
    }

    if (eventName === "star") {
      const detail =
        action === "created"
          ? "star recorded for audit only; GitHub does not expose stargazer emails and a star is not a watch/issue subscription"
          : `star.${action ?? "unknown"} recorded for audit only`;
      if (action === "created") {
        this.metrics.increment("watchdog_star_events_total", 1, { action });
        this.metrics.increment("watchdog_star_not_email_deliverable_total", 1);
        this.logger.warn(
          "star event recorded: no email can be sent to the stargazer (use Watch or explicit opt-in email)",
          { deliveryId, sender, repository },
        );
      }
      return this.record(baseAudit, "recorded", detail, eventName, webhook.starPolicy.mode);
    }

    if (eventName === "watch") {
      const detail =
        action === "started"
          ? "watch.started recorded; GitHub itself sends repository notifications according to the user's watch settings"
          : `watch.${action ?? "unknown"} recorded for audit only`;
      if (action === "started") {
        this.metrics.increment("watchdog_watch_started_total", 1);
        this.logger.info("watch started: GitHub native notifications are controlled by GitHub", {
          deliveryId,
          sender,
          repository,
        });
      }
      return this.record(baseAudit, "recorded", detail, eventName, webhook.watchPolicy.mode);
    }

    // repository_dispatch
    const eventType = action;
    if (eventType === null || !webhook.dispatchPolicy.allowedEventTypes.includes(eventType)) {
      const detail = `repository_dispatch ignored: event_type "${eventType ?? "missing"}" is not in dispatchPolicy.allowedEventTypes`;
      this.logger.warn("repository_dispatch event type not allowed", { deliveryId, eventType });
      return this.record(baseAudit, "ignored", detail, eventName, webhook.dispatchPolicy.mode);
    }
    const detail = `repository_dispatch "${eventType}" recorded; audit-only policy performs no outbound notification`;
    return this.record(baseAudit, "recorded", detail, eventName, webhook.dispatchPolicy.mode);
  }

  private async record(
    base: {
      readonly receivedAt: string;
      readonly deliveryId: string;
      readonly event: string;
      readonly action: string | null;
      readonly sender: string | null;
      readonly repository: string | null;
      readonly payloadSha256: string;
    },
    outcome: "recorded" | "ignored",
    detail: string,
    eventName: string,
    policyMode: string,
  ): Promise<WebhookResponse> {
    await this.ledger.record({ ...base, outcome, detail });
    this.metrics.increment("watchdog_webhook_events_total", 1, {
      event: eventName,
      outcome,
    });
    this.logger.info("webhook event processed", {
      deliveryId: base.deliveryId,
      event: eventName,
      action: base.action,
      sender: base.sender,
      outcome,
      policy: policyMode,
    });
    return {
      status: 202,
      body: {
        accepted: true,
        deliveryId: base.deliveryId,
        event: eventName,
        action: base.action,
        outcome,
        policy: policyMode,
        detail,
      },
    };
  }
}
