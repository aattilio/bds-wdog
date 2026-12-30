import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  createNotificationComposition,
  FileSnapshotRepository,
  ResilientHttpFetcher,
  systemClock,
  UniparthenopeSnapshotExtractor,
} from "@parthenope/adapters-infra";
import { defaultConfigPath, loadAppConfig, type AppConfig } from "@parthenope/config-data";
import type {
  LoggerPort,
  MetricsSnapshot,
  PageChangedEvent,
  RunSummary,
} from "@parthenope/contracts";
import {
  createDiffStrategies,
  InMemoryEventBus,
  WatchPageUseCase,
} from "@parthenope/core-engine";
import { InMemoryMetrics, JsonLogger } from "@parthenope/observability";
import { parseArgs, USAGE, type CliArgs } from "./args.js";

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly now?: () => Date;
}

export interface RunReport {
  readonly generatedAt: string;
  readonly summary: RunSummary;
  readonly metrics: MetricsSnapshot;
}

async function persistReport(
  repository: FileSnapshotRepository,
  config: AppConfig,
  report: RunReport,
): Promise<string> {
  const path = repository.reportPath(config.source.id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return path;
}

function buildLogger(config: AppConfig, io: CliIo): JsonLogger {
  return new JsonLogger({
    serviceName: config.observability.serviceName,
    level: config.observability.level,
    redaction: config.observability.redaction,
    sink: (line) => {
      io.stderr(line);
    },
    ...(io.now === undefined ? {} : { now: io.now }),
  });
}

async function sendTestNotification(
  config: AppConfig,
  io: CliIo,
  logger: LoggerPort,
  metrics: InMemoryMetrics,
  clock: ReturnType<typeof systemClock>,
): Promise<number> {
  const composition = createNotificationComposition({
    config,
    env: io.env,
    clock,
    logger,
    metrics,
  });
  logger.info("test-notification mode: sending synthetic event without touching state", {
    channels: composition.selectedChannels,
  });
  if (composition.mockAdapter !== null) {
    logger.warn("MOCK notification adapter is active: no real GitHub issue or ntfy push is sent");
  }
  const now = (io.now ?? (() => new Date()))();
  const event: PageChangedEvent = {
    eventId: `test-${now.getTime()}`,
    type: "PageChangedEvent",
    sourceId: config.source.id,
    sourceName: config.source.name,
    targetUrl: config.source.targetUrl,
    detectedAt: now.toISOString(),
    previousSnapshotId: "test-previous",
    currentSnapshotId: "test-current",
    title: `Test notifica: ${config.source.name}`,
    diffs: [
      {
        strategyId: "test-notification",
        kind: "html-hash",
        changed: true,
        summary: "Evento sintetico per verificare la consegna del canale",
        details: [
          {
            field: "test",
            kind: "modified",
            before: "stato precedente simulato",
            after: "stato aggiornato simulato",
          },
        ],
      },
    ],
  };
  const report = await composition.router.notify(event);
  io.stdout(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 2;
}

async function execute(args: CliArgs, config: AppConfig, io: CliIo): Promise<number> {
  const logger: LoggerPort = buildLogger(config, io);
  const metrics = new InMemoryMetrics();
  const clock = systemClock();
  if (args.testNotification) {
    return sendTestNotification(config, io, logger, metrics, clock);
  }
  const fetcher = new ResilientHttpFetcher({
    clock,
    logger: logger.child({ component: "http-fetcher" }),
  });
  const extractor = new UniparthenopeSnapshotExtractor({ config, fetcher, logger });
  const repository = new FileSnapshotRepository({
    stateDir: args.stateDir,
    storage: config.storage,
    logger,
  });
  const bus = new InMemoryEventBus<PageChangedEvent>();

  if (!args.dryRun) {
    const composition = createNotificationComposition({
      config,
      env: io.env,
      clock,
      logger,
      metrics,
    });
    bus.subscribe(composition.router);
    logger.info("notification channels selected", {
      channels: composition.selectedChannels,
    });
    if (composition.mockAdapter !== null) {
      logger.warn("MOCK notification adapter is active: no real GitHub issue or ntfy push is sent");
    }
  } else {
    logger.info("dry-run mode: no state writes and no notifications");
  }

  const useCase = new WatchPageUseCase({
    config,
    extractor,
    repository,
    bus,
    strategies: createDiffStrategies(config.source.diff),
    clock,
    logger,
    metrics,
  });
  const summary = await useCase.execute({ dryRun: args.dryRun });
  const now = io.now ?? (() => new Date());
  const report: RunReport = {
    generatedAt: now().toISOString(),
    summary,
    metrics: metrics.snapshot(),
  };

  if (!args.dryRun) {
    const reportPath = await persistReport(repository, config, report);
    io.stdout(JSON.stringify({ ...report, reportPath }, null, 2));
  } else {
    io.stdout(JSON.stringify(report, null, 2));
  }

  if (summary.status === "changed") {
    return 0;
  }
  if (summary.status === "notification-failed") {
    return 2;
  }
  return 0;
}

/**
 * Testable CLI entry. Returns the process exit code instead of terminating the
 * process so it can be exercised in-process by tests.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv, io.env);
  } catch (error: unknown) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 1;
  }
  if (args.help) {
    io.stdout(USAGE);
    return 0;
  }
  try {
    const config =
      args.configPath === null ? loadAppConfig() : loadAppConfig(args.configPath);
    return await execute(args, config, io);
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`${JSON.stringify({ level: "error", event: "watchdog_cli_failed", name, message })}\n`);
    return 1;
  }
}

export { defaultConfigPath };
