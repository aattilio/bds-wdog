import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAppConfig } from "@parthenope/config-data";
import { FileSnapshotRepository, SnapshotStoreError } from "../src/index.js";
import { createStubLogger, makeSnapshot } from "./helpers.js";

const config = loadAppConfig();
const SOURCE_ID = "test-source";

const tempDirs: string[] = [];

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "watchdog-storage-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("FileSnapshotRepository", () => {
  it("returns null when no snapshot has been persisted yet", async () => {
    const repository = new FileSnapshotRepository({
      stateDir: await tempStateDir(),
      storage: config.storage,
    });
    await expect(repository.loadLatest(SOURCE_ID)).resolves.toBeNull();
  });

  it("persists latest.json atomically using the data-driven path templates", async () => {
    const stateDir = await tempStateDir();
    const logger = createStubLogger();
    const repository = new FileSnapshotRepository({
      stateDir,
      storage: config.storage,
      logger,
    });
    const snapshot = makeSnapshot({ sourceId: SOURCE_ID });

    expect(repository.latestPath(SOURCE_ID)).toBe(
      join(stateDir, "sources", SOURCE_ID, "latest.json"),
    );
    expect(repository.reportPath(SOURCE_ID)).toBe(
      join(stateDir, "sources", SOURCE_ID, "last-run.json"),
    );

    await repository.save(snapshot, { maxSnapshots: 5, keepHistory: true });

    expect(await repository.loadLatest(SOURCE_ID)).toEqual(snapshot);
    const latestDir = dirname(repository.latestPath(SOURCE_ID));
    const tempFiles = (await readdir(latestDir)).filter((name) => name.endsWith(".tmp"));
    expect(tempFiles).toEqual([]);
    expect(logger.entries.some((entry) => entry.message === "snapshot persisted")).toBe(true);
  });

  it("keeps a bounded history and does not duplicate equal snapshot ids", async () => {
    const stateDir = await tempStateDir();
    const repository = new FileSnapshotRepository({ stateDir, storage: config.storage });
    const retention = { maxSnapshots: 3, keepHistory: true };

    const snapshots = [1, 2, 3, 4, 5].map((index) =>
      makeSnapshot({
        sourceId: SOURCE_ID,
        snapshotId: `snapshot-${index}`,
        capturedAt: `2026-01-0${index}T10:00:00.000Z`,
      }),
    );
    for (const snapshot of snapshots) {
      await repository.save(snapshot, retention);
    }
    // Re-saving the same snapshot id must not create another history entry.
    await repository.save(
      makeSnapshot({
        sourceId: SOURCE_ID,
        snapshotId: "snapshot-5",
        capturedAt: "2026-01-05T10:00:00.000Z",
      }),
      retention,
    );

    const historyDir = join(stateDir, "sources", SOURCE_ID, "history");
    const historyFiles = (await readdir(historyDir)).filter((name) => name.endsWith(".json")).sort();
    expect(historyFiles).toHaveLength(3);
    expect(historyFiles).toEqual([
      "20260103T100000Z-snapshot-3.json",
      "20260104T100000Z-snapshot-4.json",
      "20260105T100000Z-snapshot-5.json",
    ]);
    const latest = await repository.loadLatest(SOURCE_ID);
    expect(latest?.snapshotId).toBe("snapshot-5");
  });

  it("can disable history retention while still storing latest.json", async () => {
    const stateDir = await tempStateDir();
    const repository = new FileSnapshotRepository({ stateDir, storage: config.storage });
    await repository.save(makeSnapshot({ sourceId: SOURCE_ID, snapshotId: "one" }), {
      maxSnapshots: 10,
      keepHistory: false,
    });
    await expect(
      readdir(join(stateDir, "sources", SOURCE_ID, "history")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect((await repository.loadLatest(SOURCE_ID))?.snapshotId).toBe("one");
  });

  it("fails explicitly on corrupted JSON or schema mismatch", async () => {
    const stateDir = await tempStateDir();
    const repository = new FileSnapshotRepository({ stateDir, storage: config.storage });
    const path = repository.latestPath(SOURCE_ID);

    const snapshot = makeSnapshot({ sourceId: SOURCE_ID });
    await repository.save(snapshot, { maxSnapshots: 1, keepHistory: false });
    await writeFile(path, "{not json", "utf8");
    await expect(repository.loadLatest(SOURCE_ID)).rejects.toThrow(SnapshotStoreError);

    await writeFile(path, JSON.stringify({ schemaVersion: 1, sourceId: SOURCE_ID }), "utf8");
    await expect(repository.loadLatest(SOURCE_ID)).rejects.toThrow(/schemaVersion 1/);

    const raw = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
    raw.sourceId = "another-source";
    await writeFile(path, JSON.stringify(raw), "utf8");
    await expect(repository.loadLatest(SOURCE_ID)).rejects.toThrow(SnapshotStoreError);
  });

  it("writes the latest snapshot JSON in a readable formatted form", async () => {
    const stateDir = await tempStateDir();
    const repository = new FileSnapshotRepository({ stateDir, storage: config.storage });
    const snapshot = makeSnapshot({ sourceId: SOURCE_ID, snapshotId: "formatted" });
    await repository.save(snapshot, { maxSnapshots: 1, keepHistory: false });
    const raw = await readFile(repository.latestPath(SOURCE_ID), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw)).toEqual(snapshot);
  });
});
