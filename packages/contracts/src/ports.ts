import type {
  ExtractionInput,
  HttpFetchRequest,
  HttpFetchResult,
  NotificationPort,
  NotificationReport,
  PageChangedEvent,
  PageSnapshot,
  SnapshotExtractionOutcome,
  SnapshotRetention,
} from "./domain.js";

export interface HttpFetcherPort {
  fetch(request: HttpFetchRequest): Promise<HttpFetchResult>;
}

export interface SnapshotExtractorPort {
  extract(input: ExtractionInput): Promise<SnapshotExtractionOutcome>;
}

export interface SnapshotRepositoryPort {
  loadLatest(sourceId: string): Promise<PageSnapshot | null>;
  save(snapshot: PageSnapshot, retention: SnapshotRetention): Promise<void>;
}

export interface ClockPort {
  now(): Date;
}

export type LogContext = Readonly<Record<string, unknown>>;

export interface LoggerPort {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  child(bindings: LogContext): LoggerPort;
}

export type MetricLabels = Readonly<Record<string, string>>;

export interface MetricsSnapshot {
  readonly counters: Readonly<Record<string, number>>;
  readonly gauges: Readonly<Record<string, number>>;
  readonly observations: Readonly<Record<string, readonly number[]>>;
}

export interface MetricsPort {
  increment(name: string, value?: number, labels?: MetricLabels): void;
  gauge(name: string, value: number, labels?: MetricLabels): void;
  observe(name: string, value: number, labels?: MetricLabels): void;
  snapshot(): MetricsSnapshot;
}

export interface EventObserver<TEvent> {
  readonly name: string;
  /** May return a value or a Promise; the bus awaits it inside an isolated try/catch. */
  handle(event: TEvent): unknown;
}

export type ObserverOutcome =
  | { readonly observer: string; readonly ok: true; readonly value: unknown }
  | { readonly observer: string; readonly ok: false; readonly error: unknown };

export interface EventBusPort<TEvent> {
  subscribe(observer: EventObserver<TEvent>): () => void;
  publish(event: TEvent): Promise<readonly ObserverOutcome[]>;
}

export interface NotificationRouterPort {
  readonly name: string;
  notify(event: PageChangedEvent): Promise<NotificationReport>;
  readonly ports: readonly NotificationPort[];
}
