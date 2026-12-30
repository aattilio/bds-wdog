import { describe, expect, it } from "vitest";
import { loadAppConfig } from "@parthenope/config-data";
import type { HttpFetcherPort, HttpFetchRequest, HttpFetchResult } from "@parthenope/contracts";
import { sha256Hex } from "@parthenope/core-engine";
import {
  ExtractionError,
  HttpFetchError,
  UniparthenopeSnapshotExtractor,
} from "../src/index.js";
import { createStubLogger, makeHttpResult } from "./helpers.js";

const config = loadAppConfig();
const PAGE_URL = config.source.page.url;
const CONTENT_URL = config.source.content.url;
const MEDIA_URL = new URL("/render/media/abc", CONTENT_URL).href;
const NEW_PDF_URL = new URL("/docs/nuovo-avviso.pdf", CONTENT_URL).href;
const PDF_URL = new URL("/docs/avviso.pdf", CONTENT_URL).href;
const IMAGE_URL = new URL("/render/media/image", CONTENT_URL).href;
const MISSING_MEDIA_URL = new URL("/render/media/missing", CONTENT_URL).href;

const BASE_HTML = [
  "<p>Testo <strong>uno</strong></p>",
  `<p><a href="${MEDIA_URL}">Bando</a></p>`,
  `<p><a href="${PDF_URL}">Avviso PDF</a></p>`,
  `<p><a href="${IMAGE_URL}">Immagine</a></p>`,
  '<p><a href="https://example.test/nota">Nota</a></p>',
].join("");

const PAGE_HTML = "<!doctype html><html><body><app-root></app-root></body></html>";

interface ArticleFields {
  readonly titolo: string;
  readonly contenuto: string;
  readonly dataModifica: number;
  readonly autore: string;
}

function articlePayload(fields: Partial<ArticleFields> = {}): Record<string, unknown> {
  return {
    errorCode: 0,
    errorMessage: "NOERROR",
    articolo: {
      articoliId: 2482,
      titolo: "Titolo della selezione",
      contenuto: BASE_HTML,
      dataCreazione: 1_759_147_475_000,
      dataModifica: 1_796_221_899_000,
      dataPubblicazione: 1_759_147_475_000,
      tipoStatoArticoloDescrizione: "PUBBLICATO",
      tipoArticoloDescrizione: "Bandi",
      autore: "Alessandro Della Monica",
      riepilogo: "Riepilogo della selezione",
      ...fields,
    },
  };
}

class FakeFetcher implements HttpFetcherPort {
  public readonly calls: HttpFetchRequest[] = [];
  private readonly handler: (request: HttpFetchRequest) => HttpFetchResult;

  public constructor(handler: (request: HttpFetchRequest) => HttpFetchResult) {
    this.handler = handler;
  }

  public fetch(request: HttpFetchRequest): Promise<HttpFetchResult> {
    this.calls.push(request);
    return Promise.resolve(this.handler(request));
  }
}

function makeExtractor(fetcher: HttpFetcherPort): UniparthenopeSnapshotExtractor {
  return new UniparthenopeSnapshotExtractor({ config, fetcher, logger: createStubLogger() });
}

function headResult(url: string): HttpFetchResult {
  if (url === MEDIA_URL) {
    return makeHttpResult({
      headers: {
        "content-type": "application/pdf",
        "content-length": "5000",
        "content-disposition": 'inline; filename="bando.pdf"',
      },
    });
  }
  if (url === PDF_URL || url === NEW_PDF_URL) {
    return makeHttpResult({
      headers: { "content-type": "application/pdf", "content-length": "1200" },
    });
  }
  if (url === IMAGE_URL) {
    return makeHttpResult({ headers: { "content-type": "image/png" } });
  }
  return makeHttpResult({ status: 404, headers: {} });
}

function jsonOk(body: unknown, headers: Record<string, string> = {}): HttpFetchResult {
  return makeHttpResult({
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    validators: {
      etag: headers.etag ?? null,
      lastModified: headers["last-modified"] ?? null,
    },
  });
}

function htmlOk(body: string, headers: Record<string, string> = {}): HttpFetchResult {
  return makeHttpResult({
    headers: { "content-type": "text/html", ...headers },
    body,
    validators: {
      etag: headers.etag ?? null,
      lastModified: headers["last-modified"] ?? null,
    },
  });
}

function notModified(headers: Record<string, string> = {}): HttpFetchResult {
  return makeHttpResult({
    status: 304,
    headers,
    body: null,
    validators: {
      etag: headers.etag ?? null,
      lastModified: headers["last-modified"] ?? null,
    },
  });
}

const PAGE_HEADERS = {
  etag: '"page-v1"',
  "last-modified": "Wed, 01 Jan 2026 09:00:00 GMT",
};
const ARTICLE_HEADERS = { etag: '"article-v1"' };

function defaultHandler(fields: () => Partial<ArticleFields> = () => ({})): (request: HttpFetchRequest) => HttpFetchResult {
  return (request) => {
    if (request.method === "HEAD") {
      return headResult(request.url);
    }
    if (request.url === PAGE_URL) {
      return htmlOk(PAGE_HTML, PAGE_HEADERS);
    }
    if (request.url === CONTENT_URL) {
      return jsonOk(articlePayload(fields()), ARTICLE_HEADERS);
    }
    throw new Error(`Unexpected request: ${request.method} ${request.url}`);
  };
}

describe("UniparthenopeSnapshotExtractor", () => {
  it("runs the template pipeline and builds a deterministic snapshot", async () => {
    const fetcher = new FakeFetcher(defaultHandler());
    const capturedAt = "2026-01-02T10:00:00.000Z";
    const outcome = await makeExtractor(fetcher).extract({ previous: null, capturedAt });
    expect(outcome.kind).toBe("snapshot");
    if (outcome.kind !== "snapshot") {
      return;
    }
    const snapshot = outcome.snapshot;

    expect(snapshot.targetUrl).toBe(config.source.targetUrl);
    expect(snapshot.title).toBe("Titolo della selezione");
    expect(snapshot.pageHtmlSha256).toBe(sha256Hex(PAGE_HTML));
    expect(snapshot.contentHtmlSha256).toBe(sha256Hex(BASE_HTML));
    expect(snapshot.domText).toBe("Testo uno\nBando\nAvviso PDF\nImmagine\nNota");
    expect(snapshot.domTextSha256).toBe(sha256Hex(snapshot.domText));
    expect(snapshot.metadata).toMatchObject({
      articoliId: 2482,
      dataModifica: 1_796_221_899_000,
      tipoStatoArticoloDescrizione: "PUBBLICATO",
      autore: "Alessandro Della Monica",
    });
    expect(snapshot.validators).toEqual({
      page: { etag: PAGE_HEADERS.etag, lastModified: PAGE_HEADERS["last-modified"] },
      content: { etag: ARTICLE_HEADERS.etag, lastModified: null },
    });
    expect(snapshot.attachments).toHaveLength(2);
    expect(snapshot.attachments.map((attachment) => attachment.url)).toEqual([MEDIA_URL, PDF_URL]);
    expect(snapshot.attachments[0]).toMatchObject({
      label: "Bando",
      contentType: "application/pdf",
      contentLength: 5000,
      contentDisposition: 'inline; filename="bando.pdf"',
      probeStatus: "verified",
    });
    expect(snapshot.attachments[1]?.label).toBe("Avviso PDF");
    expect(snapshot.attachments[0]?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.snapshotId).toMatch(/^[0-9a-f]{64}$/);

    const getCalls = fetcher.calls.filter((call) => call.method === "GET");
    expect(getCalls.map((call) => call.url)).toEqual([PAGE_URL, CONTENT_URL]);
    expect(fetcher.calls.filter((call) => call.method === "HEAD")).toHaveLength(3);
    expect(fetcher.calls.every((call) => call.headers["User-Agent"] === config.source.http.userAgent)).toBe(true);

    const second = await makeExtractor(new FakeFetcher(defaultHandler())).extract({
      previous: null,
      capturedAt: "2026-02-03T11:00:00.000Z",
    });
    expect(second.kind).toBe("snapshot");
    if (second.kind === "snapshot") {
      expect(second.snapshot.snapshotId).toBe(snapshot.snapshotId);
      expect(second.snapshot.capturedAt).toBe("2026-02-03T11:00:00.000Z");
    }
  });

  it("sends conditional validators and returns not-modified when both resources answer 304", async () => {
    const fetcher = new FakeFetcher((request) => {
      if (request.method === "HEAD") {
        return headResult(request.url);
      }
      if (request.url === PAGE_URL) {
        return request.validators?.etag === PAGE_HEADERS.etag
          ? notModified(PAGE_HEADERS)
          : htmlOk(PAGE_HTML, PAGE_HEADERS);
      }
      if (request.url === CONTENT_URL) {
        return request.validators?.etag === ARTICLE_HEADERS.etag
          ? notModified(ARTICLE_HEADERS)
          : jsonOk(articlePayload(), ARTICLE_HEADERS);
      }
      throw new Error("unexpected");
    });
    const extractor = makeExtractor(fetcher);
    const first = await extractor.extract({ previous: null, capturedAt: "2026-01-02T10:00:00.000Z" });
    expect(first.kind).toBe("snapshot");
    if (first.kind !== "snapshot") {
      return;
    }
    const headCallsAfterFirst = fetcher.calls.filter((call) => call.method === "HEAD").length;

    const second = await extractor.extract({
      previous: first.snapshot,
      capturedAt: "2026-01-02T10:20:00.000Z",
    });
    expect(second).toEqual({ kind: "not-modified" });
    const secondRunGets = fetcher.calls.slice(-2);
    expect(secondRunGets.map((call) => call.method)).toEqual(["GET", "GET"]);
    expect(secondRunGets.every((call) => call.validators !== null)).toBe(true);
    expect(fetcher.calls.filter((call) => call.method === "HEAD")).toHaveLength(headCallsAfterFirst);
  });

  it("re-probes attachments when content HTML changes, even if the public page is 304", async () => {
    let fields: Partial<ArticleFields> = {};
    const fetcher = new FakeFetcher((request) => {
      if (request.method === "HEAD") {
        return headResult(request.url);
      }
      if (request.url === PAGE_URL) {
        return request.validators === null ? htmlOk(PAGE_HTML, PAGE_HEADERS) : notModified(PAGE_HEADERS);
      }
      if (request.url === CONTENT_URL) {
        return jsonOk(articlePayload(fields), ARTICLE_HEADERS);
      }
      throw new Error("unexpected");
    });
    const extractor = makeExtractor(fetcher);
    const first = await extractor.extract({ previous: null, capturedAt: "2026-01-02T10:00:00.000Z" });
    expect(first.kind).toBe("snapshot");
    if (first.kind !== "snapshot") {
      return;
    }

    fields = {
      contenuto: `${BASE_HTML}<p><a href="${NEW_PDF_URL}">Nuovo avviso</a></p>`,
      dataModifica: 1_796_221_900_000,
    };
    const second = await extractor.extract({
      previous: first.snapshot,
      capturedAt: "2026-01-02T10:20:00.000Z",
    });
    expect(second.kind).toBe("snapshot");
    if (second.kind !== "snapshot") {
      return;
    }
    expect(second.snapshot.pageHtmlSha256).toBe(first.snapshot.pageHtmlSha256);
    expect(second.snapshot.validators.page).toEqual(first.snapshot.validators.page);
    expect(second.snapshot.attachments).toHaveLength(3);
    expect(second.snapshot.attachments.map((attachment) => attachment.label)).toContain("Nuovo avviso");
    expect(second.snapshot.metadata.dataModifica).toBe(1_796_221_900_000);
    expect(second.snapshot.snapshotId).not.toBe(first.snapshot.snapshotId);
  });

  it("reuses attachment fingerprints without HEAD requests when content HTML is unchanged", async () => {
    let pageHtml = PAGE_HTML;
    const fetcher = new FakeFetcher((request) => {
      if (request.method === "HEAD") {
        return headResult(request.url);
      }
      if (request.url === PAGE_URL) {
        return htmlOk(pageHtml, PAGE_HEADERS);
      }
      if (request.url === CONTENT_URL) {
        return jsonOk(articlePayload(), ARTICLE_HEADERS);
      }
      throw new Error("unexpected");
    });
    const extractor = makeExtractor(fetcher);
    const first = await extractor.extract({ previous: null, capturedAt: "2026-01-02T10:00:00.000Z" });
    expect(first.kind).toBe("snapshot");
    if (first.kind !== "snapshot") {
      return;
    }
    const headCallsBefore = fetcher.calls.filter((call) => call.method === "HEAD").length;

    pageHtml = `${PAGE_HTML}<!-- nuovo deploy del portale -->`;
    const second = await extractor.extract({
      previous: first.snapshot,
      capturedAt: "2026-01-02T10:20:00.000Z",
    });
    expect(second.kind).toBe("snapshot");
    if (second.kind !== "snapshot") {
      return;
    }
    expect(second.snapshot.pageHtmlSha256).not.toBe(first.snapshot.pageHtmlSha256);
    expect(second.snapshot.attachments).toEqual(first.snapshot.attachments);
    expect(fetcher.calls.filter((call) => call.method === "HEAD")).toHaveLength(headCallsBefore);
  });

  it("marks failing .pdf links as assumed-pdf, skips unverified media and non-PDF media", async () => {
    const html = [
      `<p><a href="${MEDIA_URL}">Immagine</a></p>`,
      `<p><a href="${MISSING_MEDIA_URL}">Media mancante</a></p>`,
      `<p><a href="${PDF_URL}">Avviso PDF</a></p>`,
    ].join("");
    const fetcher = new FakeFetcher((request) => {
      if (request.method === "HEAD") {
        if (request.url === MEDIA_URL) {
          return makeHttpResult({ headers: { "content-type": "image/png" } });
        }
        throw new HttpFetchError("probe failed", {
          kind: "network",
          url: request.url,
          retryable: false,
          status: null,
          retryAfterMs: null,
        });
      }
      if (request.url === PAGE_URL) {
        return htmlOk(PAGE_HTML, PAGE_HEADERS);
      }
      if (request.url === CONTENT_URL) {
        return jsonOk(articlePayload({ contenuto: html }), ARTICLE_HEADERS);
      }
      throw new Error("unexpected");
    });
    const outcome = await makeExtractor(fetcher).extract({
      previous: null,
      capturedAt: "2026-01-02T10:00:00.000Z",
    });
    expect(outcome.kind).toBe("snapshot");
    if (outcome.kind !== "snapshot") {
      return;
    }
    expect(outcome.snapshot.attachments).toHaveLength(1);
    expect(outcome.snapshot.attachments[0]).toMatchObject({
      url: PDF_URL,
      label: "Avviso PDF",
      contentType: null,
      probeStatus: "assumed-pdf",
    });
  });

  it("fails explicitly on malformed article payloads or 304 without persisted state", async () => {
    const malformed = new FakeFetcher((request) => {
      if (request.method === "HEAD") {
        return headResult(request.url);
      }
      return request.url === PAGE_URL ? htmlOk(PAGE_HTML, PAGE_HEADERS) : jsonOk({ errorCode: 1 });
    });
    await expect(
      makeExtractor(malformed).extract({ previous: null, capturedAt: "2026-01-02T10:00:00.000Z" }),
    ).rejects.toThrow(ExtractionError);

    const notModifiedUnexpectedly = new FakeFetcher((request) => {
      if (request.url === PAGE_URL) {
        return notModified(PAGE_HEADERS);
      }
      return jsonOk(articlePayload(), ARTICLE_HEADERS);
    });
    await expect(
      makeExtractor(notModifiedUnexpectedly).extract({ previous: null, capturedAt: "2026-01-02T10:00:00.000Z" }),
    ).rejects.toThrow(/without a persisted previous snapshot/);
  });
});
