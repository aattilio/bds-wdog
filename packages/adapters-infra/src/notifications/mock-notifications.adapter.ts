import type { MockChannelConfig } from "@parthenope/config-data";
import type {
  LoggerPort,
  NotificationPort,
  NotificationReceipt,
  PageChangedEvent,
} from "@parthenope/contracts";

export interface MockNotificationsGithubMailAdapterOptions {
  readonly config: MockChannelConfig;
  readonly logger: LoggerPort;
  /** Runtime environment (`NODE_ENV`); production is always rejected. */
  readonly runtimeEnv: string | undefined;
}

/**
 * Local/test-only simulation of both GitHub and email notifications.
 * It performs no network I/O and is refused when `NODE_ENV=production`.
 */
export class MockNotificationsGithubMailAdapter implements NotificationPort {
  public readonly channel = "mock" as const;
  public readonly provider: string;
  private readonly logger: LoggerPort;
  private readonly deliveries: NotificationReceipt[] = [];
  private readonly events: PageChangedEvent[] = [];

  public constructor(options: MockNotificationsGithubMailAdapterOptions) {
    if (options.runtimeEnv === "production") {
      throw new Error(
        "MockNotificationsGithubMailAdapter must never be used in production (NODE_ENV=production)",
      );
    }
    this.provider = options.config.provider;
    this.logger = options.logger.child({ component: "mock-notifications-adapter" });
  }

  public notify(event: PageChangedEvent): Promise<NotificationReceipt> {
    const receipt: NotificationReceipt = {
      channel: this.channel,
      provider: this.provider,
      eventId: event.eventId,
      targetUrl: event.targetUrl,
      status: "delivered",
      externalId: `mock:${event.eventId}`,
      detail: "simulated GitHub issue + email notification (no network I/O)",
    };
    this.deliveries.push(receipt);
    this.events.push(event);
    this.logger.info("mock notification recorded", {
      eventId: event.eventId,
      targetUrl: event.targetUrl,
    });
    return Promise.resolve(receipt);
  }

  public getDeliveries(): readonly NotificationReceipt[] {
    return [...this.deliveries];
  }

  public getEvents(): readonly PageChangedEvent[] {
    return [...this.events];
  }

  public reset(): void {
    this.deliveries.length = 0;
    this.events.length = 0;
  }
}
