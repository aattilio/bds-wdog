import { describe, expect, it } from "vitest";
import { loadAppConfig } from "@parthenope/config-data";
import type { HttpFetchRequest, HttpValidators } from "@parthenope/contracts";
import {
  HttpFetchError,
  ResilientHttpFetcher,
  type FetchLike,
  type SleepFn,
} from "../src/index.js";
import {
  createStubLogger,
  fixedTestClock,
  headerValue,
  queueFetch,
  textResponse,
} from "./helpers.js";

const baseConfig = loadAppConfig();

function makeRequest(overrides: Partial<HttpFetchRequest> = {}): HttpFetchRequest {
  const http = baseConfig.source.http;
  return {
    url: "https://example.test/resource",
    method: "GET",
    headers: { "User-Agent": http.userAgent, Accept: "text/plain" },
    timeoutMs: http.timeoutMs,
    maxResponseBytes: http.maxResponseBytes,
    validators: null,
    retry: http.retry,
    ...overrides,
  };
}

function recordingSleep(): { sleep: SleepFn; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: (milliseconds) => {
      delays.push(milliseconds);
      return Promise.resolve();
    },
  };
}

describe("ResilientHttpFetcher conditional requests", () => {
  it("stores ETag/Last-Modified and sends conditional headers, handling 304", async () => {
    const recorded = queueFetch([
      textResponse("pagina v1", 200, {
        etag: '"v1"',
        "last-modified": "Wed, 01 Jan 2026 09:00:00 GMT",
        "content-type": "text/html",
      }),
      new Response(null, { status: 304, headers: { etag: '"v1"' } }),
    ]);
    const fetcher = new ResilientHttpFetcher({
      clock: fixedTestClock(),
      fetchFn: recorded.fetchFn,
      sleep: recordingSleep().sleep,
    });

    const first = await fetcher.fetch(makeRequest());
    expect(first.status).toBe(200);
    expect(first.body).toBe("pagina v1");
    expect(first.validators).toEqual({
      etag: '"v1"',
      lastModified: "Wed, 01 Jan 2026 09:00:00 GMT",
    });
    expect(first.headers["content-type"]).toBe("text/html");
    expect(headerValue(recorded.calls[0]?.init ?? {}, "If-None-Match")).toBeNull();

    const validators: HttpValidators = first.validators;
    const second = await fetcher.fetch(makeRequest({ validators }));
    expect(second.status).toBe(304);
    expect(second.body).toBeNull();
    expect(second.validators.etag).toBe('"v1"');
    expect(second.validators.lastModified).toBe("Wed, 01 Jan 2026 09:00:00 GMT");

    const conditionalInit = recorded.calls[1]?.init;
    expect(conditionalInit).toBeDefined();
    expect(headerValue(conditionalInit ?? {}, "If-None-Match")).toBe('"v1"');
    expect(headerValue(conditionalInit ?? {}, "If-Modified-Since")).toBe(
      "Wed, 01 Jan 2026 09:00:00 GMT",
    );
  });

  it("does not read a body for HEAD requests", async () => {
    const recorded = queueFetch([new Response(null, { status: 200, headers: { "content-type": "application/pdf" } })]);
    const fetcher = new ResilientHttpFetcher({
      clock: fixedTestClock(),
      fetchFn: recorded.fetchFn,
      sleep: recordingSleep().sleep,
    });
    const result = await fetcher.fetch(makeRequest({ method: "HEAD" }));
    expect(result.body).toBeNull();
    expect(result.headers["content-type"]).toBe("application/pdf");
    expect(recorded.calls[0]?.init.method).toBe("HEAD");
  });
});

describe("ResilientHttpFetcher retries and limits", () => {
  it("retries retryable statuses with exponential backoff and no jitter when random=0.5", async () => {
    const recorded = queueFetch([
      textResponse("down", 503),
      textResponse("still down", 502),
      textResponse("ok", 200),
    ]);
    const delays: number[] = [];
    const fetcher = new ResilientHttpFetcher({
      clock: fixedTestClock(),
      fetchFn: recorded.fetchFn,
      random: () => 0.5,
      sleep: (milliseconds) => {
        delays.push(milliseconds);
        return Promise.resolve();
      },
      logger: createStubLogger(),
    });

    const result = await fetcher.fetch(makeRequest());
    expect(result.body).toBe("ok");
    expect(recorded.calls).toHaveLength(3);
    expect(delays).toEqual([500, 1000]);
  });

  it("honours Retry-After on 429 and caps it to maxRetryAfterMs", async () => {
    const recorded = queueFetch([
      textResponse("rate limited", 429, { "retry-after": "2" }),
      textResponse("rate limited again", 429, { "retry-after": "120" }),
      textResponse("never reached", 200),
    ]);
    const { sleep, delays } = recordingSleep();
    const fetcher = new ResilientHttpFetcher({
      clock: fixedTestClock(),
      fetchFn: recorded.fetchFn,
      random: () => 0.5,
      sleep,
    });
    const request = makeRequest({
      retry: { ...baseConfig.source.http.retry, maxAttempts: 2, maxRetryAfterMs: 30_000 },
    });
    await expect(fetcher.fetch(request)).rejects.toMatchObject({
      name: "HttpFetchError",
      kind: "http-status",
      status: 429,
    });
    expect(delays).toEqual([2000]);
  });

  it("does not retry a non-retryable 404", async () => {
    const recorded = queueFetch([textResponse("missing", 404)]);
    const { sleep, delays } = recordingSleep();
    const fetcher = new ResilientHttpFetcher({
      clock: fixedTestClock(),
      fetchFn: recorded.fetchFn,
      sleep,
    });
    const error: unknown = await fetcher.fetch(makeRequest()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpFetchError);
    expect(error).toMatchObject({ kind: "http-status", status: 404, retryable: false });
    expect(recorded.calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("stops after maxAttempts on persistent 5xx", async () => {
    const recorded = queueFetch([
      textResponse("down-1", 503),
      textResponse("down-2", 503),
      textResponse("down-3", 503),
    ]);
    const { sleep, delays } = recordingSleep();
    const fetcher = new ResilientHttpFetcher({
      clock: fixedTestClock(),
      fetchFn: recorded.fetchFn,
      random: () => 0.5,
      sleep,
    });
    await expect(fetcher.fetch(makeRequest())).rejects.toMatchObject({ status: 503 });
    expect(recorded.calls).toHaveLength(3);
    expect(delays).toEqual([500, 1000]);
  });

  it("retries network errors when configured", async () => {
    const recorded = queueFetch([new TypeError("fetch failed"), textResponse("ok", 200)]);
    const { sleep, delays } = recordingSleep();
    const fetcher = new ResilientHttpFetcher({
      clock: fixedTestClock(),
      fetchFn: recorded.fetchFn,
      random: () => 0.5,
      sleep,
    });
    const result = await fetcher.fetch(makeRequest());
    expect(result.body).toBe("ok");
    expect(delays).toEqual([500]);
  });

  it("aborts and classifies a slow request as a timeout", async () => {
    const fetchFn: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (signal === null || signal === undefined) {
          reject(new Error("missing AbortSignal"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("aborted", "AbortError"));
          },
          { once: true },
        );
      });
    const fetcher = new ResilientHttpFetcher({
      clock: fixedTestClock(),
      fetchFn,
      sleep: recordingSleep().sleep,
    });
    const request = makeRequest({
      timeoutMs: 100,
      retry: { ...baseConfig.source.http.retry, maxAttempts: 1 },
    });
    await expect(fetcher.fetch(request)).rejects.toMatchObject({
      kind: "timeout",
      retryable: true,
    });
  });

  it("rejects responses larger than maxResponseBytes without retrying", async () => {
    const recorded = queueFetch([textResponse("x".repeat(4096), 200)]);
    const { sleep, delays } = recordingSleep();
    const fetcher = new ResilientHttpFetcher({
      clock: fixedTestClock(),
      fetchFn: recorded.fetchFn,
      sleep,
    });
    const error: unknown = await fetcher
      .fetch(makeRequest({ maxResponseBytes: 1024 }))
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: "response-too-large", retryable: false });
    expect(recorded.calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });
});
