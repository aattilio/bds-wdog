import { describe, expect, it } from "vitest";
import { EnvironmentConfigError, loadAppConfig } from "@parthenope/config-data";
import {
  createNotificationComposition,
  MockNotificationsGithubMailAdapter,
  NtfyAdapter,
  OptInEmailAdapter,
  type FetchLike,
} from "../src/index.js";
import {
  createStubLogger,
  createStubMetrics,
  fixedTestClock,
  headerValue,
  jsonResponse,
  makeEvent,
  parseRequestBody,
  queueFetch,
  recordingFetch,
} from "./helpers.js";

const config = loadAppConfig();
const emailConfig = config.source.notification.channels["optin-email"];
const ntfyConfig = config.source.notification.channels.ntfy;
const mockConfig = config.source.notification.channels.mock;
const githubConfig = config.source.notification.channels["github-native-watch"];

const RECIPIENTS = ["alice@example.org", "bob@example.org"];

function makeEmailAdapter(
  fetchFn: FetchLike,
  options: { readonly apiKey?: string; readonly recipients?: readonly string[] } = {},
): OptInEmailAdapter {
  return new OptInEmailAdapter({
    config: emailConfig,
    apiKey: options.apiKey ?? "re_test_key",
    recipients: options.recipients ?? RECIPIENTS,
    userAgent: config.source.http.userAgent,
    logger: createStubLogger(),
    fetchFn,
  });
}

describe("OptInEmailAdapter", () => {
  it("skips without network I/O when there are no explicit recipients", async () => {
    const recorded = recordingFetch(() => {
      throw new Error("network must not be called");
    });
    const adapter = makeEmailAdapter(recorded.fetchFn, { recipients: [] });
    const receipt = await adapter.notify(makeEvent());
    expect(receipt).toMatchObject({ channel: "optin-email", status: "skipped", externalId: null });
    expect(receipt.detail).toContain("no explicit opt-in recipients");
    expect(recorded.calls).toHaveLength(0);
  });

  it("fails explicitly when recipients exist but the API key is missing", async () => {
    const recorded = recordingFetch(() => {
      throw new Error("network must not be called");
    });
    const adapter = makeEmailAdapter(recorded.fetchFn, { apiKey: "" });
    const receipt = await adapter.notify(makeEvent());
    expect(receipt).toMatchObject({ status: "failed", externalId: null });
    expect(receipt.detail).toContain(emailConfig.apiKeyEnv);
    expect(recorded.calls).toHaveLength(0);
  });

  it("sends a Resend-compatible payload with Idempotency-Key and explicit recipients", async () => {
    const recorded = queueFetch([jsonResponse({ id: "msg_123" }, 200)]);
    const adapter = makeEmailAdapter(recorded.fetchFn);
    const event = makeEvent({ eventId: "event-xyz" });
    const receipt = await adapter.notify(event);

    expect(receipt).toMatchObject({
      channel: "optin-email",
      provider: emailConfig.provider,
      eventId: "event-xyz",
      targetUrl: event.targetUrl,
      status: "delivered",
      externalId: "msg_123",
    });
    expect(receipt.detail).toContain("2 explicit recipient");
    expect(recorded.calls).toHaveLength(1);
    const call = recorded.calls[0];
    expect(call?.url).toBe(emailConfig.endpoint);
    const init = call?.init;
    expect(init?.method).toBe("POST");
    expect(headerValue(init ?? {}, "Authorization")).toBe("Bearer re_test_key");
    expect(headerValue(init ?? {}, "Content-Type")).toBe("application/json");
    expect(headerValue(init ?? {}, "Idempotency-Key")).toBe(
      `parthenope-watchdog:${event.eventId}`,
    );
    expect(headerValue(init ?? {}, "User-Agent")).toBe(config.source.http.userAgent);
    expect(init?.signal).toBeInstanceOf(AbortSignal);

    const payload = parseRequestBody(init) as Record<string, unknown>;
    expect(payload).toMatchObject({
      from: emailConfig.from,
      to: RECIPIENTS,
    });
    expect(payload.reply_to).toBeUndefined();
    expect(String(payload.subject)).toContain("pagina aggiornata");
    expect(String(payload.text)).toContain(event.targetUrl);
    expect(String(payload.text)).toContain("content-text");
  });

  it("includes reply_to when configured in data", async () => {
    const recorded = queueFetch([jsonResponse({ id: "msg_456" })]);
    const adapter = new OptInEmailAdapter({
      config: { ...emailConfig, replyTo: "reply@example.org" },
      apiKey: "re_test_key",
      recipients: RECIPIENTS,
      userAgent: config.source.http.userAgent,
      logger: createStubLogger(),
      fetchFn: recorded.fetchFn,
    });
    await adapter.notify(makeEvent());
    const payload = parseRequestBody(recorded.calls[0]?.init) as Record<string, unknown>;
    expect(payload.reply_to).toBe("reply@example.org");
  });

  it("returns failed receipts for HTTP errors, oversized responses and timeouts", async () => {
    const httpError = queueFetch([
      jsonResponse({ message: "invalid from address" }, 422),
    ]);
    const httpReceipt = await makeEmailAdapter(httpError.fetchFn).notify(makeEvent());
    expect(httpReceipt).toMatchObject({ status: "failed", externalId: null });
    expect(httpReceipt.detail).toContain("422");

    const huge = queueFetch([
      new Response("x".repeat(emailConfig.maxResponseBytes + 1), { status: 200 }),
    ]);
    const hugeReceipt = await makeEmailAdapter(huge.fetchFn).notify(makeEvent());
    expect(hugeReceipt).toMatchObject({ status: "failed", externalId: null });
    expect(hugeReceipt.detail).toContain("maxResponseBytes");

    const aborted: FetchLike = () => Promise.reject(new DOMException("aborted", "AbortError"));
    const timeoutReceipt = await makeEmailAdapter(aborted).notify(makeEvent());
    expect(timeoutReceipt).toMatchObject({ status: "failed", externalId: null });
    expect(timeoutReceipt.detail).toContain("timed out");
  });

  it("accepts a non-JSON 2xx response as delivered with a null provider id", async () => {
    const recorded = queueFetch([new Response("accepted", { status: 202 })]);
    const receipt = await makeEmailAdapter(recorded.fetchFn).notify(makeEvent());
    expect(receipt).toMatchObject({ status: "delivered", externalId: null });
  });
});

describe("MockNotificationsGithubMailAdapter", () => {
  it("records simulated deliveries locally when not in production", async () => {
    const logger = createStubLogger();
    const adapter = new MockNotificationsGithubMailAdapter({
      config: mockConfig,
      logger,
      runtimeEnv: "test",
    });
    const event = makeEvent();
    const receipt = await adapter.notify(event);
    expect(receipt).toMatchObject({
      channel: "mock",
      provider: mockConfig.provider,
      status: "delivered",
      externalId: `mock:${event.eventId}`,
    });
    expect(adapter.getDeliveries()).toEqual([receipt]);
    expect(adapter.getEvents()).toEqual([event]);
    adapter.reset();
    expect(adapter.getDeliveries()).toEqual([]);
    expect(adapter.getEvents()).toEqual([]);
    expect(logger.entries.some((entry) => entry.message === "mock notification recorded")).toBe(true);
  });

  it("is always refused when NODE_ENV=production", () => {
    expect(
      () =>
        new MockNotificationsGithubMailAdapter({
          config: mockConfig,
          logger: createStubLogger(),
          runtimeEnv: "production",
        }),
    ).toThrow(/must never be used in production/);
  });
});

describe("NtfyAdapter", () => {
  function makeNtfyAdapter(
    fetchFn: FetchLike,
    options: { readonly topic?: string } = {},
  ): NtfyAdapter {
    return new NtfyAdapter({
      config: ntfyConfig,
      topic: options.topic ?? "watchdog-test-topic_123",
      userAgent: config.source.http.userAgent,
      logger: createStubLogger(),
      fetchFn,
    });
  }

  it("skips without network I/O when the topic is not configured", async () => {
    const recorded = recordingFetch(() => {
      throw new Error("network must not be called");
    });
    const adapter = makeNtfyAdapter(recorded.fetchFn, { topic: "" });
    const receipt = await adapter.notify(makeEvent());
    expect(receipt).toMatchObject({ channel: "ntfy", status: "skipped", externalId: null });
    expect(receipt.detail).toContain("WATCHDOG_NTFY_TOPIC");
    expect(recorded.calls).toHaveLength(0);
  });

  it("publishes a push payload and parses the ntfy message id", async () => {
    const recorded = queueFetch([jsonResponse({ id: "ntfy_msg_1" })]);
    const adapter = makeNtfyAdapter(recorded.fetchFn);
    const event = makeEvent();
    const receipt = await adapter.notify(event);
    expect(receipt).toMatchObject({
      channel: "ntfy",
      provider: ntfyConfig.provider,
      status: "delivered",
      externalId: "ntfy_msg_1",
      eventId: event.eventId,
      targetUrl: event.targetUrl,
    });
    const call = recorded.calls[0];
    expect(call?.url).toBe(ntfyConfig.endpoint);
    expect(call?.init.method).toBe("POST");
    expect(headerValue(call?.init ?? {}, "Content-Type")).toBe("application/json");
    expect(headerValue(call?.init ?? {}, "User-Agent")).toBe(config.source.http.userAgent);
    const payload = parseRequestBody(call?.init) as Record<string, unknown>;
    expect(payload).toMatchObject({
      topic: "watchdog-test-topic_123",
      priority: ntfyConfig.priority,
      tags: ntfyConfig.tags,
      click: event.targetUrl,
    });
    expect(String(payload.title)).toContain("pagina aggiornata");
    expect(String(payload.message)).toContain(event.targetUrl);
    expect(String(payload.message)).toContain(event.eventId);
  });

  it("returns a failed receipt on non-2xx responses", async () => {
    const recorded = queueFetch([jsonResponse({ error: "bad topic" }, 400)]);
    const adapter = makeNtfyAdapter(recorded.fetchFn);
    const receipt = await adapter.notify(makeEvent());
    expect(receipt).toMatchObject({ status: "failed", externalId: null });
    expect(receipt.detail).toContain("400");
  });
});

describe("createNotificationComposition factory", () => {
  const baseOptions = {
    config,
    clock: fixedTestClock(),
    logger: createStubLogger(),
    metrics: createStubMetrics(),
  };

  it("selects enabled channels from config-data by default", () => {
    const composition = createNotificationComposition({ ...baseOptions, env: {} });
    expect(composition.selectedChannels).toEqual(["github-native-watch", "optin-email", "ntfy"]);
    expect(composition.mockAdapter).toBeNull();
  });

  it("honours WATCHDOG_CHANNELS override preserving canonical order and deduplicating", () => {
    const composition = createNotificationComposition({
      ...baseOptions,
      env: { WATCHDOG_CHANNELS: "optin-email, mock, optin-email" },
    });
    expect(composition.selectedChannels).toEqual(["optin-email", "mock"]);
    expect(composition.mockAdapter).not.toBeNull();
  });

  it("rejects unknown channels in WATCHDOG_CHANNELS", () => {
    expect(() =>
      createNotificationComposition({ ...baseOptions, env: { WATCHDOG_CHANNELS: "github-native-watch,email" } }),
    ).toThrow(EnvironmentConfigError);
  });

  it("refuses the mock channel in production", () => {
    expect(() =>
      createNotificationComposition({
        ...baseOptions,
        env: { WATCHDOG_CHANNELS: "mock", NODE_ENV: "production" },
      }),
    ).toThrow(/cannot be enabled when NODE_ENV=production/);
  });

  it("validates GITHUB_REPOSITORY format and uses it to route GitHub API calls", async () => {
    expect(() =>
      createNotificationComposition({
        ...baseOptions,
        env: { WATCHDOG_CHANNELS: "github-native-watch", GITHUB_REPOSITORY: "invalid" },
      }),
    ).toThrow(/"owner\/repository" format/);

    const recorded = queueFetch([
      jsonResponse([]),
      jsonResponse(
        {
          number: 7,
          html_url: "https://github.com/custom-org/custom-repo/issues/7",
          title: "changed",
          body: "body",
        },
        201,
      ),
    ]);
    const composition = createNotificationComposition({
      ...baseOptions,
      env: {
        WATCHDOG_CHANNELS: "github-native-watch",
        GITHUB_REPOSITORY: "custom-org/custom-repo",
        GITHUB_TOKEN: "ghs_factory_token",
      },
      fetchFn: recorded.fetchFn,
    });
    const report = await composition.router.notify(makeEvent());
    expect(report.ok).toBe(true);
    expect(recorded.calls[0]?.url).toContain("/repos/custom-org/custom-repo/issues");
    expect(headerValue(recorded.calls[0]?.init ?? {}, "Authorization")).toBe("Bearer ghs_factory_token");
  });

  it("resolves opt-in recipients from WATCHDOG_OPTIN_EMAILS and env API key", async () => {
    const recorded = queueFetch([jsonResponse({ id: "msg_env" })]);
    expect(() =>
      createNotificationComposition({
        ...baseOptions,
        env: { WATCHDOG_CHANNELS: "optin-email", WATCHDOG_OPTIN_EMAILS: "not-an-email" },
      }),
    ).toThrow(EnvironmentConfigError);

    const composition = createNotificationComposition({
      ...baseOptions,
      env: {
        WATCHDOG_CHANNELS: "optin-email",
        WATCHDOG_OPTIN_EMAILS: "one@example.org, two@example.org",
        WATCHDOG_EMAIL_API_KEY: "re_env_key",
      },
      fetchFn: recorded.fetchFn,
    });
    const report = await composition.router.notify(makeEvent());
    expect(report.ok).toBe(true);
    const payload = parseRequestBody(recorded.calls[0]?.init) as Record<string, unknown>;
    expect(payload.to).toEqual(["one@example.org", "two@example.org"]);
    expect(headerValue(recorded.calls[0]?.init ?? {}, "Authorization")).toBe("Bearer re_env_key");
  });

  it("selects the mock adapter explicitly in non-production", () => {
    const composition = createNotificationComposition({
      ...baseOptions,
      env: { WATCHDOG_CHANNELS: "mock", NODE_ENV: "test" },
    });
    expect(composition.selectedChannels).toEqual(["mock"]);
    expect(composition.mockAdapter).toBeInstanceOf(MockNotificationsGithubMailAdapter);
  });

  it("exposes the data-driven channel keys of the schema", () => {
    expect(Object.keys(config.source.notification.channels).sort()).toEqual(
      ["github-native-watch", "mock", "ntfy", "optin-email"].sort(),
    );
    expect(githubConfig.dedupeLabel).toBe("watchdog");
  });
});
