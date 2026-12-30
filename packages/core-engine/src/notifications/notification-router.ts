import type {
  EventObserver,
  LoggerPort,
  MetricsPort,
  NotificationChannel,
  NotificationPort,
  NotificationReceipt,
  NotificationReport,
  NotificationRouterPort,
  PageChangedEvent,
} from "@parthenope/contracts";

export interface NotificationRouterOptions {
  readonly name: string;
  readonly ports: readonly NotificationPort[];
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Observer that fans a PageChangedEvent out to every configured NotificationPort.
 * A failing adapter is converted into a failed receipt so that the other
 * channels still receive the event and the run report remains complete.
 */
export class NotificationRouter
  implements NotificationRouterPort, EventObserver<PageChangedEvent>
{
  public readonly name: string;
  public readonly ports: readonly NotificationPort[];
  private readonly logger: LoggerPort;
  private readonly metrics: MetricsPort;

  public constructor(options: NotificationRouterOptions) {
    this.name = options.name;
    this.ports = options.ports;
    this.logger = options.logger.child({ component: "notification-router" });
    this.metrics = options.metrics;
  }

  public async handle(event: PageChangedEvent): Promise<NotificationReport> {
    return this.notify(event);
  }

  public async notify(event: PageChangedEvent): Promise<NotificationReport> {
    const receipts = await Promise.all(
      this.ports.map((port) => this.deliver(port, event)),
    );
    for (const receipt of receipts) {
      this.metrics.increment("watchdog_notifications_total", 1, {
        channel: receipt.channel,
        status: receipt.status,
      });
      const logContext = {
        eventId: event.eventId,
        channel: receipt.channel,
        provider: receipt.provider,
        status: receipt.status,
        externalId: receipt.externalId,
      };
      if (receipt.status === "failed") {
        this.logger.error("notification delivery failed", { ...logContext, detail: receipt.detail });
      } else {
        this.logger.info("notification processed", { ...logContext, detail: receipt.detail });
      }
    }
    const report: NotificationReport = {
      eventId: event.eventId,
      receipts,
      ok: receipts.every((receipt) => receipt.status !== "failed"),
    };
    return report;
  }

  private async deliver(port: NotificationPort, event: PageChangedEvent): Promise<NotificationReceipt> {
    try {
      return await port.notify(event);
    } catch (error: unknown) {
      return {
        channel: port.channel,
        provider: port.provider,
        eventId: event.eventId,
        targetUrl: event.targetUrl,
        status: "failed",
        externalId: null,
        detail: `adapter threw: ${errorMessage(error)}`,
      };
    }
  }
}

export function isNotificationChannel(value: string): value is NotificationChannel {
  return value === "github-native" || value === "optin-email" || value === "ntfy" || value === "mock";
}
