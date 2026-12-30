export type HttpFetchErrorKind =
  | "network"
  | "timeout"
  | "http-status"
  | "response-too-large"
  | "invalid-response";

export interface HttpFetchErrorOptions {
  readonly kind: HttpFetchErrorKind;
  readonly url: string;
  readonly retryable: boolean;
  readonly status: number | null;
  readonly retryAfterMs: number | null;
}

export class HttpFetchError extends Error {
  public readonly kind: HttpFetchErrorKind;
  public readonly url: string;
  public readonly retryable: boolean;
  public readonly status: number | null;
  public readonly retryAfterMs: number | null;

  public constructor(message: string, options: HttpFetchErrorOptions) {
    super(message);
    this.name = "HttpFetchError";
    this.kind = options.kind;
    this.url = options.url;
    this.retryable = options.retryable;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }
}
