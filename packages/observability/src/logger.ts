import type { LogContext, LoggerPort } from "@parthenope/contracts";
import { createRedactor, type RedactionOptions, type Redactor } from "./redaction.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface JsonLoggerOptions {
  readonly serviceName: string;
  readonly level: LogLevel;
  readonly redaction: RedactionOptions;
  readonly sink: (line: string) => void;
  readonly bindings?: LogContext;
  readonly now?: () => Date;
}

export class JsonLogger implements LoggerPort {
  private readonly options: JsonLoggerOptions;
  private readonly redactor: Redactor;
  private readonly bindings: LogContext;

  public constructor(options: JsonLoggerOptions) {
    this.options = options;
    this.redactor = createRedactor(options.redaction);
    this.bindings = options.bindings ?? {};
  }

  public debug(message: string, context?: LogContext): void {
    this.write("debug", message, context);
  }

  public info(message: string, context?: LogContext): void {
    this.write("info", message, context);
  }

  public warn(message: string, context?: LogContext): void {
    this.write("warn", message, context);
  }

  public error(message: string, context?: LogContext): void {
    this.write("error", message, context);
  }

  public child(bindings: LogContext): LoggerPort {
    return new JsonLogger({
      ...this.options,
      bindings: { ...this.bindings, ...bindings },
    });
  }

  private write(level: LogLevel, message: string, context?: LogContext): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.options.level]) {
      return;
    }
    const now = this.options.now ?? (() => new Date());
    const redactedContext = this.redactor({
      ...this.bindings,
      ...(context ?? {}),
    });
    const extra =
      typeof redactedContext === "object" && redactedContext !== null && !Array.isArray(redactedContext)
        ? redactedContext
        : {};
    const record: Record<string, unknown> = {
      ...extra,
      timestamp: now().toISOString(),
      level,
      service: this.options.serviceName,
      message,
    };
    const redacted = record;
    let line: string;
    try {
      line = JSON.stringify(redacted);
    } catch {
      line = JSON.stringify({ level, service: this.options.serviceName, message: "[unserializable log]" });
    }
    this.options.sink(line);
  }
}
