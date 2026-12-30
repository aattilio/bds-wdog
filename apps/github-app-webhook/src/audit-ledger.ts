import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LoggerPort } from "@parthenope/contracts";

export interface AuditRecord {
  readonly receivedAt: string;
  readonly deliveryId: string;
  readonly event: string;
  readonly action: string | null;
  readonly sender: string | null;
  readonly repository: string | null;
  readonly outcome: "pong" | "recorded" | "ignored";
  readonly payloadSha256: string;
  readonly detail: string;
}

/**
 * Append-only JSONL ledger keyed by `X-GitHub-Delivery` for webhook idempotency.
 * Delivery IDs are loaded at startup so GitHub redeliveries are not duplicated.
 */
export class AuditLedger {
  private readonly filePath: string;
  private readonly logger: LoggerPort;
  private readonly seen = new Set<string>();

  public constructor(filePath: string, logger: LoggerPort) {
    this.filePath = filePath;
    this.logger = logger.child({ component: "webhook-audit-ledger" });
  }

  public async initialize(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error: unknown) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    let malformed = 0;
    for (const line of raw.split("\n")) {
      if (line.trim().length === 0) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "deliveryId" in parsed &&
          typeof parsed.deliveryId === "string"
        ) {
          this.seen.add(parsed.deliveryId);
        } else {
          malformed += 1;
        }
      } catch {
        malformed += 1;
      }
    }
    this.logger.info("webhook audit ledger loaded", {
      path: this.filePath,
      deliveryIds: this.seen.size,
      malformedLines: malformed,
    });
  }

  public has(deliveryId: string): boolean {
    return this.seen.has(deliveryId);
  }

  public async record(entry: AuditRecord): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    this.seen.add(entry.deliveryId);
  }
}
