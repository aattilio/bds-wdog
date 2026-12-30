import { describe, expect, it } from "vitest";
import { loadAppConfig } from "@parthenope/config-data";
import type {
  EventBusPort,
  EventObserver,
  ExtractionInput,
  NotificationReport,
  ObserverOutcome,
  PageChangedEvent,
  PageSnapshot,
  SnapshotExtractionOutcome,
  SnapshotExtractorPort,
  SnapshotRepositoryPort,
  SnapshotRetention,
} from "@parthenope/contracts";
import {
  createDiffStrategies,
  InMemoryEventBus,
  WatchPageUseCase,
} from "../src/index.js";
import { createTestLogger, createTestMetrics, makeSnapshot } from "./fixtures.js";

class FakeExtractor implements SnapshotExtractorPort {
  public calls: ExtractionInput[] = [];
  public outcome: SnapshotExtractionOutcome = { kind: "not-modified" };

  public extract(input: ExtractionInput): Promise<SnapshotExtractionOutcome> {
    this.calls.push(input);
    return Promise.resolve(this.outcome);
  }
}

class FakeRepository implements SnapshotRepositoryPort {
  public latest: PageSnapshot | null = null;
  public saved: PageSnapshot[] = [];

  public loadLatest(): Promise<PageSnapshot | null> {
    return Promise.resolve(this.latest);
  }

  public save(snapshot: PageSnapshot, retention: SnapshotRetention): Promise<void> {
    void retention;
    this.saved.push(snapshot);
    this.latest = snapshot;
    return Promise.resolve();
  }
}

function successReport(event: PageChangedEvent): NotificationReport {
  return {
    eventId: event.eventId,
    ok: true,
    receipts: [
      {
        channel: "github-native",
        provider: "test",
        eventId: event.eventId,
        targetUrl: event.targetUrl,
        status: "delivered",
        externalId: "issue-1",
        detail: "ok",
      },
    ],
  };
}

function failureReport(event: PageChangedEvent): NotificationReport {
  return {
    eventId: event.eventId,
    ok: false,
    receipts: [
      {
        channel: "github-native",
        provider: "test",
        eventId: event.eventId,
        targetUrl: event.targetUrl,
        status: "failed",
        externalId: null,
        detail: "simulated failure",
      },
    ],
  };
}

function setup(options: { readonly report?: (event: PageChangedEvent) => NotificationReport } = {}) {
  const config = loadAppConfig();
  const extractor = new FakeExtractor();
  const repository = new FakeRepository();
  const bus = new InMemoryEventBus<PageChangedEvent>();
  const published: PageChangedEvent[] = [];
  const observer: EventObserver<PageChangedEvent> = {
    name: config.source.notification.router.name,
    handle: (event) => {
      published.push(event);
      return options.report === undefined ? successReport(event) : options.report(event);
    },
  };
  bus.subscribe(observer);
  const metrics = createTestMetrics();
  const logger = createTestLogger();
  const useCase = new WatchPageUseCase({
    config,
    extractor,
    repository,
    bus,
    strategies: createDiffStrategies(config.source.diff),
    clock: { now: () => new Date("2026-01-02T10:00:00.000Z") },
    logger,
    metrics,
  });
  return { config, extractor, repository, bus, published, metrics, logger, useCase };
}

describe("WatchPageUseCase", () => {
  it("records a baseline on first run without publishing any event", async () => {
    const ctx = setup();
    const current = makeSnapshot({ sourceId: ctx.config.source.id, targetUrl: ctx.config.source.targetUrl });
    ctx.extractor.outcome = { kind: "snapshot", snapshot: current };

    const summary = await ctx.useCase.execute();

    expect(summary.status).toBe("baseline");
    expect(summary.event).toBeNull();
    expect(summary.snapshotId).toBe(current.snapshotId);
    expect(ctx.repository.saved).toEqual([current]);
    expect(ctx.published).toEqual([]);
    expect(ctx.metrics.increments.some((entry) => entry.name === "watchdog_baselines_total")).toBe(true);
  });

  it("returns unchanged for 304 Not Modified without saving", async () => {
    const ctx = setup();
    ctx.repository.latest = makeSnapshot({ snapshotId: "existing" });
    ctx.extractor.outcome = { kind: "not-modified" };

    const summary = await ctx.useCase.execute();

    expect(summary).toMatchObject({ status: "unchanged", event: null, snapshotId: "existing" });
    expect(ctx.repository.saved).toEqual([]);
    expect(ctx.published).toEqual([]);
  });

  it("saves a refreshed snapshot without notifying when strategies see no change", async () => {
    const ctx = setup();
    const previous = makeSnapshot({ sourceId: ctx.config.source.id, targetUrl: ctx.config.source.targetUrl });
    ctx.repository.latest = previous;
    const current = { ...previous, capturedAt: "2026-01-02T10:00:00.000Z" };
    ctx.extractor.outcome = { kind: "snapshot", snapshot: current };

    const summary = await ctx.useCase.execute();

    expect(summary.status).toBe("unchanged");
    expect(ctx.repository.saved).toEqual([current]);
    expect(ctx.published).toEqual([]);
  });

  it("publishes PageChangedEvent, routes notifications and advances the snapshot on success", async () => {
    const ctx = setup();
    const previous = makeSnapshot({
      sourceId: ctx.config.source.id,
      targetUrl: ctx.config.source.targetUrl,
      snapshotId: "prev-snapshot",
    });
    ctx.repository.latest = previous;
    const current = makeSnapshot({
      sourceId: ctx.config.source.id,
      targetUrl: ctx.config.source.targetUrl,
      snapshotId: "curr-snapshot",
      domText: "Prima riga\nSeconda riga modificata",
      metadata: { ...previous.metadata, dataModifica: 1_700_000_000_001 },
      attachments: previous.attachments,
    });
    ctx.extractor.outcome = { kind: "snapshot", snapshot: current };

    const summary = await ctx.useCase.execute();

    expect(summary.status).toBe("changed");
    expect(summary.event?.targetUrl).toBe(ctx.config.source.targetUrl);
    expect(summary.event?.diffs.map((diff) => diff.strategyId)).toEqual(["content-text", "metadata"]);
    expect(summary.notificationReport?.ok).toBe(true);
    expect(ctx.published).toHaveLength(1);
    expect(ctx.published[0]?.eventId).toBe(summary.event?.eventId);
    expect(ctx.repository.saved).toEqual([current]);
  });

  it("keeps eventId stable across retries of the same transition", async () => {
    const ctx = setup({ report: failureReport });
    const previous = makeSnapshot({ sourceId: ctx.config.source.id, snapshotId: "prev-snapshot" });
    ctx.repository.latest = previous;
    const current = makeSnapshot({
      sourceId: ctx.config.source.id,
      snapshotId: "curr-snapshot",
      domText: "testo cambiato",
      attachments: previous.attachments,
    });
    ctx.extractor.outcome = { kind: "snapshot", snapshot: current };

    const first = await ctx.useCase.execute();
    const second = await ctx.useCase.execute();

    expect(first.status).toBe("notification-failed");
    expect(second.status).toBe("notification-failed");
    expect(first.event?.eventId).toBeDefined();
    expect(second.event?.eventId).toBe(first.event?.eventId);
    expect(ctx.repository.saved).toEqual([]);
  });

  it("does not advance the snapshot when notification routing fails", async () => {
    const ctx = setup({ report: failureReport });
    const previous = makeSnapshot({ sourceId: ctx.config.source.id, snapshotId: "prev-snapshot" });
    ctx.repository.latest = previous;
    const current = makeSnapshot({
      sourceId: ctx.config.source.id,
      snapshotId: "curr-snapshot",
      domText: "testo cambiato",
      attachments: previous.attachments,
    });
    ctx.extractor.outcome = { kind: "snapshot", snapshot: current };

    const summary = await ctx.useCase.execute();

    expect(summary.status).toBe("notification-failed");
    expect(summary.notificationReport?.ok).toBe(false);
    expect(ctx.repository.saved).toEqual([]);
    expect(ctx.repository.latest).toBe(previous);
    expect(ctx.published).toHaveLength(1);
    expect(ctx.metrics.increments.some((entry) => entry.name === "watchdog_notification_failures_total")).toBe(true);
    expect(ctx.logger.entries.some((entry) => entry.level === "error" && entry.message.includes("not advanced"))).toBe(true);
  });

  it("fails the run if the router observer did not return a report", async () => {
    const config = loadAppConfig();
    const extractor = new FakeExtractor();
    const repository = new FakeRepository();
    const previous = makeSnapshot({ sourceId: config.source.id, targetUrl: config.source.targetUrl });
    repository.latest = previous;
    extractor.outcome = {
      kind: "snapshot",
      snapshot: makeSnapshot({
        sourceId: config.source.id,
        targetUrl: config.source.targetUrl,
        snapshotId: "next",
        domText: "changed",
        attachments: previous.attachments,
      }),
    };
    const bus: EventBusPort<PageChangedEvent> = {
      subscribe: () => () => undefined,
      publish: (): Promise<readonly ObserverOutcome[]> =>
        Promise.resolve([{ observer: "someone-else", ok: true, value: null }]),
    };
    const useCase = new WatchPageUseCase({
      config,
      extractor,
      repository,
      bus,
      strategies: createDiffStrategies(config.source.diff),
      clock: { now: () => new Date("2026-01-02T10:00:00.000Z") },
      logger: createTestLogger(),
      metrics: createTestMetrics(),
    });

    const summary = await useCase.execute();

    expect(summary.status).toBe("notification-failed");
    expect(summary.notificationReport).toBeNull();
    expect(repository.saved).toEqual([]);
  });

  it("dry-run never saves, publishes or notifies", async () => {
    const ctx = setup();
    const previous = makeSnapshot({ sourceId: ctx.config.source.id, snapshotId: "prev-snapshot" });
    ctx.repository.latest = previous;
    const current = makeSnapshot({
      sourceId: ctx.config.source.id,
      snapshotId: "curr-snapshot",
      domText: "testo cambiato",
      attachments: previous.attachments,
    });
    ctx.extractor.outcome = { kind: "snapshot", snapshot: current };

    const summary = await ctx.useCase.execute({ dryRun: true });

    expect(summary.status).toBe("dry-run-would-notify");
    expect(summary.event?.diffs.length).toBeGreaterThan(0);
    expect(summary.notificationReport).toBeNull();
    expect(ctx.repository.saved).toEqual([]);
    expect(ctx.published).toEqual([]);
  });

  it("dry-run reports a baseline without touching state", async () => {
    const ctx = setup();
    ctx.extractor.outcome = {
      kind: "snapshot",
      snapshot: makeSnapshot({ sourceId: ctx.config.source.id, targetUrl: ctx.config.source.targetUrl }),
    };
    const summary = await ctx.useCase.execute({ dryRun: true });
    expect(summary.status).toBe("dry-run-baseline");
    expect(ctx.repository.saved).toEqual([]);
  });
});
