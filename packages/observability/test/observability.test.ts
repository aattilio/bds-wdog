import { describe, expect, it } from "vitest";
import { createRedactor, InMemoryMetrics, JsonLogger } from "../src/index.js";

const redaction = {
  replacement: "[REDACTED]",
  sensitiveKeys: ["authorization", "token", "apikey", "secret", "cookie"],
  maxDepth: 4,
  maxStringLength: 20,
};

describe("createRedactor", () => {
  it("redacts sensitive keys case-insensitively and recursively", () => {
    const redact = createRedactor(redaction);
    expect(
      redact({
        Authorization: "Bearer supersecret",
        nested: { apiKey: "abc", list: [{ token: "t" }, "safe"] },
        safe: "value",
      }),
    ).toEqual({
      Authorization: "[REDACTED]",
      nested: { apiKey: "[REDACTED]", list: [{ token: "[REDACTED]" }, "safe"] },
      safe: "value",
    });
  });

  it("truncates long strings, handles depth limits, cycles and errors", () => {
    const redact = createRedactor(redaction);
    expect(redact({ text: "x".repeat(30) })).toEqual({ text: `${"x".repeat(20)}…[truncated]` });
    expect(redact({ a: { b: { c: { d: { e: 1 } } } } })).toEqual({
      a: { b: { c: { d: "[MaxDepth]" } } },
    });
    const cyclic: Record<string, unknown> = { name: "cycle" };
    cyclic.self = cyclic;
    expect(redact(cyclic)).toEqual({ name: "cycle", self: "[Circular]" });
    const result = redact({ error: new Error("boom") }) as { error: Record<string, unknown> };
    expect(result.error.message).toBe("boom");
    expect(result.error.name).toBe("Error");
  });
});

describe("JsonLogger", () => {
  it("emits redacted structured JSON lines with bindings and timestamp", () => {
    const lines: string[] = [];
    const logger = new JsonLogger({
      serviceName: "test-service",
      level: "debug",
      redaction,
      sink: (line) => lines.push(line),
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    logger.child({ runId: "run-1" }).warn("something happened", {
      authorization: "Bearer secret",
      safe: 42,
    });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(parsed).toMatchObject({
      timestamp: "2026-01-01T00:00:00.000Z",
      level: "warn",
      service: "test-service",
      message: "something happened",
      runId: "run-1",
      authorization: "[REDACTED]",
      safe: 42,
    });
  });

  it("filters messages below the configured level", () => {
    const lines: string[] = [];
    const logger = new JsonLogger({
      serviceName: "svc",
      level: "error",
      redaction,
      sink: (line) => lines.push(line),
    });
    logger.info("ignored");
    logger.warn("ignored");
    logger.error("kept");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"message":"kept"');
  });
});

describe("InMemoryMetrics", () => {
  it("records counters, gauges and observations with deterministic label keys", () => {
    const metrics = new InMemoryMetrics();
    metrics.increment("jobs_total", 1, { b: "2", a: "1" });
    metrics.increment("jobs_total", 1, { a: "1", b: "2" });
    metrics.gauge("queue_depth", 3);
    metrics.observe("duration_ms", 10);
    metrics.observe("duration_ms", 20);
    const snapshot = metrics.snapshot();
    expect(snapshot.counters).toEqual({ 'jobs_total{a="1",b="2"}': 2 });
    expect(snapshot.gauges).toEqual({ queue_depth: 3 });
    expect(snapshot.observations).toEqual({ duration_ms: [10, 20] });
  });
});
