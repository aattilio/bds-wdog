import type {
  AttachmentSnapshot,
  ClockPort,
  HttpFetchResult,
  LoggerPort,
  MetricLabels,
  MetricsPort,
  MetricsSnapshot,
  PageChangedEvent,
  PageSnapshot,
} from "@parthenope/contracts";
import { sha256Hex } from "@parthenope/core-engine";
import type { FetchLike } from "../src/index.js";

export const TEST_NOW = "2026-01-02T10:00:00.000Z";

export function fixedTestClock(iso = TEST_NOW): ClockPort {
  return { now: () => new Date(iso) };
}

export interface StubLogger extends LoggerPort {
  readonly entries: { level: string; message: string; context: Readonly<Record<string, unknown>> | undefined }[];
}

export function createStubLogger(): StubLogger {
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

export interface StubMetrics extends MetricsPort {
  readonly increments: { name: string; value: number; labels: MetricLabels | undefined }[];
}

export function createStubMetrics(): StubMetrics {
  const increments: StubMetrics["increments"] = [];
  return {
    increments,
    increment(name, value = 1, labels) {
      increments.push({ name, value, labels });
    },
    gauge() {
      /* not needed in adapter tests */
    },
    observe() {
      /* not needed in adapter tests */
    },
    snapshot(): MetricsSnapshot {
      return { counters: {}, gauges: {}, observations: {} };
    },
  };
}

export interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

export interface RecordedFetch {
  readonly fetchFn: FetchLike;
  readonly calls: FetchCall[];
}

export function recordingFetch(
  responder: (call: FetchCall, index: number) => Response | Promise<Response>,
): RecordedFetch {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetchFn: (url, init) => {
      const call: FetchCall = { url, init };
      calls.push(call);
      return Promise.resolve(responder(call, calls.length - 1));
    },
  };
}

export function queueFetch(responses: readonly (Response | Error)[]): RecordedFetch {
  let index = 0;
  return recordingFetch(() => {
    const response = responses[index];
    index += 1;
    if (response === undefined) {
      throw new Error(`Unexpected fetch call #${index}`);
    }
    if (response instanceof Error) {
      throw response;
    }
    return response;
  });
}

export function headerValue(init: RequestInit, name: string): string | null {
  const headers = init.headers;
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  if (Array.isArray(headers)) {
    const entry = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
    return entry?.[1] ?? null;
  }
  if (headers !== undefined) {
    const record = headers as Record<string, string>;
    const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    return key === undefined ? null : (record[key] ?? null);
  }
  return null;
}

export function parseRequestBody(init: RequestInit | undefined): unknown {
  const body = init?.body;
  if (typeof body !== "string") {
    throw new Error("Expected a string request body");
  }
  return JSON.parse(body) as unknown;
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function textResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

export function makeHttpResult(overrides: Partial<HttpFetchResult> = {}): HttpFetchResult {
  return {
    status: 200,
    headers: { "content-type": "text/html" },
    body: "",
    validators: { etag: null, lastModified: null },
    fetchedAt: TEST_NOW,
    ...overrides,
  };
}

export function makeAttachment(overrides: Partial<AttachmentSnapshot> = {}): AttachmentSnapshot {
  return {
    url: "https://example.test/docs/bando.pdf",
    label: "Bando",
    contentType: "application/pdf",
    contentLength: 1000,
    etag: '"v1"',
    lastModified: null,
    contentDisposition: 'inline; filename="bando.pdf"',
    fingerprint: "attachment-fingerprint-1",
    probeStatus: "verified",
    ...overrides,
  };
}

export function makeSnapshot(overrides: Partial<PageSnapshot> = {}): PageSnapshot {
  const domText = overrides.domText ?? "Prima riga\nSeconda riga";
  return {
    schemaVersion: 1,
    snapshotId: overrides.snapshotId ?? sha256Hex(`snapshot:${domText}`),
    sourceId: "test-source",
    capturedAt: "2026-01-01T10:00:00.000Z",
    targetUrl: "https://example.test/Portale-Ateneo/articolo/TEST",
    title: "Titolo di prova",
    pageHtmlSha256: "page-hash-1",
    contentHtmlSha256: "content-hash-1",
    domText,
    domTextSha256: sha256Hex(domText),
    metadata: { titolo: "Titolo di prova" },
    attachments: [],
    validators: {
      page: { etag: '"page-v1"', lastModified: "Wed, 01 Jan 2026 09:00:00 GMT" },
      content: { etag: null, lastModified: null },
    },
    ...overrides,
  };
}

export function makeEvent(overrides: Partial<PageChangedEvent> = {}): PageChangedEvent {
  return {
    eventId: "event-abc123",
    type: "PageChangedEvent",
    sourceId: "test-source",
    sourceName: "Fonte di prova",
    targetUrl: "https://example.test/Portale-Ateneo/articolo/TEST",
    detectedAt: TEST_NOW,
    previousSnapshotId: "prev",
    currentSnapshotId: "curr",
    title: "Titolo di prova",
    diffs: [
      {
        strategyId: "content-text",
        kind: "dom-text",
        changed: true,
        summary: "Normalized DOM text changed (+1/-1 lines)",
        details: [{ field: "domText", kind: "modified", before: "prima", after: "dopo" }],
      },
    ],
    ...overrides,
  };
}
