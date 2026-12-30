import type { AppConfig } from "@parthenope/config-data";
import type {
  ClockPort,
  EventBusPort,
  LoggerPort,
  MetricsPort,
  NotificationReport,
  ObserverOutcome,
  PageChangedEvent,
  PageSnapshot,
  RunSummary,
  SnapshotExtractorPort,
  SnapshotRepositoryPort,
  StrategyDiff,
} from "@parthenope/contracts";
import type { DiffStrategy } from "../diff/diff-strategy.js";
import { hashJson } from "../hash.js";

export interface WatchPageDependencies {
  readonly config: AppConfig;
  readonly extractor: SnapshotExtractorPort;
  readonly repository: SnapshotRepositoryPort;
  readonly bus: EventBusPort<PageChangedEvent>;
  readonly strategies: readonly DiffStrategy[];
  readonly clock: ClockPort;
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
}

export interface WatchPageOptions {
  readonly dryRun?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNotificationReport(value: unknown): value is NotificationReport {
  return (
    isRecord(value) &&
    typeof value.eventId === "string" &&
    Array.isArray(value.receipts) &&
    typeof value.ok === "boolean"
  );
}

/**
 * Stable for retries of the same transition: it depends on the persisted previous
 * snapshot and the content-addressed current snapshot, never on "now".
 */
export function createEventId(previous: PageSnapshot, current: PageSnapshot): string {
  return hashJson({
    sourceId: current.sourceId,
    previousSnapshotId: previous.snapshotId,
    previousCapturedAt: previous.capturedAt,
    currentSnapshotId: current.snapshotId,
  });
}

export function buildPageChangedEvent(
  config: AppConfig,
  previous: PageSnapshot,
  current: PageSnapshot,
  diffs: readonly StrategyDiff[],
  detectedAt: string,
): PageChangedEvent {
  return {
    eventId: createEventId(previous, current),
    type: "PageChangedEvent",
    sourceId: config.source.id,
    sourceName: config.source.name,
    targetUrl: config.source.targetUrl,
    detectedAt,
    previousSnapshotId: previous.snapshotId,
    currentSnapshotId: current.snapshotId,
    title: current.title,
    diffs,
  };
}

export class WatchPageUseCase {
  private readonly deps: WatchPageDependencies;
  private readonly logger: LoggerPort;

  public constructor(deps: WatchPageDependencies) {
    this.deps = deps;
    this.logger = deps.logger.child({ component: "watch-page", sourceId: deps.config.source.id });
  }

  public async execute(options: WatchPageOptions = {}): Promise<RunSummary> {
    const dryRun = options.dryRun ?? false;
    const { config, extractor, repository, bus, strategies, clock, metrics } = this.deps;
    const source = config.source;
    const retention = config.storage.retention;
    const startedMs = clock.now().getTime();
    const labels = { source: source.id };
    metrics.increment("watchdog_runs_total", 1, labels);

    try {
      const previous = await repository.loadLatest(source.id);
      const outcome = await extractor.extract({
        previous,
        capturedAt: new Date(startedMs).toISOString(),
      });

      if (outcome.kind === "not-modified") {
        metrics.increment("watchdog_not_modified_total", 1, labels);
        this.logger.info("both resources answered 304 Not Modified", {
          previousSnapshotId: previous?.snapshotId ?? null,
        });
        return {
          sourceId: source.id,
          status: dryRun ? "dry-run-unchanged" : "unchanged",
          event: null,
          notificationReport: null,
          snapshotId: previous?.snapshotId ?? null,
        };
      }

      const current = outcome.snapshot;
      if (previous === null) {
        if (dryRun) {
          this.logger.info("dry run: baseline snapshot would be recorded", {
            snapshotId: current.snapshotId,
          });
          return {
            sourceId: source.id,
            status: "dry-run-baseline",
            event: null,
            notificationReport: null,
            snapshotId: current.snapshotId,
          };
        }
        await repository.save(current, retention);
        metrics.increment("watchdog_baselines_total", 1, labels);
        this.logger.info("baseline snapshot recorded; notifications are not sent for a baseline", {
          snapshotId: current.snapshotId,
        });
        return {
          sourceId: source.id,
          status: "baseline",
          event: null,
          notificationReport: null,
          snapshotId: current.snapshotId,
        };
      }

      const diffs = strategies.map((strategy) => strategy.diff(previous, current));
      const changedDiffs = diffs.filter((diff) => diff.changed);

      if (changedDiffs.length === 0) {
        if (!dryRun) {
          await repository.save(current, retention);
        }
        this.logger.info("no meaningful change detected", {
          snapshotId: current.snapshotId,
          strategies: diffs.map((diff) => ({ id: diff.strategyId, changed: diff.changed })),
        });
        return {
          sourceId: source.id,
          status: dryRun ? "dry-run-unchanged" : "unchanged",
          event: null,
          notificationReport: null,
          snapshotId: current.snapshotId,
        };
      }

      const event = buildPageChangedEvent(
        config,
        previous,
        current,
        changedDiffs,
        new Date(startedMs).toISOString(),
      );

      if (dryRun) {
        this.logger.info("dry run: change detected, notification and state persistence skipped", {
          eventId: event.eventId,
          targetUrl: event.targetUrl,
          changedStrategies: changedDiffs.map((diff) => diff.strategyId),
        });
        return {
          sourceId: source.id,
          status: "dry-run-would-notify",
          event,
          notificationReport: null,
          snapshotId: current.snapshotId,
        };
      }

      this.logger.info("change detected; publishing PageChangedEvent", {
        eventId: event.eventId,
        targetUrl: event.targetUrl,
        changedStrategies: changedDiffs.map((diff) => diff.strategyId),
      });
      metrics.increment("watchdog_changes_total", 1, labels);
      const outcomes = await bus.publish(event);
      const routerName = config.source.notification.router.name;
      const routerOutcome: ObserverOutcome | undefined = outcomes.find(
        (candidate) => candidate.observer === routerName,
      );
      const report =
        routerOutcome?.ok === true && isNotificationReport(routerOutcome.value)
          ? routerOutcome.value
          : null;

      if (!report?.ok) {
        metrics.increment("watchdog_notification_failures_total", 1, labels);
        this.logger.error(
          "notification routing failed; snapshot intentionally not advanced so the next run retries with the same eventId",
          {
            eventId: event.eventId,
            routerObserver: routerName,
            routerOutcome:
              routerOutcome === undefined
                ? "missing"
                : routerOutcome.ok
                  ? "returned-unexpected-value"
                  : routerOutcome.error instanceof Error
                    ? routerOutcome.error.message
                    : String(routerOutcome.error),
            failedChannels:
              report?.receipts
                .filter((receipt) => receipt.status === "failed")
                .map((receipt) => receipt.channel) ?? [],
          },
        );
        return {
          sourceId: source.id,
          status: "notification-failed",
          event,
          notificationReport: report,
          snapshotId: current.snapshotId,
        };
      }

      await repository.save(current, retention);
      this.logger.info("snapshot advanced and notifications routed", {
        eventId: event.eventId,
        snapshotId: current.snapshotId,
        receipts: report.receipts.map((receipt) => ({
          channel: receipt.channel,
          status: receipt.status,
        })),
      });
      return {
        sourceId: source.id,
        status: "changed",
        event,
        notificationReport: report,
        snapshotId: current.snapshotId,
      };
    } finally {
      metrics.observe("watchdog_run_duration_ms", clock.now().getTime() - startedMs, labels);
    }
  }
}
