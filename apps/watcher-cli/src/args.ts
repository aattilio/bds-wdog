export const DEFAULT_STATE_DIR = ".watchdog-state";

export class CliUsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export interface CliArgs {
  readonly configPath: string | null;
  readonly stateDir: string;
  readonly dryRun: boolean;
  readonly testNotification: boolean;
  readonly help: boolean;
}

export interface CliEnvironment {
  readonly WATCHDOG_STATE_DIR?: string | undefined;
}

export function parseArgs(argv: readonly string[], env: CliEnvironment): CliArgs {
  let configPath: string | null = null;
  let stateDir = env.WATCHDOG_STATE_DIR ?? DEFAULT_STATE_DIR;
  let dryRun = false;
  let testNotification = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) {
      continue;
    }
    switch (argument) {
      case "--":
        // Tolerate the separator forwarded by `pnpm <script> -- <args>`.
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--test-notification":
        testNotification = true;
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      case "--config": {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new CliUsageError("--config requires a file path");
        }
        configPath = value;
        index += 1;
        break;
      }
      case "--state-dir": {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new CliUsageError("--state-dir requires a directory path");
        }
        stateDir = value;
        index += 1;
        break;
      }
      default:
        throw new CliUsageError(`Unknown argument: ${argument}`);
    }
  }

  return { configPath, stateDir, dryRun, testNotification, help };
}

export const USAGE = `Parthenope Watchdog - CLI

Usage:
  pnpm watchdog [options]
  pnpm watchdog -- [options]   (also accepted)

Options:
  --config <path>      Path to the validated JSON data catalog
                       (default: packages/config-data/sources/uniparthenope.json)
  --state-dir <path>   Directory for snapshots and run reports
                       (default: $WATCHDOG_STATE_DIR or .watchdog-state)
  --dry-run            Fetch, extract and diff without saving state or notifying
  --test-notification  Send a synthetic event through the configured channels
                       to verify delivery; does not fetch or modify state
  --help, -h           Show this help

Exit codes:
  0  success, baseline recorded or no change
  1  configuration, network, extraction or persistence error
  2  change detected but at least one notification channel failed
`;
