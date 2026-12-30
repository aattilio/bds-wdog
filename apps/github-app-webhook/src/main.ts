import { resolve } from "node:path";
import { defaultConfigPath, loadAppConfig } from "@parthenope/config-data";
import { InMemoryMetrics, JsonLogger } from "@parthenope/observability";
import { createWebhookRuntime } from "./server.js";

interface WebhookCliArgs {
  readonly configPath: string | null;
  readonly stateDir: string;
  readonly portOverride: number | null;
  readonly help: boolean;
}

const WEBHOOK_USAGE = `Parthenope Watchdog - GitHub App webhook receiver

Usage:
  pnpm webhook -- [options]

Options:
  --config <path>      Path to the validated JSON data catalog
  --state-dir <path>   Directory for the append-only audit ledger
                       (default: .watchdog-state)
  --port <number>      Override webhook.port from config-data
  --help, -h           Show this help

Required environment:
  GITHUB_WEBHOOK_SECRET (name configured in webhook.secretEnv)
`;

class UsageError extends Error {}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new UsageError("--port requires an integer between 1 and 65535");
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new UsageError("--port requires an integer between 1 and 65535");
  }
  return port;
}

function parseWebhookArgs(argv: readonly string[]): WebhookCliArgs {
  let configPath: string | null = null;
  let stateDir = ".watchdog-state";
  let portOverride: number | null = null;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    switch (argument) {
      case "--":
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      case "--config": {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new UsageError("--config requires a file path");
        }
        configPath = value;
        index += 1;
        break;
      }
      case "--state-dir": {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new UsageError("--state-dir requires a directory path");
        }
        stateDir = value;
        index += 1;
        break;
      }
      case "--port": {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new UsageError("--port requires an integer between 1 and 65535");
        }
        portOverride = parsePort(value);
        index += 1;
        break;
      }
      default:
        throw new UsageError(`Unknown argument: ${String(argument)}`);
    }
  }
  return { configPath, stateDir, portOverride, help };
}

async function main(): Promise<number> {
  let args: WebhookCliArgs;
  try {
    args = parseWebhookArgs(process.argv.slice(2));
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${WEBHOOK_USAGE}`);
    return 1;
  }
  if (args.help) {
    process.stdout.write(WEBHOOK_USAGE);
    return 0;
  }
  try {
    const config = args.configPath === null ? loadAppConfig() : loadAppConfig(args.configPath);
    const secret = process.env[config.webhook.secretEnv] ?? "";
    const logger = new JsonLogger({
      serviceName: config.observability.serviceName,
      level: config.observability.level,
      redaction: config.observability.redaction,
      sink: (line) => {
        process.stderr.write(`${line}\n`);
      },
    });
    const runtime = await createWebhookRuntime({
      config,
      secret,
      stateDir: resolve(args.stateDir),
      clock: { now: () => new Date() },
      logger,
      metrics: new InMemoryMetrics(),
    });
    const port = args.portOverride ?? config.webhook.port;
    await new Promise<void>((resolveListen, rejectListen) => {
      runtime.server.once("error", rejectListen);
      runtime.server.listen(port, config.webhook.host, () => {
        runtime.server.off("error", rejectListen);
        resolveListen();
      });
    });
    const address = runtime.server.address();
    logger.info("GitHub webhook receiver listening", {
      host: config.webhook.host,
      port: typeof address === "object" && address !== null ? address.port : port,
      path: config.webhook.path,
      healthPath: config.webhook.healthPath,
      config: args.configPath ?? defaultConfigPath(),
      policy: "audit-only: star/watch/repository_dispatch never send emails",
    });

    const shutdown = (signal: string): void => {
      logger.info("shutting down webhook receiver", { signal });
      void runtime.close().then(
        () => {
          process.exitCode = 0;
        },
        (error: unknown) => {
          logger.error("error during shutdown", {
            error: error instanceof Error ? error.message : String(error),
          });
          process.exitCode = 1;
        },
      );
    };
    process.once("SIGINT", () => {
      shutdown("SIGINT");
    });
    process.once("SIGTERM", () => {
      shutdown("SIGTERM");
    });
    return 0;
  } catch (error: unknown) {
    process.stderr.write(
      `${JSON.stringify({
        level: "error",
        event: "webhook_startup_failed",
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      })}\n`,
    );
    return 1;
  }
}

process.exitCode = await main();
