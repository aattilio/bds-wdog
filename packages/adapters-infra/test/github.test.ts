import { describe, expect, it } from "vitest";
import { loadAppConfig } from "@parthenope/config-data";
import type { ClockPort } from "@parthenope/contracts";
import {
  GitHubApiError,
  GitHubIssuesClient,
  GithubNativeWatchAdapter,
  type FetchLike,
} from "../src/index.js";
import {
  createStubLogger,
  fixedTestClock,
  headerValue,
  jsonResponse,
  makeEvent,
  parseRequestBody,
  queueFetch,
  recordingFetch,
  textResponse,
} from "./helpers.js";

const config = loadAppConfig();
const github = config.github;
const channelConfig = config.source.notification.channels["github-native-watch"];
const OWNER = "acme";
const REPO = "watchdog";
const ISSUE = {
  number: 42,
  html_url: "https://github.com/acme/watchdog/issues/42",
  title: "[Watchdog] changed",
  body: "body",
};

function makeClient(
  fetchFn: FetchLike,
  options: { readonly token?: string; readonly clock?: ClockPort; readonly sleep?: (ms: number) => Promise<void> } = {},
): GitHubIssuesClient {
  return new GitHubIssuesClient({
    config: github,
    owner: OWNER,
    repository: REPO,
    token: options.token ?? "ghs_test_token",
    userAgent: config.source.http.userAgent,
    clock: options.clock ?? fixedTestClock(),
    logger: createStubLogger(),
    fetchFn,
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  });
}

function makeAdapter(
  fetchFn: FetchLike,
  options: { readonly token?: string; readonly sleep?: (ms: number) => Promise<void> } = {},
): GithubNativeWatchAdapter {
  return new GithubNativeWatchAdapter({
    config: channelConfig,
    github,
    owner: OWNER,
    repository: REPO,
    token: options.token ?? "ghs_test_token",
    tokenEnvName: github.tokenEnv,
    userAgent: config.source.http.userAgent,
    clock: fixedTestClock(),
    logger: createStubLogger(),
    fetchFn,
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  });
}

describe("GitHubIssuesClient", () => {
  it("lists issues with label/state/pagination query and GitHub API headers", async () => {
    const recorded = queueFetch([jsonResponse([ISSUE])]);
    const client = makeClient(recorded.fetchFn);
    const issues = await client.listIssues({ labels: ["watchdog"], state: "all", perPage: 25 });
    expect(issues).toEqual([
      {
        number: 42,
        htmlUrl: "https://github.com/acme/watchdog/issues/42",
        title: "[Watchdog] changed",
        body: "body",
      },
    ]);
    const call = recorded.calls[0];
    expect(call).toBeDefined();
    const url = new URL(call?.url ?? "");
    expect(url.pathname).toBe("/repos/acme/watchdog/issues");
    expect(url.searchParams.get("labels")).toBe("watchdog");
    expect(url.searchParams.get("state")).toBe("all");
    expect(url.searchParams.get("per_page")).toBe("25");
    const init = call?.init;
    expect(init?.method).toBe("GET");
    expect(headerValue(init ?? {}, "Authorization")).toBe("Bearer ghs_test_token");
    expect(headerValue(init ?? {}, "Accept")).toBe("application/vnd.github+json");
    expect(headerValue(init ?? {}, "X-GitHub-Api-Version")).toBe(github.apiVersion);
    expect(headerValue(init ?? {}, "User-Agent")).toBe(config.source.http.userAgent);
    expect(init?.body).toBeUndefined();
  });

  it("creates an issue with JSON body and parses the returned issue", async () => {
    const recorded = queueFetch([jsonResponse(ISSUE, 201)]);
    const client = makeClient(recorded.fetchFn);
    const issue = await client.createIssue({
      title: "Titolo",
      body: "Corpo",
      labels: ["watchdog", "page-changed"],
    });
    expect(issue.number).toBe(42);
    expect(new URL(recorded.calls[0]?.url ?? "").pathname).toBe("/repos/acme/watchdog/issues");
    const init = recorded.calls[0]?.init;
    expect(init?.method).toBe("POST");
    expect(headerValue(init ?? {}, "Content-Type")).toBe("application/json");
    expect(parseRequestBody(init)).toEqual({
      title: "Titolo",
      body: "Corpo",
      labels: ["watchdog", "page-changed"],
    });
  });

  it("passes assignees to GitHub when provided", async () => {
    const recorded = queueFetch([jsonResponse(ISSUE, 201)]);
    const client = makeClient(recorded.fetchFn);
    await client.createIssue({
      title: "Titolo",
      body: "Corpo",
      labels: ["watchdog"],
      assignees: ["aattilio"],
    });
    expect(parseRequestBody(recorded.calls[0]?.init)).toEqual({
      title: "Titolo",
      body: "Corpo",
      labels: ["watchdog"],
      assignees: ["aattilio"],
    });
  });

  it("lists stargazers with pagination and extracts logins", async () => {
    const recorded = queueFetch([
      jsonResponse([{ login: "mario" }, { login: "luisa" }, { id: 99 }]),
    ]);
    const client = makeClient(recorded.fetchFn);
    const logins = await client.listStargazers({ perPage: 100, page: 2 });
    expect(logins).toEqual(["mario", "luisa"]);
    const url = new URL(recorded.calls[0]?.url ?? "");
    expect(url.pathname).toBe("/repos/acme/watchdog/stargazers");
    expect(url.searchParams.get("per_page")).toBe("100");
    expect(url.searchParams.get("page")).toBe("2");
  });

  it("waits for primary rate limit reset and retries", async () => {
    const resetSeconds = Math.floor(new Date("2026-01-02T10:00:05.000Z").getTime() / 1000);
    const recorded = queueFetch([
      jsonResponse({ message: "API rate limit exceeded" }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetSeconds),
      }),
      jsonResponse([ISSUE]),
    ]);
    const delays: number[] = [];
    const client = makeClient(recorded.fetchFn, {
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });
    const issues = await client.listIssues({ labels: ["watchdog"], state: "all", perPage: 50 });
    expect(issues).toHaveLength(1);
    expect(delays).toEqual([5000]);
    expect(recorded.calls).toHaveLength(2);
  });

  it("honours Retry-After on secondary 429 rate limits", async () => {
    const recorded = queueFetch([
      jsonResponse({ message: "secondary rate limit" }, 429, { "retry-after": "3" }),
      jsonResponse([ISSUE]),
    ]);
    const delays: number[] = [];
    const client = makeClient(recorded.fetchFn, {
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });
    await client.listIssues({ labels: ["watchdog"], state: "all", perPage: 50 });
    expect(delays).toEqual([3000]);
  });

  it("fails fast when the requested rate-limit wait exceeds maxRetryAfterMs", async () => {
    const recorded = queueFetch([
      jsonResponse({ message: "rate limited" }, 429, { "retry-after": "600" }),
    ]);
    const delays: number[] = [];
    const client = makeClient(recorded.fetchFn, {
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });
    await expect(
      client.listIssues({ labels: ["watchdog"], state: "all", perPage: 50 }),
    ).rejects.toMatchObject({ name: "GitHubApiError", status: 429, rateLimited: true });
    expect(recorded.calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("does not retry a 403 that is not a rate limit", async () => {
    const recorded = queueFetch([jsonResponse({ message: "Resource not accessible" }, 403)]);
    const delays: number[] = [];
    const client = makeClient(recorded.fetchFn, {
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });
    const error: unknown = await client
      .createIssue({ title: "t", body: "b", labels: [] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({ status: 403, rateLimited: false });
    expect(recorded.calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("retries retryable 5xx responses and then succeeds", async () => {
    const recorded = queueFetch([
      textResponse("upstream unavailable", 502),
      jsonResponse([ISSUE]),
    ]);
    const delays: number[] = [];
    const client = makeClient(recorded.fetchFn, {
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });
    await client.listIssues({ labels: ["watchdog"], state: "all", perPage: 50 });
    expect(recorded.calls).toHaveLength(2);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(700);
    expect(delays[0]).toBeLessThanOrEqual(1300);
  });

  it("rejects oversized or invalid payloads with GitHubApiError", async () => {
    const huge = queueFetch([
      textResponse("x".repeat(github.request.maxResponseBytes + 10), 200),
    ]);
    await expect(
      makeClient(huge.fetchFn).listIssues({ labels: ["a"], state: "all", perPage: 1 }),
    ).rejects.toBeInstanceOf(GitHubApiError);

    const invalidJson = queueFetch([textResponse("not-json", 200)]);
    await expect(
      makeClient(invalidJson.fetchFn).listIssues({ labels: ["a"], state: "all", perPage: 1 }),
    ).rejects.toMatchObject({ name: "GitHubApiError" });

    const invalidShape = queueFetch([jsonResponse({ unexpected: true })]);
    await expect(
      makeClient(invalidShape.fetchFn).listIssues({ labels: ["a"], state: "all", perPage: 1 }),
    ).rejects.toThrow(/Unexpected GitHub issue list payload/);
  });
});

describe("GithubNativeWatchAdapter", () => {
  it("returns a failed receipt without network calls when the token is missing", async () => {
    const recorded = recordingFetch(() => {
      throw new Error("network must not be called");
    });
    const adapter = makeAdapter(recorded.fetchFn, { token: "" });
    const receipt = await adapter.notify(makeEvent());
    expect(receipt).toMatchObject({
      channel: "github-native",
      provider: channelConfig.provider,
      status: "failed",
      externalId: null,
    });
    expect(receipt.detail).toContain(github.tokenEnv);
    expect(recorded.calls).toHaveLength(0);
  });

  it("opens a GitHub issue with rendered template, labels and dedupe marker", async () => {
    const recorded = queueFetch([
      jsonResponse([]),
      jsonResponse([{ login: "mario" }, { login: "aattilio" }, { login: "mario" }]),
      jsonResponse(ISSUE, 201),
    ]);
    const adapter = makeAdapter(recorded.fetchFn);
    const event = makeEvent();
    const receipt = await adapter.notify(event);

    expect(receipt).toMatchObject({
      channel: "github-native",
      status: "delivered",
      externalId: ISSUE.html_url,
      eventId: event.eventId,
      targetUrl: event.targetUrl,
    });
    expect(receipt.detail).toContain("#42");
    expect(recorded.calls).toHaveLength(3);

    const listUrl = new URL(recorded.calls[0]?.url ?? "");
    expect(listUrl.searchParams.get("labels")).toBe(channelConfig.dedupeLabel);
    expect(listUrl.searchParams.get("state")).toBe(channelConfig.searchState);
    expect(listUrl.searchParams.get("per_page")).toBe(String(channelConfig.searchPerPage));

    const stargazersUrl = new URL(recorded.calls[1]?.url ?? "");
    expect(stargazersUrl.pathname).toBe("/repos/acme/watchdog/stargazers");
    const createInit = recorded.calls[2]?.init;
    expect(createInit?.method).toBe("POST");
    const createBody = parseRequestBody(createInit) as {
      title: string;
      body: string;
      labels: string[];
      assignees: string[];
    };
    expect(createBody.title).toContain("pagina aggiornata");
    expect(createBody.body).toContain(event.targetUrl);
    expect(createBody.body).toContain(`<!-- parthenope-watchdog:event:${event.eventId} -->`);
    expect(createBody.body).toContain("content-text");
    expect(createBody.body).toContain("@aattilio");
    expect(createBody.body).toContain("@mario");
    expect(createBody.body.match(/@mario/g) ?? []).toHaveLength(1);
    expect(createBody.body).not.toContain("@aattilio @aattilio");
    expect(createBody.labels).toEqual(channelConfig.labels);
    expect(createBody.labels).toContain(channelConfig.dedupeLabel);
    expect(createBody.assignees).toBeUndefined();
  });

  it("splits stargazers across multiple issues with per-part markers and titles", async () => {
    const customConfig = {
      ...channelConfig,
      assignees: [],
      stargazers: {
        ...channelConfig.stargazers,
        mentionsPerIssue: 2,
        maxIssues: 3,
        maxPages: 1,
        perPage: 100,
      },
    };
    const batch = ["u1", "u2", "u3", "u4", "u5"];
    const recorded = queueFetch([
      jsonResponse([]),
      jsonResponse(batch.map((login) => ({ login }))),
      jsonResponse({ ...ISSUE, number: 42 }, 201),
      jsonResponse({ ...ISSUE, number: 43, html_url: "https://github.com/acme/watchdog/issues/43" }, 201),
      jsonResponse({ ...ISSUE, number: 44, html_url: "https://github.com/acme/watchdog/issues/44" }, 201),
    ]);
    const adapter = new GithubNativeWatchAdapter({
      config: customConfig,
      github,
      owner: OWNER,
      repository: REPO,
      token: "ghs_test_token",
      tokenEnvName: github.tokenEnv,
      userAgent: config.source.http.userAgent,
      clock: fixedTestClock(),
      logger: createStubLogger(),
      fetchFn: recorded.fetchFn,
    });
    const event = makeEvent({ eventId: "multi-event" });
    const receipt = await adapter.notify(event);

    expect(receipt).toMatchObject({
      status: "delivered",
      externalId: ISSUE.html_url,
      eventId: "multi-event",
    });
    expect(receipt.detail).toContain("#42, #43, #44");
    expect(recorded.calls).toHaveLength(5);
    const creates = recorded.calls.slice(2).map((call) => {
      const body = parseRequestBody(call.init) as {
        title: string;
        body: string;
        labels: string[];
      };
      return body;
    });
    expect(creates).toHaveLength(3);
    expect(creates[0]?.body).toContain("@u1 @u2");
    expect(creates[0]?.body).not.toContain("@u3");
    expect(creates[0]?.body).toContain("<!-- parthenope-watchdog:event:multi-event:part:1 -->");
    expect(creates[1]?.body).toContain("@u3 @u4");
    expect(creates[1]?.body).toContain("<!-- parthenope-watchdog:event:multi-event:part:2 -->");
    expect(creates[2]?.body).toContain("@u5");
    expect(creates[2]?.body).toContain("<!-- parthenope-watchdog:event:multi-event:part:3 -->");
    expect(creates[0]?.title).toContain("(parte 1/3)");
    expect(creates[1]?.title).toContain("(parte 2/3)");
    expect(creates[2]?.title).toContain("(parte 3/3)");
  });

  it("retries only the missing parts of a multi-issue notification", async () => {
    const customConfig = {
      ...channelConfig,
      assignees: [],
      stargazers: {
        ...channelConfig.stargazers,
        mentionsPerIssue: 2,
        maxIssues: 3,
        maxPages: 1,
        perPage: 100,
      },
    };
    const existing = {
      ...ISSUE,
      number: 50,
      html_url: "https://github.com/acme/watchdog/issues/50",
      body: "old body\n<!-- parthenope-watchdog:event:retry-event:part:1 -->",
    };
    const recorded = queueFetch([
      jsonResponse([existing]),
      jsonResponse([{ login: "u1" }, { login: "u2" }, { login: "u3" }]),
      jsonResponse({ ...ISSUE, number: 51, html_url: "https://github.com/acme/watchdog/issues/51" }, 201),
    ]);
    const adapter = new GithubNativeWatchAdapter({
      config: customConfig,
      github,
      owner: OWNER,
      repository: REPO,
      token: "ghs_test_token",
      tokenEnvName: github.tokenEnv,
      userAgent: config.source.http.userAgent,
      clock: fixedTestClock(),
      logger: createStubLogger(),
      fetchFn: recorded.fetchFn,
    });
    const receipt = await adapter.notify(makeEvent({ eventId: "retry-event" }));

    expect(receipt).toMatchObject({
      status: "delivered",
      externalId: "https://github.com/acme/watchdog/issues/51",
    });
    expect(recorded.calls).toHaveLength(3);
    const created = parseRequestBody(recorded.calls[2]?.init) as { title: string; body: string };
    expect(created.title).toContain("(parte 2/2)");
    expect(created.body).toContain("<!-- parthenope-watchdog:event:retry-event:part:2 -->");
    expect(created.body).toContain("@u3");
    expect(created.body).not.toContain("@u1");
  });

  it("does not create a duplicate issue when an existing issue contains the event marker", async () => {
    const event = makeEvent({ eventId: "stable-event-id" });
    const recorded = queueFetch([
      jsonResponse([
        {
          ...ISSUE,
          body: `old body\n<!-- parthenope-watchdog:event:${event.eventId} -->`,
        },
      ]),
    ]);
    const adapter = makeAdapter(recorded.fetchFn);
    const receipt = await adapter.notify(event);
    expect(receipt).toMatchObject({
      status: "duplicate",
      externalId: ISSUE.html_url,
      eventId: "stable-event-id",
    });
    expect(receipt.detail).toContain("#42");
    expect(recorded.calls).toHaveLength(1);
  });

  it("appends the dedupe label when labels omit it and never duplicates it", async () => {
    const labelsWithoutDedupe = channelConfig.labels.filter(
      (label) => label !== channelConfig.dedupeLabel,
    );
    const customConfig = { ...channelConfig, labels: labelsWithoutDedupe };
    const recorded = queueFetch([jsonResponse([]), jsonResponse([]), jsonResponse(ISSUE, 201)]);
    const adapter = new GithubNativeWatchAdapter({
      config: customConfig,
      github,
      owner: OWNER,
      repository: REPO,
      token: "ghs_test_token",
      tokenEnvName: github.tokenEnv,
      userAgent: config.source.http.userAgent,
      clock: fixedTestClock(),
      logger: createStubLogger(),
      fetchFn: recorded.fetchFn,
    });
    await adapter.notify(makeEvent());
    const createBody = parseRequestBody(recorded.calls[2]?.init) as { labels: string[] };
    expect(createBody.labels).toEqual([...labelsWithoutDedupe, channelConfig.dedupeLabel]);
    expect(new Set(createBody.labels).size).toBe(createBody.labels.length);
  });

  it("still creates the issue when fetching stargazers fails", async () => {
    const recorded = queueFetch([
      jsonResponse([]),
      jsonResponse({ message: "stargazers unavailable" }, 500),
      jsonResponse({ message: "stargazers unavailable" }, 500),
      jsonResponse({ message: "stargazers unavailable" }, 500),
      jsonResponse(ISSUE, 201),
    ]);
    const adapter = makeAdapter(recorded.fetchFn, {
      sleep: () => Promise.resolve(),
    });
    const receipt = await adapter.notify(makeEvent());
    expect(receipt).toMatchObject({ status: "delivered", externalId: ISSUE.html_url });
    const createBody = parseRequestBody(recorded.calls.at(-1)?.init) as { body: string };
    expect(createBody.body).not.toContain("Stargazers:");
  });

  it("returns a failed receipt when GitHub API calls fail", async () => {
    const recorded = queueFetch([jsonResponse({ message: "Validation failed" }, 422)]);
    const adapter = makeAdapter(recorded.fetchFn);
    const receipt = await adapter.notify(makeEvent());
    expect(receipt).toMatchObject({ status: "failed", externalId: null });
    expect(receipt.detail).toContain("422");
  });
});
