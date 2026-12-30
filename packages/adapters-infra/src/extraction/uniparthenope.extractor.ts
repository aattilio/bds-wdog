import { load } from "cheerio";
import type { AppConfig } from "@parthenope/config-data";
import type {
  AttachmentProbeStatus,
  AttachmentSnapshot,
  ExtractionInput,
  HttpFetcherPort,
  HttpFetchRequest,
  HttpFetchResult,
  JsonValue,
  LoggerPort,
  PageSnapshot,
  SnapshotExtractionOutcome,
  SnapshotExtractorPort,
} from "@parthenope/contracts";
import { hashJson, sha256Hex } from "@parthenope/core-engine";

export class ExtractionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ExtractionError";
  }
}

export interface UniparthenopeExtractorOptions {
  readonly config: AppConfig;
  readonly fetcher: HttpFetcherPort;
  readonly logger: LoggerPort;
}

interface LinkCandidate {
  readonly url: string;
  readonly label: string;
}

interface ExtractedArticle {
  readonly title: string;
  readonly contentHtml: string;
  readonly contentHtmlSha256: string;
  readonly domText: string;
  readonly domTextSha256: string;
  readonly metadata: Record<string, JsonValue>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolvePath(root: unknown, path: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const segment of path) {
    if (!isRecord(cursor)) {
      return undefined;
    }
    cursor = cursor[segment];
  }
  return cursor;
}

function parseContentLength(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value.trim())) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function assertPrevious(
  previous: PageSnapshot | null,
  resource: string,
): asserts previous is PageSnapshot {
  if (previous === null) {
    throw new ExtractionError(
      `${resource} returned 304 Not Modified without a persisted previous snapshot`,
    );
  }
}

/**
 * Template Method: `extract` fixes the pipeline (fetch page -> fetch article
 * JSON -> normalize DOM text -> probe PDF attachments -> assemble snapshot).
 * Concrete steps are implemented below and all selectors, regexes, limits and
 * timeouts come from `config-data`.
 */
export class UniparthenopeSnapshotExtractor implements SnapshotExtractorPort {
  private readonly config: AppConfig;
  private readonly fetcher: HttpFetcherPort;
  private readonly logger: LoggerPort;
  private readonly attachmentUrlPatterns: readonly RegExp[];
  private readonly pdfExtensionPattern: RegExp;
  private readonly pdfContentTypePattern: RegExp;
  private readonly lineEndingPattern: RegExp;
  private readonly horizontalWhitespacePattern: RegExp;

  public constructor(options: UniparthenopeExtractorOptions) {
    this.config = options.config;
    this.fetcher = options.fetcher;
    this.logger = options.logger.child({ component: "uniparthenope-extractor" });
    const extraction = options.config.source.extraction;
    this.attachmentUrlPatterns = extraction.attachmentUrlPatterns.map((pattern) => new RegExp(pattern));
    this.pdfExtensionPattern = new RegExp(extraction.pdfExtensionPattern);
    this.pdfContentTypePattern = new RegExp(extraction.pdfContentTypePattern);
    this.lineEndingPattern = new RegExp(extraction.text.normalizeLineEndingsPattern, "gu");
    this.horizontalWhitespacePattern = new RegExp(
      extraction.text.normalizeHorizontalWhitespacePattern,
      "gu",
    );
  }

  public async extract(input: ExtractionInput): Promise<SnapshotExtractionOutcome> {
    const [pageResult, contentResult] = await Promise.all([
      this.fetchPage(input.previous),
      this.fetchContent(input.previous),
    ]);

    const pageNotModified = pageResult.status === 304;
    const contentNotModified = contentResult.status === 304;

    if (pageNotModified || contentNotModified) {
      if (pageNotModified) {
        assertPrevious(input.previous, "Public page");
      }
      if (contentNotModified) {
        assertPrevious(input.previous, "Article API");
      }
    }

    const previous = input.previous;
    if (pageNotModified && contentNotModified && previous !== null) {
      this.logger.info("public page and article API both answered 304");
      return { kind: "not-modified" };
    }

    const pageHtmlSha256 = pageNotModified
      ? (previous!).pageHtmlSha256
      : this.hashPageHtml(pageResult);
    const article = contentNotModified
      ? this.articleFromPrevious(previous!)
      : this.extractArticle(contentResult);

    const attachments = await this.resolveAttachments(previous, contentNotModified, article);

    const snapshot = this.assembleSnapshot({
      capturedAt: input.capturedAt,
      pageHtmlSha256,
      article,
      attachments,
      pageValidators: pageResult.validators,
      contentValidators: contentResult.validators,
    });
    this.logger.info("snapshot extracted", {
      snapshotId: snapshot.snapshotId,
      pageHtmlSha256: snapshot.pageHtmlSha256,
      domTextSha256: snapshot.domTextSha256,
      attachments: snapshot.attachments.length,
    });
    return { kind: "snapshot", snapshot };
  }

  private buildFetchRequest(
    url: string,
    accept: string,
    validators: HttpFetchRequest["validators"],
    timeoutMs: number,
    maxResponseBytes: number,
  ): HttpFetchRequest {
    const http = this.config.source.http;
    return {
      url,
      method: "GET",
      headers: {
        Accept: accept,
        "User-Agent": http.userAgent,
      },
      timeoutMs,
      maxResponseBytes,
      validators,
      retry: http.retry,
    };
  }

  private fetchPage(previous: PageSnapshot | null): Promise<HttpFetchResult> {
    const source = this.config.source;
    return this.fetcher.fetch(
      this.buildFetchRequest(
        source.page.url,
        source.page.accept,
        previous?.validators.page ?? null,
        source.http.timeoutMs,
        source.http.maxResponseBytes,
      ),
    );
  }

  private fetchContent(previous: PageSnapshot | null): Promise<HttpFetchResult> {
    const source = this.config.source;
    return this.fetcher.fetch(
      this.buildFetchRequest(
        source.content.url,
        source.content.accept,
        previous?.validators.content ?? null,
        source.http.timeoutMs,
        source.http.maxResponseBytes,
      ),
    );
  }

  private hashPageHtml(result: HttpFetchResult): string {
    if (result.body === null) {
      throw new ExtractionError("Public page returned 2xx without a body");
    }
    return sha256Hex(result.body);
  }

  private articleFromPrevious(previous: PageSnapshot): ExtractedArticle {
    return {
      title: previous.title,
      contentHtml: "",
      contentHtmlSha256: previous.contentHtmlSha256,
      domText: previous.domText,
      domTextSha256: previous.domTextSha256,
      metadata: { ...previous.metadata },
    };
  }

  private extractArticle(result: HttpFetchResult): ExtractedArticle {
    if (result.body === null) {
      throw new ExtractionError("Article API returned 2xx without a body");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.body);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ExtractionError(`Article API returned invalid JSON: ${reason}`);
    }
    const content = this.config.source.content;
    const article = resolvePath(parsed, content.articlePath);
    if (!isRecord(article)) {
      throw new ExtractionError(
        `Article JSON path "${content.articlePath.join(".")}" is missing or not an object`,
      );
    }
    const title = article[content.titleField];
    if (typeof title !== "string") {
      throw new ExtractionError(`Article field "${content.titleField}" is missing or not a string`);
    }
    const contentHtmlRaw = article[content.contentHtmlField];
    if (typeof contentHtmlRaw !== "string") {
      throw new ExtractionError(
        `Article field "${content.contentHtmlField}" is missing or not a string`,
      );
    }
    const metadata: Record<string, JsonValue> = {};
    for (const field of content.metadataFields) {
      const value = article[field];
      metadata[field] = value === undefined ? null : (value as JsonValue);
    }
    const domText = this.extractDomText(contentHtmlRaw);
    return {
      title,
      contentHtml: contentHtmlRaw,
      contentHtmlSha256: sha256Hex(contentHtmlRaw),
      domText,
      domTextSha256: sha256Hex(domText),
      metadata,
    };
  }

  private extractDomText(contentHtml: string): string {
    const content = this.config.source.content;
    const $ = load(contentHtml);
    $(content.removeSelectors.join(",")).remove();
    $(content.lineBreakSelectors.join(",")).replaceWith("\n");
    $(content.blockSelectors.join(",")).append("\n");
    const root = $(content.contentSelector).first();
    if (root.length === 0) {
      throw new ExtractionError(
        `Content selector "${content.contentSelector}" matched no element`,
      );
    }
    return root
      .text()
      .replace(this.lineEndingPattern, "\n")
      .split("\n")
      .map((line) => line.replace(this.horizontalWhitespacePattern, " ").trim())
      .filter((line) => line.length > 0)
      .join("\n");
  }

  private normalizeInline(value: string): string {
    return value
      .replace(this.lineEndingPattern, " ")
      .replace(this.horizontalWhitespacePattern, " ")
      .trim();
  }

  private extractLinkCandidates(contentHtml: string): readonly LinkCandidate[] {
    const source = this.config.source;
    const $ = load(contentHtml);
    const candidates = new Map<string, string>();
    $(source.extraction.attachmentLinkSelector).each((_, element) => {
      const href = $(element).attr("href");
      if (href === undefined) {
        return;
      }
      let resolved: URL;
      try {
        resolved = new URL(href.trim(), source.content.url);
      } catch {
        this.logger.warn("ignoring malformed attachment href", { href });
        return;
      }
      if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
        return;
      }
      const url = resolved.href;
      if (!this.attachmentUrlPatterns.some((pattern) => pattern.test(url))) {
        return;
      }
      if (!candidates.has(url)) {
        const label = this.normalizeInline($(element).text());
        candidates.set(url, label.length > 0 ? label : url);
      }
    });
    return [...candidates.entries()].map(([url, label]) => ({ url, label }));
  }

  private async resolveAttachments(
    previous: PageSnapshot | null,
    contentNotModified: boolean,
    article: ExtractedArticle,
  ): Promise<readonly AttachmentSnapshot[]> {
    if (contentNotModified && previous !== null) {
      return previous.attachments;
    }
    const probe = this.config.source.extraction.probe;
    const previousContentHash = previous?.contentHtmlSha256;
    if (previous !== null && previousContentHash === article.contentHtmlSha256) {
      if (!probe.reprobeWhenContentUnchanged) {
        this.logger.debug("content HTML unchanged; reusing persisted attachment fingerprints");
        return previous.attachments;
      }
    }
    const candidates = this.extractLinkCandidates(article.contentHtml);
    if (candidates.length > probe.maxAttachments) {
      this.logger.warn("attachment candidate limit reached; extra links are ignored", {
        candidates: candidates.length,
        maxAttachments: probe.maxAttachments,
      });
    }
    const selected = candidates.slice(0, probe.maxAttachments);
    if (!probe.enabled) {
      return selected
        .filter((candidate) => this.pdfExtensionPattern.test(candidate.url))
        .map((candidate) => this.buildAttachment(candidate, null, "assumed-pdf"));
    }
    const resolved: (AttachmentSnapshot | null)[] = new Array<AttachmentSnapshot | null>(
      selected.length,
    ).fill(null);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        const candidate = selected[index];
        if (candidate === undefined) {
          return;
        }
        resolved[index] = await this.probeAttachment(candidate);
      }
    };
    const workerCount = Math.min(probe.concurrency, selected.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return resolved.filter((attachment): attachment is AttachmentSnapshot => attachment !== null);
  }

  private async probeAttachment(candidate: LinkCandidate): Promise<AttachmentSnapshot | null> {
    const source = this.config.source;
    const probe = source.extraction.probe;
    try {
      const result = await this.fetcher.fetch({
        url: candidate.url,
        method: probe.method,
        headers: {
          Accept: probe.accept,
          "User-Agent": source.http.userAgent,
        },
        timeoutMs: probe.timeoutMs,
        maxResponseBytes: probe.maxResponseBytes,
        validators: null,
        retry: source.http.retry,
      });
      const contentType = result.headers["content-type"] ?? null;
      const isPdf =
        (contentType !== null && this.pdfContentTypePattern.test(contentType)) ||
        this.pdfExtensionPattern.test(candidate.url);
      if (!isPdf) {
        this.logger.debug("attachment candidate is not a PDF; skipped", {
          url: candidate.url,
          contentType,
        });
        return null;
      }
      return this.buildAttachment(candidate, result.headers, "verified");
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      const looksLikePdf = this.pdfExtensionPattern.test(candidate.url);
      this.logger.warn("attachment probe failed", {
        url: candidate.url,
        assumedPdfByExtension: looksLikePdf,
        error: reason,
      });
      return looksLikePdf ? this.buildAttachment(candidate, null, "assumed-pdf") : null;
    }
  }

  private buildAttachment(
    candidate: LinkCandidate,
    headers: Readonly<Record<string, string>> | null,
    probeStatus: AttachmentProbeStatus,
  ): AttachmentSnapshot {
    const contentType = headers?.["content-type"] ?? null;
    const contentLength = parseContentLength(headers?.["content-length"]);
    const etag = headers?.etag ?? null;
    const lastModified = headers?.["last-modified"] ?? null;
    const contentDisposition = headers?.["content-disposition"] ?? null;
    const fingerprint = hashJson({
      url: candidate.url,
      contentType,
      contentLength,
      etag,
      lastModified,
      contentDisposition,
      probeStatus,
    });
    return {
      url: candidate.url,
      label: candidate.label,
      contentType,
      contentLength,
      etag,
      lastModified,
      contentDisposition,
      fingerprint,
      probeStatus,
    };
  }

  private assembleSnapshot(input: {
    readonly capturedAt: string;
    readonly pageHtmlSha256: string;
    readonly article: ExtractedArticle;
    readonly attachments: readonly AttachmentSnapshot[];
    readonly pageValidators: PageSnapshot["validators"]["page"];
    readonly contentValidators: PageSnapshot["validators"]["content"];
  }): PageSnapshot {
    const source = this.config.source;
    const snapshotId = hashJson({
      sourceId: source.id,
      targetUrl: source.targetUrl,
      pageHtmlSha256: input.pageHtmlSha256,
      contentHtmlSha256: input.article.contentHtmlSha256,
      domTextSha256: input.article.domTextSha256,
      title: input.article.title,
      metadata: input.article.metadata,
      attachments: input.attachments.map((attachment) => ({
        url: attachment.url,
        label: attachment.label,
        fingerprint: attachment.fingerprint,
        probeStatus: attachment.probeStatus,
      })),
    });
    return {
      schemaVersion: 1,
      snapshotId,
      sourceId: source.id,
      capturedAt: input.capturedAt,
      targetUrl: source.targetUrl,
      title: input.article.title,
      pageHtmlSha256: input.pageHtmlSha256,
      contentHtmlSha256: input.article.contentHtmlSha256,
      domText: input.article.domText,
      domTextSha256: input.article.domTextSha256,
      metadata: input.article.metadata,
      attachments: input.attachments,
      validators: {
        page: input.pageValidators,
        content: input.contentValidators,
      },
    };
  }
}
