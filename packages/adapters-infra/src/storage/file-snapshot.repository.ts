import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { StorageConfig } from "@parthenope/config-data";
import type {
  LoggerPort,
  PageSnapshot,
  SnapshotRepositoryPort,
  SnapshotRetention,
} from "@parthenope/contracts";
import { renderTemplate } from "../template.js";

export class SnapshotStoreError extends Error {
  public constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SnapshotStoreError";
  }
}

export interface FileSnapshotRepositoryOptions {
  readonly stateDir: string;
  readonly storage: StorageConfig;
  readonly logger?: LoggerPort;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPersistedSnapshot(value: unknown, sourceId: string): value is PageSnapshot {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    value.sourceId === sourceId &&
    typeof value.snapshotId === "string" &&
    typeof value.capturedAt === "string" &&
    typeof value.pageHtmlSha256 === "string" &&
    typeof value.contentHtmlSha256 === "string" &&
    typeof value.domText === "string" &&
    typeof value.domTextSha256 === "string" &&
    typeof value.title === "string" &&
    isRecord(value.metadata) &&
    Array.isArray(value.attachments) &&
    isRecord(value.validators)
  );
}

function compactTimestamp(isoTimestamp: string): string {
  return isoTimestamp.replaceAll("-", "").replaceAll(":", "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * Stores a content-addressed snapshot under `stateDir`, plus a bounded history
 * (for artifact/debug inspection). Writes to `latest.json` are atomic.
 */
export class FileSnapshotRepository implements SnapshotRepositoryPort {
  private readonly stateDir: string;
  private readonly storage: StorageConfig;
  private readonly logger: LoggerPort | undefined;

  public constructor(options: FileSnapshotRepositoryOptions) {
    this.stateDir = options.stateDir;
    this.storage = options.storage;
    this.logger = options.logger;
  }

  public latestPath(sourceId: string): string {
    return resolve(
      this.stateDir,
      renderTemplate(this.storage.snapshotFileTemplate, { sourceId }),
    );
  }

  public reportPath(sourceId: string): string {
    return resolve(
      this.stateDir,
      renderTemplate(this.storage.reportFileTemplate, { sourceId }),
    );
  }

  public async loadLatest(sourceId: string): Promise<PageSnapshot | null> {
    const path = this.latestPath(sourceId);
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error: unknown) {
      if (isRecord(error) && error.code === "ENOENT") {
        return null;
      }
      throw new SnapshotStoreError(`Cannot read snapshot at ${path}`, { cause: error });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      throw new SnapshotStoreError(`Corrupted snapshot JSON at ${path}`, { cause: error });
    }
    if (!isPersistedSnapshot(parsed, sourceId)) {
      throw new SnapshotStoreError(`Snapshot at ${path} does not match schemaVersion 1`);
    }
    return parsed;
  }

  public async save(snapshot: PageSnapshot, retention: SnapshotRetention): Promise<void> {
    const latest = this.latestPath(snapshot.sourceId);
    await mkdir(dirname(latest), { recursive: true });

    const previous = await this.loadLatest(snapshot.sourceId);
    if (retention.keepHistory && previous?.snapshotId !== snapshot.snapshotId) {
      await this.writeHistory(snapshot, retention.maxSnapshots);
    }

    const temporary = join(dirname(latest), `.${randomUUID()}.tmp`);
    await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    await rename(temporary, latest);
    this.logger?.info("snapshot persisted", {
      snapshotId: snapshot.snapshotId,
      path: latest,
    });
  }

  private historyPath(snapshot: PageSnapshot): string {
    return resolve(
      this.stateDir,
      renderTemplate(this.storage.historyFileTemplate, {
        sourceId: snapshot.sourceId,
        timestamp: compactTimestamp(snapshot.capturedAt),
        snapshotId: snapshot.snapshotId,
      }),
    );
  }

  private async writeHistory(snapshot: PageSnapshot, maxSnapshots: number): Promise<void> {
    const historyPath = this.historyPath(snapshot);
    await mkdir(dirname(historyPath), { recursive: true });
    await writeFile(historyPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");

    const historyDirectory = dirname(historyPath);
    const entries = await readdir(historyDirectory, { withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    const excess = files.length - maxSnapshots;
    if (excess <= 0) {
      return;
    }
    for (const file of files.slice(0, excess)) {
      await unlink(join(historyDirectory, file));
    }
    this.logger?.debug("snapshot history pruned", { removed: excess, kept: maxSnapshots });
  }
}
