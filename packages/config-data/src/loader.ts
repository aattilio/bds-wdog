import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { appConfigSchema, type AppConfig } from "./schema.js";

export interface ConfigIssue {
  readonly path: string;
  readonly message: string;
}

export class ConfigValidationError extends Error {
  public readonly issues: readonly ConfigIssue[];
  public readonly configPath: string;

  public constructor(configPath: string, issues: readonly ConfigIssue[]) {
    const details = issues
      .map((issue) => `${issue.path.length > 0 ? issue.path : "<root>"}: ${issue.message}`)
      .join("; ");
    super(`Invalid configuration at ${configPath}: ${details}`);
    this.name = "ConfigValidationError";
    this.configPath = configPath;
    this.issues = issues;
  }
}

/**
 * Bootstrap path to the shipped data catalog. Everything else (URLs, regexes,
 * thresholds, templates) is read from that JSON file.
 */
export function defaultConfigPath(): string {
  return fileURLToPath(new URL("../sources/uniparthenope.json", import.meta.url));
}

export function parseAppConfig(raw: unknown, origin = "<memory>"): AppConfig {
  const parsed = appConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    }));
    throw new ConfigValidationError(origin, issues);
  }
  return parsed.data;
}

export function loadAppConfig(configPath: string = defaultConfigPath()): AppConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigValidationError(configPath, [
      { path: "<file>", message: `Cannot read/parse JSON: ${reason}` },
    ]);
  }
  return parseAppConfig(raw, configPath);
}
