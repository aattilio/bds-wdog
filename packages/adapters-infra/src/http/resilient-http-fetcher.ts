import type {
  ClockPort,
  HttpFetcherPort,
  HttpFetchRequest,
  HttpFetchResult,
  HttpValidators,
  LoggerPort,
  RetryPolicy,
} from "@parthenope/contracts";
import { HttpFetchError } from "./errors.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type SleepFn = (milliseconds: number) => Promise<void>;

export interface ResilientHttpFetcherOptions {
  readonly clock: ClockPort;
  readonly fetchFn?: FetchLike;
  readonly sleep?: SleepFn;
  readonly random?: () => number;
  readonly logger?: LoggerPort;
}

const defaultSleep: SleepFn = (milliseconds) =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) {
    return null;
  }
  return Math.max(0, timestamp - nowMs);
}

function validatorsFromHeaders(
  headers: Readonly<Record<string, string>>,
  fallback: HttpValidators | null,
): HttpValidators {
  return {
    etag: headers.etag ?? fallback?.etag ?? null,
    lastModified: headers["last-modified"] ?? fallback?.lastModified ?? null,
  };
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key.toLowerCase()] = value;
  });
  return record;
}

async function readBodyLimited(response: Response, maxBytes: number, url: string): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    await response.body?.cancel();
    throw new HttpFetchError(`Response exceeds ${maxBytes} bytes (content-length=${declared})`, {
      kind: "response-too-large",
      url,
      retryable: false,
      status: response.status,
      retryAfterMs: null,
    });
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new HttpFetchError(`Response exceeds ${maxBytes} bytes`, {
        kind: "response-too-large",
        url,
        retryable: false,
        status: response.status,
        retryAfterMs: null,
      });
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    const value: unknown = chunk.value;
    if (!(value instanceof Uint8Array)) {
      await reader.cancel();
      throw new HttpFetchError("Response stream produced a non-binary chunk", {
        kind: "invalid-response",
        url,
        retryable: false,
        status: response.status,
        retryAfterMs: null,
      });
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpFetchError(`Response exceeds ${maxBytes} bytes`, {
        kind: "response-too-large",
        url,
        retryable: false,
        status: response.status,
        retryAfterMs: null,
      });
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Adapter around Fetch with explicit per-attempt timeout, size limit, bounded
 * conditional headers (`ETag` / `Last-Modified`) and data-driven retries.
 */
export class ResilientHttpFetcher implements HttpFetcherPort {
  private readonly clock: ClockPort;
  private readonly fetchFn: FetchLike;
  private readonly sleep: SleepFn;
  private readonly random: () => number;
  private readonly logger: LoggerPort | undefined;

  public constructor(options: ResilientHttpFetcherOptions) {
    this.clock = options.clock;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.logger = options.logger;
  }

  public async fetch(request: HttpFetchRequest): Promise<HttpFetchResult> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.attempt(request, attempt);
      } catch (error: unknown) {
        const fetchError =
          error instanceof HttpFetchError
            ? error
            : new HttpFetchError(error instanceof Error ? error.message : String(error), {
                kind: "network",
                url: request.url,
                retryable: request.retry.retryOnNetworkError,
                status: null,
                retryAfterMs: null,
              });
        if (!fetchError.retryable || attempt >= request.retry.maxAttempts) {
          throw fetchError;
        }
        const waitMs = this.retryDelay(request.retry, attempt, fetchError.retryAfterMs);
        this.logger?.warn("retrying HTTP request", {
          url: request.url,
          method: request.method,
          attempt,
          maxAttempts: request.retry.maxAttempts,
          waitMs,
          errorKind: fetchError.kind,
          status: fetchError.status,
        });
        await this.sleep(waitMs);
      }
    }
  }

  private retryDelay(policy: RetryPolicy, attempt: number, retryAfterMs: number | null): number {
    const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
    const jitter = exponential * policy.jitterRatio * (this.random() * 2 - 1);
    const backoff = Math.max(0, Math.round(exponential + jitter));
    if (retryAfterMs === null) {
      return backoff;
    }
    return Math.min(policy.maxRetryAfterMs, Math.max(backoff, retryAfterMs));
  }

  private async attempt(request: HttpFetchRequest, attempt: number): Promise<HttpFetchResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, request.timeoutMs);

    try {
      const headers = new Headers(request.headers);
      if (request.validators?.etag !== null && request.validators?.etag !== undefined) {
        headers.set("If-None-Match", request.validators.etag);
      }
      if (request.validators?.lastModified !== null && request.validators?.lastModified !== undefined) {
        headers.set("If-Modified-Since", request.validators.lastModified);
      }

      let response: Response;
      try {
        response = await this.fetchFn(request.url, {
          method: request.method,
          headers,
          redirect: "follow",
          signal: controller.signal,
        });
      } catch (error: unknown) {
        if (controller.signal.aborted || isAbortError(error)) {
          throw new HttpFetchError(`Request timed out after ${request.timeoutMs}ms`, {
            kind: "timeout",
            url: request.url,
            retryable: request.retry.retryOnNetworkError,
            status: null,
            retryAfterMs: null,
          });
        }
        throw new HttpFetchError(error instanceof Error ? error.message : String(error), {
          kind: "network",
          url: request.url,
          retryable: request.retry.retryOnNetworkError,
          status: null,
          retryAfterMs: null,
        });
      }

      const headersRecord = headersToRecord(response.headers);
      const validators = validatorsFromHeaders(headersRecord, request.validators);

      if (response.status === 304) {
        await response.body?.cancel();
        return {
          status: 304,
          headers: headersRecord,
          body: null,
          validators,
          fetchedAt: this.clock.now().toISOString(),
        };
      }

      if (!response.ok) {
        await response.body?.cancel();
        const retryAfterMs = request.retry.respectRetryAfter
          ? parseRetryAfter(response.headers.get("retry-after"), this.clock.now().getTime())
          : null;
        throw new HttpFetchError(`HTTP ${response.status} for ${request.url}`, {
          kind: "http-status",
          url: request.url,
          retryable: request.retry.retryableStatuses.includes(response.status),
          status: response.status,
          retryAfterMs,
        });
      }

      let body: string | null = null;
      if (request.method !== "HEAD") {
        try {
          body = await readBodyLimited(response, request.maxResponseBytes, request.url);
        } catch (error: unknown) {
          if (error instanceof HttpFetchError) {
            throw error;
          }
          if (controller.signal.aborted || isAbortError(error)) {
            throw new HttpFetchError(`Response body timed out after ${request.timeoutMs}ms`, {
              kind: "timeout",
              url: request.url,
              retryable: request.retry.retryOnNetworkError,
              status: response.status,
              retryAfterMs: null,
            });
          }
          throw new HttpFetchError(error instanceof Error ? error.message : String(error), {
            kind: "network",
            url: request.url,
            retryable: request.retry.retryOnNetworkError,
            status: response.status,
            retryAfterMs: null,
          });
        }
      }

      this.logger?.debug("HTTP fetch succeeded", {
        url: request.url,
        method: request.method,
        status: response.status,
        attempt,
        bytes: body === null ? null : Buffer.byteLength(body, "utf8"),
      });
      return {
        status: response.status,
        headers: headersRecord,
        body,
        validators,
        fetchedAt: this.clock.now().toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
