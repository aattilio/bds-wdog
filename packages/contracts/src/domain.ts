import type { JsonValue } from "./json.js";

export type DiffStrategyKind = "html-hash" | "dom-text" | "metadata" | "pdf-links";

export type ChangeKind = "added" | "removed" | "modified";

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
  readonly retryableStatuses: readonly number[];
  readonly retryOnNetworkError: boolean;
  readonly respectRetryAfter: boolean;
  readonly maxRetryAfterMs: number;
}

export interface HttpValidators {
  readonly etag: string | null;
  readonly lastModified: string | null;
}

export interface HttpFetchRequest {
  readonly url: string;
  readonly method: "GET" | "HEAD";
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly validators: HttpValidators | null;
  readonly retry: RetryPolicy;
}

export interface HttpFetchResult {
  readonly status: number;
  /** Header names are lower-cased. */
  readonly headers: Readonly<Record<string, string>>;
  /** `null` for 304 responses and HEAD responses. */
  readonly body: string | null;
  readonly validators: HttpValidators;
  readonly fetchedAt: string;
}

export type AttachmentProbeStatus = "verified" | "assumed-pdf" | "unverified";

export interface AttachmentSnapshot {
  readonly url: string;
  readonly label: string;
  readonly contentType: string | null;
  readonly contentLength: number | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly contentDisposition: string | null;
  readonly fingerprint: string;
  readonly probeStatus: AttachmentProbeStatus;
}

export interface SnapshotValidators {
  readonly page: HttpValidators;
  readonly content: HttpValidators;
}

export interface PageSnapshot {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly sourceId: string;
  readonly capturedAt: string;
  readonly targetUrl: string;
  readonly title: string;
  readonly pageHtmlSha256: string;
  readonly contentHtmlSha256: string;
  readonly domText: string;
  readonly domTextSha256: string;
  readonly metadata: Readonly<Record<string, JsonValue>>;
  readonly attachments: readonly AttachmentSnapshot[];
  readonly validators: SnapshotValidators;
}

export type SnapshotExtractionOutcome =
  | { readonly kind: "not-modified" }
  | { readonly kind: "snapshot"; readonly snapshot: PageSnapshot };

export interface FieldChange {
  readonly field: string;
  readonly kind: ChangeKind;
  readonly before: string | null;
  readonly after: string | null;
}

export interface StrategyDiff {
  readonly strategyId: string;
  readonly kind: DiffStrategyKind;
  readonly changed: boolean;
  readonly summary: string;
  readonly details: readonly FieldChange[];
}

export interface ExtractionInput {
  readonly previous: PageSnapshot | null;
  readonly capturedAt: string;
}

export interface SnapshotRetention {
  readonly maxSnapshots: number;
  readonly keepHistory: boolean;
}

export interface RunSummary {
  readonly sourceId: string;
  readonly status:
    | "baseline"
    | "unchanged"
    | "changed"
    | "notification-failed"
    | "dry-run-baseline"
    | "dry-run-unchanged"
    | "dry-run-would-notify";
  readonly event: PageChangedEvent | null;
  readonly notificationReport: NotificationReport | null;
  readonly snapshotId: string | null;
}

export type NotificationChannel = "github-native" | "optin-email" | "ntfy" | "mock";

export type NotificationStatus = "delivered" | "duplicate" | "skipped" | "failed";

export interface NotificationReceipt {
  readonly channel: NotificationChannel;
  readonly provider: string;
  readonly eventId: string;
  /** The institutional page URL the recipient must open. */
  readonly targetUrl: string;
  readonly status: NotificationStatus;
  readonly externalId: string | null;
  readonly detail: string;
}

export interface NotificationReport {
  readonly eventId: string;
  readonly receipts: readonly NotificationReceipt[];
  readonly ok: boolean;
}

export interface NotificationPort {
  readonly channel: NotificationChannel;
  readonly provider: string;
  notify(event: PageChangedEvent): Promise<NotificationReceipt>;
}

export interface PageChangedEvent {
  readonly eventId: string;
  readonly type: "PageChangedEvent";
  readonly sourceId: string;
  readonly sourceName: string;
  readonly targetUrl: string;
  readonly detectedAt: string;
  readonly previousSnapshotId: string;
  readonly currentSnapshotId: string;
  readonly title: string;
  readonly diffs: readonly StrategyDiff[];
}
