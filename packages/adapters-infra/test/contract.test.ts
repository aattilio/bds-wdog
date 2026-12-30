import { describe, expect, it } from "vitest";
import { loadAppConfig } from "@parthenope/config-data";
import type { NotificationPort } from "@parthenope/contracts";
import {
  GithubNativeWatchAdapter,
  MockNotificationsGithubMailAdapter,
  OptInEmailAdapter,
  type FetchLike,
} from "../src/index.js";
import {
  createStubLogger,
  fixedTestClock,
  jsonResponse,
  makeEvent,
  queueFetch,
} from "./helpers.js";

const config = loadAppConfig();
const githubChannel = config.source.notification.channels["github-native-watch"];
const emailChannel = config.source.notification.channels["optin-email"];
const mockChannel = config.source.notification.channels.mock;
const ALLOWED_STATUSES = new Set(["delivered", "duplicate", "skipped", "failed"]);

function githubAdapter(fetchFn: FetchLike, token = "ghs_token"): GithubNativeWatchAdapter {
  return new GithubNativeWatchAdapter({
    config: githubChannel,
    github: config.github,
    owner: "acme",
    repository: "watchdog",
    token,
    tokenEnvName: config.github.tokenEnv,
    userAgent: config.source.http.userAgent,
    clock: fixedTestClock(),
    logger: createStubLogger(),
    fetchFn,
  });
}

function emailAdapter(fetchFn: FetchLike, recipients = ["optin@example.org"], apiKey = "re_key"): OptInEmailAdapter {
  return new OptInEmailAdapter({
    config: emailChannel,
    apiKey,
    recipients,
    userAgent: config.source.http.userAgent,
    logger: createStubLogger(),
    fetchFn,
  });
}

function mockAdapter(): MockNotificationsGithubMailAdapter {
  return new MockNotificationsGithubMailAdapter({
    config: mockChannel,
    logger: createStubLogger(),
    runtimeEnv: "test",
  });
}

const deliveredGithubFetch = queueFetch([
  jsonResponse([]),
  jsonResponse(
    {
      number: 1,
      html_url: "https://github.com/acme/watchdog/issues/1",
      title: "changed",
      body: "body",
    },
    201,
  ),
]);

const failures: readonly { readonly name: string; readonly port: NotificationPort }[] = [
  {
    name: "github-native without token",
    port: githubAdapter(() => Promise.reject(new Error("should not be called")), ""),
  },
  {
    name: "optin-email without API key",
    port: emailAdapter(() => Promise.reject(new Error("should not be called")), undefined, ""),
  },
];

const deliverers: readonly { readonly name: string; readonly port: NotificationPort; readonly expectedStatus: string }[] = [
  {
    name: "github-native",
    port: githubAdapter(deliveredGithubFetch.fetchFn),
    expectedStatus: "delivered",
  },
  {
    name: "optin-email",
    port: emailAdapter(queueFetch([jsonResponse({ id: "email_1" })]).fetchFn),
    expectedStatus: "delivered",
  },
  {
    name: "mock",
    port: mockAdapter(),
    expectedStatus: "delivered",
  },
];

describe("NotificationPort contract", () => {
  it.each(deliverers)("$name returns a well-formed delivered receipt", async ({ port, expectedStatus }) => {
    const event = makeEvent();
    const adapter = port as NotificationPort & { readonly channel: NotificationPort["channel"] };
    const receipt = await adapter.notify(event);

    expect(ALLOWED_STATUSES.has(receipt.status)).toBe(true);
    expect(receipt.status).toBe(expectedStatus);
    expect(receipt.channel).toBe(adapter.channel);
    expect(receipt.provider).toBe(adapter.provider);
    expect(receipt.provider.length).toBeGreaterThan(0);
    expect(receipt.eventId).toBe(event.eventId);
    expect(receipt.targetUrl).toBe(event.targetUrl);
    expect(typeof receipt.detail).toBe("string");
    expect(receipt.detail.length).toBeGreaterThan(0);
    expect(receipt.externalId === null || typeof receipt.externalId === "string").toBe(true);
  });

  it.each(failures)("$name resolves (never rejects) with a failed receipt", async ({ port }) => {
    const event = makeEvent();
    const receipt = await port.notify(event);
    expect(ALLOWED_STATUSES.has(receipt.status)).toBe(true);
    expect(receipt.status).toBe("failed");
    expect(receipt.channel).toBe(port.channel);
    expect(receipt.provider).toBe(port.provider);
    expect(receipt.eventId).toBe(event.eventId);
    expect(receipt.targetUrl).toBe(event.targetUrl);
    expect(receipt.externalId).toBeNull();
    expect(receipt.detail.length).toBeGreaterThan(0);
  });

  it("never produces a delivered email receipt for a skipped opt-in channel", async () => {
    const port = emailAdapter(() => Promise.reject(new Error("should not be called")), []);
    const receipt = await port.notify(makeEvent());
    expect(receipt.status).toBe("skipped");
    expect(receipt.externalId).toBeNull();
  });
});
