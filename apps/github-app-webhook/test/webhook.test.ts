import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loadAppConfig, type AppConfig } from "@parthenope/config-data";
import type { LoggerPort, MetricLabels, MetricsPort, MetricsSnapshot } from "@parthenope/contracts";
import { createWebhookRuntime, type WebhookRuntime } from "../src/server.js";
import { signPayload, verifyGitHubSignature } from "../src/signature.js";

const config = loadAppConfig();
const SECRET = "test-webhook-secret";
const PREFIX = config.webhook.signaturePrefix;

interface StubLogger extends LoggerPort {
  readonly entries: { level: string; message: string; context: Readonly<Record<string, unknown>> | undefined }[];
}

function createStubLogger(): StubLogger {
  const entries: StubLogger["entries"] = [];
  const logger: StubLogger = {
    entries,
    debug(message, context) {
      entries.push({ level: "debug", message, context });
    },
    info(message, context) {
      entries.push({ level: "info", message, context });
    },
    warn(message, context) {
      entries.push({ level: "warn", message, context });
    },
    error(message, context) {
      entries.push({ level: "error", message, context });
    },
    child() {
      return logger;
    },
  };
  return logger;
}

interface StubMetrics extends MetricsPort {
  readonly increments: { name: string; value: number; labels: MetricLabels | undefined }[];
}

function createStubMetrics(): StubMetrics {
  const increments: StubMetrics["increments"] = [];
  return {
    increments,
    increment(name, value = 1, labels) {
      increments.push({ name, value, labels });
    },
    gauge() {
      /* unused */
    },
    observe() {
      /* unused */
    },
    snapshot(): MetricsSnapshot {
      return { counters: {}, gauges: {}, observations: {} };
    },
  };
}

const tempDirs: string[] = [];
const runtimes: WebhookRuntime[] = [];

async function startRuntime(
  options: { readonly stateDir?: string; readonly appConfig?: AppConfig } = {},
): Promise<{ readonly baseUrl: string; readonly runtime: WebhookRuntime; readonly stateDir: string; readonly logger: StubLogger; readonly metrics: StubMetrics }> {
  let stateDir = options.stateDir;
  if (stateDir === undefined) {
    stateDir = await mkdtemp(join(tmpdir(), "watchdog-webhook-"));
    tempDirs.push(stateDir);
  }
  const logger = createStubLogger();
  const metrics = createStubMetrics();
  const runtime = await createWebhookRuntime({
    config: options.appConfig ?? config,
    secret: SECRET,
    stateDir,
    clock: { now: () => new Date("2026-01-02T10:00:00.000Z") },
    logger,
    metrics,
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    runtime.server.once("error", rejectListen);
    runtime.server.listen(0, "127.0.0.1", () => {
      runtime.server.off("error", rejectListen);
      resolveListen();
    });
  });
  runtimes.push(runtime);
  const address = runtime.server.address() as AddressInfo | null;
  if (address === null) {
    throw new Error("webhook server is not listening");
  }
  return { baseUrl: `http://127.0.0.1:${address.port}`, runtime, stateDir, logger, metrics };
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function signedHeaders(
  eventName: string,
  deliveryId: string,
  rawBody: string,
  overrides: { readonly secret?: string; readonly signature?: string | null; readonly event?: string | null; readonly delivery?: string | null } = {},
): Record<string, string> {
  const signature =
    overrides.signature === undefined
      ? signPayload(overrides.secret ?? SECRET, Buffer.from(rawBody), PREFIX)
      : overrides.signature;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (overrides.event === undefined) {
    headers[config.webhook.eventHeader] = eventName;
  } else if (overrides.event !== null) {
    headers[config.webhook.eventHeader] = overrides.event;
  }
  if (overrides.delivery === undefined) {
    headers[config.webhook.deliveryHeader] = deliveryId;
  } else if (overrides.delivery !== null) {
    headers[config.webhook.deliveryHeader] = overrides.delivery;
  }
  if (signature !== null) {
    headers[config.webhook.signatureHeader] = signature;
  }
  return headers;
}

async function sendWebhook(
  baseUrl: string,
  eventName: string,
  deliveryId: string,
  payload: unknown,
  overrides: Parameters<typeof signedHeaders>[3] = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload);
  const response = await fetch(`${baseUrl}${config.webhook.path}`, {
    method: "POST",
    headers: signedHeaders(eventName, deliveryId, rawBody, overrides),
    body: rawBody,
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

describe("GitHub webhook signature verification", () => {
  it("accepts a valid HMAC-SHA256 signature over the raw bytes", () => {
    const body = Buffer.from('{"hello":"world"}');
    const header = signPayload(SECRET, body, PREFIX);
    expect(verifyGitHubSignature(SECRET, body, header, PREFIX)).toBe(true);
  });

  it("rejects missing, malformed, wrong-prefix and tampered signatures", () => {
    const body = Buffer.from('{"hello":"world"}');
    const header = signPayload(SECRET, body, PREFIX);
    expect(verifyGitHubSignature(SECRET, body, null, PREFIX)).toBe(false);
    expect(verifyGitHubSignature(SECRET, body, "deadbeef", PREFIX)).toBe(false);
    expect(verifyGitHubSignature(SECRET, Buffer.from('{"hello":"World"}'), header, PREFIX)).toBe(false);
    expect(verifyGitHubSignature("other-secret", body, header, PREFIX)).toBe(false);
    expect(verifyGitHubSignature(SECRET, body, header.replace(PREFIX, "sha1="), PREFIX)).toBe(false);
    expect(verifyGitHubSignature(SECRET, body, `${PREFIX}${"z".repeat(64)}`, PREFIX)).toBe(false);
  });
});

describe("GitHub webhook HTTP receiver", () => {
  it("serves health checks and rejects unknown paths/methods", async () => {
    const { baseUrl } = await startRuntime();
    const health = await fetch(`${baseUrl}${config.webhook.healthPath}`);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toMatchObject({
      status: "ok",
      service: config.observability.serviceName,
      timestamp: "2026-01-02T10:00:00.000Z",
    });

    expect((await fetch(`${baseUrl}/unknown`)).status).toBe(404);
    const wrongMethod = await fetch(`${baseUrl}${config.webhook.path}`);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
  });

  it("missing or invalid signatures are rejected with 401 before parsing", async () => {
    const { baseUrl, metrics } = await startRuntime();
    const missing = await fetch(`${baseUrl}${config.webhook.path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [config.webhook.eventHeader]: "ping",
        [config.webhook.deliveryHeader]: "delivery-missing-sig",
      },
      body: "{}",
    });
    expect(missing.status).toBe(401);
    await expect(missing.json()).resolves.toEqual({ error: "invalid_signature" });

    const invalid = await sendWebhook(baseUrl, "ping", "delivery-bad-sig", { zen: "hello" }, { secret: "wrong" });
    expect(invalid.status).toBe(401);
    expect(metrics.increments.filter((entry) => entry.name === "watchdog_webhook_rejected_total")).toHaveLength(2);
  });

  it("acknowledges ping, persists the audit ledger and deduplicates redeliveries", async () => {
    const { baseUrl, stateDir } = await startRuntime();
    const first = await sendWebhook(baseUrl, "ping", "delivery-ping-1", { zen: "Keep it logically awesome." });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ accepted: true, event: "ping", outcome: "pong", deliveryId: "delivery-ping-1" });

    const duplicate = await sendWebhook(baseUrl, "ping", "delivery-ping-1", { zen: "Keep it logically awesome." });
    expect(duplicate.status).toBe(202);
    expect(duplicate.body).toMatchObject({ accepted: true, duplicate: true, outcome: "duplicate" });

    const ledgerPath = resolve(stateDir, config.storage.webhookAuditFileTemplate);
    const lines = (await readFile(ledgerPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(record).toMatchObject({
      deliveryId: "delivery-ping-1",
      event: "ping",
      outcome: "pong",
      receivedAt: "2026-01-02T10:00:00.000Z",
    });
    expect(record.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records star.created for audit only and exposes a metric proving it is not email-deliverable", async () => {
    const { baseUrl, metrics, logger } = await startRuntime();
    const payload = {
      action: "created",
      starred_at: "2026-01-02T09:00:00Z",
      sender: { login: "octocat" },
      repository: { full_name: "OWNER/parthenope-watchdog" },
    };
    const response = await sendWebhook(baseUrl, "star", "delivery-star-1", payload);
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      accepted: true,
      event: "star",
      action: "created",
      outcome: "recorded",
      policy: "audit-only",
    });
    expect(String(response.body.detail)).toContain("does not expose stargazer emails");
    expect(metrics.increments).toContainEqual({
      name: "watchdog_star_not_email_deliverable_total",
      value: 1,
      labels: undefined,
    });
    expect(metrics.increments.some((entry) => entry.name === "watchdog_star_events_total")).toBe(true);
    expect(logger.entries.some((entry) => entry.level === "warn" && entry.message.includes("no email can be sent"))).toBe(true);
  });

  it("records watch.started and audit-only repository_dispatch according to policy", async () => {
    const { baseUrl, metrics } = await startRuntime();
    const watch = await sendWebhook(baseUrl, "watch", "delivery-watch-1", {
      action: "started",
      sender: { login: "octocat" },
      repository: { full_name: "OWNER/parthenope-watchdog" },
    });
    expect(watch.status).toBe(202);
    expect(watch.body).toMatchObject({
      event: "watch",
      action: "started",
      outcome: "recorded",
      policy: "audit-only",
    });
    expect(metrics.increments.some((entry) => entry.name === "watchdog_watch_started_total")).toBe(true);

    const allowed = await sendWebhook(baseUrl, "repository_dispatch", "delivery-dispatch-1", {
      action: "parthenope-watchdog-manual",
      repository: { full_name: "OWNER/parthenope-watchdog" },
    });
    expect(allowed.status).toBe(202);
    expect(allowed.body).toMatchObject({ event: "repository_dispatch", outcome: "recorded", policy: "audit-only" });

    const disallowed = await sendWebhook(baseUrl, "repository_dispatch", "delivery-dispatch-2", {
      action: "something-else",
      repository: { full_name: "OWNER/parthenope-watchdog" },
    });
    expect(disallowed.status).toBe(202);
    expect(disallowed.body).toMatchObject({ event: "repository_dispatch", outcome: "ignored" });
  });

  it("ignores unhandled events and rejects malformed requests", async () => {
    const { baseUrl } = await startRuntime();
    const unhandled = await sendWebhook(baseUrl, "push", "delivery-push-1", { ref: "refs/heads/main" });
    expect(unhandled.status).toBe(202);
    expect(unhandled.body).toMatchObject({ accepted: true, outcome: "ignored-unhandled", event: "push" });

    const missingHeaders = await fetch(`${baseUrl}${config.webhook.path}`, {
      method: "POST",
      headers: signedHeaders("ping", "ignored", "{bad json", { event: null, delivery: null }),
      body: "{bad json",
    });
    expect(missingHeaders.status).toBe(400);

    const invalidJson = await sendWebhook(baseUrl, "ping", "delivery-bad-json", "{not-json");
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.body).toEqual({ error: "invalid_json" });

    const nonObject = await sendWebhook(baseUrl, "star", "delivery-array", [1, 2, 3]);
    expect(nonObject.status).toBe(400);
  });

  it("rejects bodies larger than webhook.maxBodyBytes", async () => {
    const smallConfig: AppConfig = {
      ...config,
      webhook: { ...config.webhook, maxBodyBytes: 1024 },
    };
    const { baseUrl } = await startRuntime({ appConfig: smallConfig });
    const oversizedPayload = JSON.stringify({ padding: "x".repeat(2048) });
    const response = await fetch(`${baseUrl}${config.webhook.path}`, {
      method: "POST",
      headers: signedHeaders("ping", "delivery-too-large", oversizedPayload),
      body: oversizedPayload,
    });
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "payload_too_large" });
  });

  it("reloads delivery ids from the ledger on restart so redelivery stays idempotent", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "watchdog-webhook-restart-"));
    tempDirs.push(stateDir);
    const firstRun = await startRuntime({ stateDir });
    const initial = await sendWebhook(firstRun.baseUrl, "ping", "delivery-restart-1", { zen: "one" });
    expect(initial.status).toBe(200);
    await firstRun.runtime.close();
    runtimes.splice(runtimes.indexOf(firstRun.runtime), 1);

    // Append a malformed line to prove the ledger loader tolerates it.
    const ledgerPath = resolve(stateDir, config.storage.webhookAuditFileTemplate);
    await writeFile(ledgerPath, `${await readFile(ledgerPath, "utf8")}not-json\n`, "utf8");

    const secondRun = await startRuntime({ stateDir });
    const duplicate = await sendWebhook(secondRun.baseUrl, "ping", "delivery-restart-1", { zen: "one" });
    expect(duplicate.status).toBe(202);
    expect(duplicate.body).toMatchObject({ duplicate: true });
  });

  it("refuses to start without a webhook secret", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "watchdog-webhook-secret-"));
    tempDirs.push(stateDir);
    await expect(
      createWebhookRuntime({
        config,
        secret: "",
        stateDir,
        clock: { now: () => new Date("2026-01-02T10:00:00.000Z") },
        logger: createStubLogger(),
        metrics: createStubMetrics(),
      }),
    ).rejects.toThrow(/Webhook secret is missing/);
  });
});
