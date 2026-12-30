import { describe, expect, it } from "vitest";
import { EnvironmentConfigError, loadAppConfig } from "@parthenope/config-data";
import {
  createNotificationComposition,
  MockNotificationsGithubMailAdapter,
  NtfyAdapter,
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
const ntfyConfig = config.source.notification.channels.ntfy;
const mockConfig = config.source.notification.channels.mock;
const githubConfig = config.source.notification.channels["github-native-watch"];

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
    expect(composition.selectedChannels).toEqual(["github-native-watch", "ntfy"]);
    expect(composition.mockAdapter).toBeNull();
  });

  it("honours WATCHDOG_CHANNELS override preserving canonical order and deduplicating", () => {
    const composition = createNotificationComposition({
      ...baseOptions,
      env: { WATCHDOG_CHANNELS: "ntfy, mock, ntfy" },
    });
    expect(composition.selectedChannels).toEqual(["ntfy", "mock"]);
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
      ["github-native-watch", "mock", "ntfy"].sort(),
    );
    expect(githubConfig.dedupeLabel).toBe("watchdog");
  });
});
