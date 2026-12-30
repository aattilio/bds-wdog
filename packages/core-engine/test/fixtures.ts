import type {
  AttachmentSnapshot,
  LoggerPort,
  MetricLabels,
  MetricsPort,
  MetricsSnapshot,
  PageSnapshot,
} from "@parthenope/contracts";
import { sha256Hex } from "../src/hash.js";

export const BASE_TARGET_URL = "https://example.test/Portale-Ateneo/articolo/TEST-SLUG";
export const BASE_SOURCE_ID = "test-source";

export function makeAttachment(overrides: Partial<AttachmentSnapshot> = {}): AttachmentSnapshot {
  return {
    url: "https://example.test/media/bando",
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
  const metadata = overrides.metadata ?? {
    titolo: "Titolo di prova",
    dataModifica: 1_700_000_000_000,
    autore: "Ufficio Test",
  };
  return {
    schemaVersion: 1,
    snapshotId: overrides.snapshotId ?? sha256Hex(`snapshot:${domText}:${JSON.stringify(metadata)}`),
    sourceId: BASE_SOURCE_ID,
    capturedAt: "2026-01-01T10:00:00.000Z",
    targetUrl: BASE_TARGET_URL,
    title: "Titolo di prova",
    pageHtmlSha256: "page-hash-1",
    contentHtmlSha256: "content-hash-1",
    domText,
    domTextSha256: sha256Hex(domText),
    metadata,
    attachments: [makeAttachment()],
    validators: {
      page: { etag: '"page-v1"', lastModified: "Wed, 01 Jan 2026 09:00:00 GMT" },
      content: { etag: null, lastModified: null },
    },
    ...overrides,
  };
}

export interface TestLogger extends LoggerPort {
  readonly entries: { level: string; message: string; context: Readonly<Record<string, unknown>> | undefined }[];
}

export function createTestLogger(): TestLogger {
  const entries: TestLogger["entries"] = [];
  const logger: TestLogger = {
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

export interface TestMetrics extends MetricsPort {
  readonly increments: { name: string; value: number; labels: MetricLabels | undefined }[];
}

export function createTestMetrics(): TestMetrics {
  const increments: TestMetrics["increments"] = [];
  const gauges = new Map<string, number>();
  const observations = new Map<string, number[]>();
  return {
    increments,
    increment(name, value = 1, labels) {
      increments.push({ name, value, labels });
    },
    gauge(name, value) {
      gauges.set(name, value);
    },
    observe(name, value) {
      const values = observations.get(name) ?? [];
      values.push(value);
      observations.set(name, values);
    },
    snapshot(): MetricsSnapshot {
      return {
        counters: {},
        gauges: Object.fromEntries(gauges),
        observations: Object.fromEntries(observations),
      };
    },
  };
}
