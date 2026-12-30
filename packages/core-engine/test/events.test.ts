import { describe, expect, it } from "vitest";
import type {
  NotificationChannel,
  NotificationPort,
  NotificationReceipt,
  PageChangedEvent,
} from "@parthenope/contracts";
import { InMemoryEventBus, NotificationRouter } from "../src/index.js";
import { createTestLogger, createTestMetrics, makeSnapshot } from "./fixtures.js";

function makeEvent(): PageChangedEvent {
  const previous = makeSnapshot({ snapshotId: "prev" });
  const current = makeSnapshot({ snapshotId: "curr" });
  return {
    eventId: "event-1",
    type: "PageChangedEvent",
    sourceId: previous.sourceId,
    sourceName: "Fonte di prova",
    targetUrl: previous.targetUrl,
    detectedAt: "2026-01-02T10:00:00.000Z",
    previousSnapshotId: previous.snapshotId,
    currentSnapshotId: current.snapshotId,
    title: current.title,
    diffs: [
      {
        strategyId: "content-text",
        kind: "dom-text",
        changed: true,
        summary: "Normalized DOM text changed (+1/-1 lines)",
        details: [{ field: "domText", kind: "modified", before: "uno", after: "due" }],
      },
    ],
  };
}

function receipt(channel: NotificationChannel, event: PageChangedEvent, status: NotificationReceipt["status"]): NotificationReceipt {
  return {
    channel,
    provider: "test-provider",
    eventId: event.eventId,
    targetUrl: event.targetUrl,
    status,
    externalId: null,
    detail: "test",
  };
}

describe("InMemoryEventBus (Observer / Pub-Sub)", () => {
  it("delivers the event to every subscriber and collects returned values", async () => {
    const bus = new InMemoryEventBus<number>();
    const seen: string[] = [];
    bus.subscribe({ name: "a", handle: (value) => { seen.push(`a:${value}`); return value * 2; } });
    bus.subscribe({ name: "b", handle: (value) => { seen.push(`b:${value}`); return Promise.resolve(value + 1); } });
    const outcomes = await bus.publish(21);
    expect(seen.sort()).toEqual(["a:21", "b:21"]);
    expect(outcomes).toEqual([
      { observer: "a", ok: true, value: 42 },
      { observer: "b", ok: true, value: 22 },
    ]);
  });

  it("isolates a throwing subscriber from the others", async () => {
    const bus = new InMemoryEventBus<string>();
    bus.subscribe({ name: "broken", handle: () => { throw new Error("boom"); } });
    bus.subscribe({ name: "healthy", handle: () => "ok" });
    const outcomes = await bus.publish("event");
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({ observer: "broken", ok: false });
    expect(outcomes[1]).toEqual({ observer: "healthy", ok: true, value: "ok" });
  });

  it("stops delivering after unsubscribe", async () => {
    const bus = new InMemoryEventBus<string>();
    const seen: string[] = [];
    const unsubscribe = bus.subscribe({ name: "a", handle: (value) => { seen.push(value); } });
    await bus.publish("one");
    unsubscribe();
    await bus.publish("two");
    expect(seen).toEqual(["one"]);
  });
});

describe("NotificationRouter", () => {
  it("fans out to all ports and reports every receipt", async () => {
    const event = makeEvent();
    const ports: NotificationPort[] = [
      { channel: "github-native", provider: "gh", notify: (e) => Promise.resolve(receipt("github-native", e, "delivered")) },
      { channel: "optin-email", provider: "mail", notify: (e) => Promise.resolve(receipt("optin-email", e, "skipped")) },
    ];
    const router = new NotificationRouter({
      name: "notification-router",
      ports,
      logger: createTestLogger(),
      metrics: createTestMetrics(),
    });
    const report = await router.notify(event);
    expect(report.ok).toBe(true);
    expect(report.eventId).toBe("event-1");
    expect(report.receipts.map((entry) => entry.status)).toEqual(["delivered", "skipped"]);
  });

  it("converts a throwing adapter into a failed receipt without aborting other channels", async () => {
    const event = makeEvent();
    const ports: NotificationPort[] = [
      { channel: "github-native", provider: "gh", notify: () => Promise.reject(new Error("token missing")) },
      { channel: "optin-email", provider: "mail", notify: (e) => Promise.resolve(receipt("optin-email", e, "delivered")) },
    ];
    const metrics = createTestMetrics();
    const router = new NotificationRouter({
      name: "notification-router",
      ports,
      logger: createTestLogger(),
      metrics,
    });
    const report = await router.handle(event);
    expect(report.ok).toBe(false);
    expect(report.receipts[0]).toMatchObject({
      channel: "github-native",
      status: "failed",
      detail: "adapter threw: token missing",
      targetUrl: event.targetUrl,
    });
    expect(report.receipts[1]?.status).toBe("delivered");
    expect(metrics.increments.filter((entry) => entry.name === "watchdog_notifications_total")).toEqual([
      { name: "watchdog_notifications_total", value: 1, labels: { channel: "github-native", status: "failed" } },
      { name: "watchdog_notifications_total", value: 1, labels: { channel: "optin-email", status: "delivered" } },
    ]);
  });
});
