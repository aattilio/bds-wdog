# Architecture — Parthenope Watchdog

This document describes the architecture of the Parthenope Watchdog monorepo,
the GoF patterns used, the data flow and the constraints that shaped the design.
Everything configurable, including URLs, selectors, regular expressions,
thresholds, timeouts, limits and templates, lives in the validated catalog
`packages/config-data/sources/uniparthenope.json`; there are no hardcoded URLs,
regexes, selector lists or notification templates in the source code.

## Context and target constraints

The institutional page is an Angular single-page application. The public HTML at
`https://www.uniparthenope.it/Portale-Ateneo/articolo/SELEZIONE_PER_TITOLI_COLLABORAZI3b8c2d0cce724c1893e6c311d286c188`
contains only the application shell, while the real content, metadata and
attachment links come from the JSON API discovered in the application bundle at
`https://www.uniparthenope.it:8443/ParthenopePortaleDidatticaRest/rest/render/articoli/`.
The page shell supports conditional requests with `ETag` and `Last-Modified` and
can return `304 Not Modified`, whereas the content API exposes neither validator
and always returns `200`. Attachment links under `/render/media/` and `.pdf`
links are embedded in the `articolo.contenuto` HTML, and their metadata is
discovered with bounded `HEAD` requests that read `Content-Type`,
`Content-Length`, `ETag`, `Last-Modified` and `Content-Disposition`.

Three design consequences follow from these constraints. The diff cannot rely
on the shell HTML alone, so four independent strategies cover HTML hash,
normalised DOM text, metadata and PDF attachments. Because the content API has
no conditional validators, attachments are re-probed only when the content HTML
hash changes, controlled by `probe.reprobeWhenContentUnchanged: false`, and
stored fingerprints are reused otherwise to avoid unnecessary requests. A `.pdf`
link whose `HEAD` probe fails is classified as `assumed-pdf` so the alert is not
lost, while an unverified `/render/media/` link that is not confirmed as PDF is
discarded to avoid noise.

## Component overview

```mermaid
flowchart LR
  subgraph GH["GitHub"]
    Cron["Actions: schedule daily 11:00 UTC<br/>+ workflow_dispatch"]
    StateBranch[("branch watchdog-state<br/>latest.json + history + report")]
    Issues["Issues API"]
    GHMail["GitHub notifications<br/>(Watch/assignee/mention settings)"]
  end

  subgraph Apps["apps/"]
    CLI["watcher-cli<br/>composition root + report"]
    WH["github-app-webhook<br/>HTTP server + audit ledger"]
  end

  subgraph Core["packages/core-engine"]
    UC["WatchPageUseCase"]
    BUS["InMemoryEventBus<br/>(Observer/Pub-Sub)"]
    ROUTER["NotificationRouter"]
    FACT["createDiffStrategies<br/>(Factory)"]
    STRAT["Diff strategies<br/>html / dom-text / metadata / pdf-links"]
  end

  subgraph Infra["packages/adapters-infra"]
    FETCH["ResilientHttpFetcher<br/>(timeout, retry, ETag, max bytes)"]
    EXT["UniparthenopeSnapshotExtractor<br/>(Template Method)"]
    REPO["FileSnapshotRepository"]
    GHAD["GithubNativeWatchAdapter"]
    NTFY["NtfyAdapter"]
    MOCK["MockNotificationsGithubMailAdapter<br/>(tests/local only)"]
    NFACT["createNotificationComposition<br/>(Factory)"]
  end

  subgraph Data["packages/config-data"]
    JSON["uniparthenope.json"]
    ZOD["strict Zod schema<br/>+ loader"]
  end

  subgraph Obs["packages/observability"]
    LOG["JsonLogger + redaction"]
    MET["InMemoryMetrics"]
  end

  subgraph Target["uniparthenope.it"]
    Page["Public page (HTML shell)"]
    API["Article REST API (JSON)"]
    Media["Attachments /render/media and .pdf"]
  end

  Cron --> CLI
  StateBranch <--> REPO
  CLI --> UC
  CLI --> NFACT
  CLI --> LOG
  CLI --> MET
  CLI --> FETCH
  UC --> FACT --> STRAT
  UC --> BUS --> ROUTER
  UC --> EXT
  UC --> REPO
  NFACT --> GHAD
  NFACT --> NTFY
  NFACT --> MOCK
  ROUTER --> GHAD
  ROUTER --> NTFY
  ROUTER --> MOCK
  EXT --> FETCH
  FETCH --> Page
  FETCH --> API
  FETCH --> Media
  GHAD --> Issues
  Issues --> GHMail
  NTFY --> NtfyServer["ntfy.sh push"]
  GH -->|"HMAC-signed webhooks"| WH
  WH --> Audit[(".watchdog-state/webhook/events.jsonl")]
  JSON --> ZOD
  ZOD --> CLI
  ZOD --> WH
```

## Layers and dependency direction

```mermaid
flowchart TD
  contracts["packages/contracts<br/>ports, events, domain types<br/>(no runtime dependencies)"]
  config["packages/config-data<br/>Zod schema + JSON catalog + env helpers"]
  core["packages/core-engine<br/>use case, Strategy, Observer, strategy Factory"]
  adapters["packages/adapters-infra<br/>HTTP, extractor, storage, GitHub, ntfy adapters"]
  obs["packages/observability<br/>JSON logger, metrics, redaction"]
  cli["apps/watcher-cli<br/>composition root"]
  webhook["apps/github-app-webhook<br/>webhook receiver"]

  config --> contracts
  core --> contracts
  core --> config
  adapters --> contracts
  adapters --> config
  adapters --> core
  obs --> contracts
  cli --> contracts
  cli --> config
  cli --> core
  cli --> adapters
  cli --> obs
  webhook --> contracts
  webhook --> config
  webhook --> obs
```

The dependency rules are strict. The domain engine in `packages/core-engine`
depends only on `packages/contracts` and on the validated types of
`packages/config-data`, never directly on HTTP, filesystem, GitHub or ntfy.
Every external dependency enters through a port declared in `packages/contracts`
such as `HttpFetcherPort`, `SnapshotExtractorPort`, `SnapshotRepositoryPort`,
`EventBusPort`, `NotificationPort`, `ClockPort`, `LoggerPort` and `MetricsPort`.
Concrete implementations live in `packages/adapters-infra` and are injected
explicitly by the composition roots in `apps/watcher-cli/src/run-cli.ts` and
`apps/github-app-webhook/src/main.ts`. There are no hidden singletons or global
state: each run constructs its own dependency graph, and the persisted state
directory is the only memory shared between runs.

## GoF patterns

The code applies several Gang of Four patterns deliberately. The **Strategy**
pattern appears in `packages/core-engine/src/diff/*.strategy.ts`, where the four
strategies `html-hash`, `dom-text`, `metadata` and `pdf-links` implement the
common `DiffStrategy` interface and can be enabled or configured from the data
catalog. The **Factory** pattern appears in `strategy.factory.ts` and
`notifications/factory.ts`: `createDiffStrategies` materialises the enabled diff
strategies, while `createNotificationComposition` builds the selected
`NotificationPort` adapters from validated data and environment-provided
secrets, rejecting the mock channel in production. The **Observer / Pub-Sub**
pattern appears in `events/event-bus.ts` and `notifications/notification-router.ts`:
`InMemoryEventBus` publishes `PageChangedEvent` instances and
`NotificationRouter` is the observer that fans each event out to every
configured `NotificationPort`, converting a throwing adapter into an isolated
failed receipt so the remaining channels still run.

The **Adapter** pattern is used throughout `packages/adapters-infra/src`. The
`ResilientHttpFetcher` adapts the Fetch API with timeouts, retries, conditional
requests and response size limits. The `UniparthenopeSnapshotExtractor` adapts
the HTML page and JSON content API into a `PageSnapshot`.
`FileSnapshotRepository` adapts snapshot storage on disk, while
`GithubNativeWatchAdapter`, `NtfyAdapter` and
`MockNotificationsGithubMailAdapter` adapt the notification port to GitHub
issues, ntfy HTTP publishing and local test simulation. The **Template Method**
pattern is used by `UniparthenopeSnapshotExtractor.extract()`: the public
extraction method fixes the pipeline of fetching both sources in parallel,
handling not-modified responses, parsing the article, normalising the DOM with
cheerio, probing attachments and assembling the snapshot, while concrete helper
methods implement the individual steps.

## Extraction pipeline

```mermaid
flowchart LR
  A["extract(input)"] --> B["fetchPage and fetchContent<br/>in parallel<br/>(conditional validators)"]
  B --> C{"Page 304 and<br/>API 304?"}
  C -- "yes, both" --> D["not-modified<br/>no state write"]
  C -- "no" --> E["parse article JSON<br/>fields from config-data"]
  E --> F["normalise DOM with cheerio<br/>selectors, removals, line breaks"]
  F --> G{"Content HTML<br/>changed?"}
  G -- "no and reprobe=false" --> H["reuse stored attachment<br/>fingerprints"]
  G -- "yes" --> I["link candidates from<br/>attachmentLinkSelector + regex"]
  I --> J["bounded HEAD probes<br/>concurrency and maxAttachments"]
  J --> K["classify verified /<br/>assumed-pdf / discarded"]
  H --> L["canonical hashes + snapshotId<br/>content-addressed (no capturedAt)"]
  K --> L
  L --> M["PageSnapshot schemaVersion 1"]
```

The extractor produces a `PageSnapshot` with schema version 1. The
`snapshotId` is computed from content, metadata, attachments and validators but
excludes `capturedAt`, so two runs over identical content produce the same
identifier. Attachment fingerprints combine the probed headers and response
metadata into a deterministic value, and attachment ordering is canonicalised
before hashing. The not-modified outcome avoids writing state, while the
content-addressed snapshot identifier makes downstream event identifiers stable
across retries.

## Scheduled watch, diff, notify and persist flow

```mermaid
sequenceDiagram
  autonumber
  participant Cron as GitHub Actions (daily 11:00 UTC)
  participant CLI as watcher-cli
  participant Repo as FileSnapshotRepository
  participant Ext as SnapshotExtractor
  participant Net as Parthenope site
  participant UC as WatchPageUseCase
  participant Bus as InMemoryEventBus
  participant Router as NotificationRouter
  participant GH as GitHub Issues API
  participant Ntfy as ntfy.sh

  Cron->>CLI: pnpm watchdog --state-dir ...
  CLI->>Repo: loadLatest(sourceId)
  Repo-->>CLI: previous snapshot or null
  CLI->>Ext: extract(previous, capturedAt)
  Ext->>Net: GET page (If-None-Match / If-Modified-Since)
  Ext->>Net: GET article API (conditional)
  alt both return 304
    Ext-->>UC: not-modified (no write)
  else snapshot available
    Ext-->>UC: current snapshot
    UC->>UC: strategies diff(previous, current)
    alt no change
      UC->>Repo: save(current) to refresh validators
    else changes detected
      UC->>UC: eventId = deterministic hash(previous, current)
      UC->>Bus: publish(PageChangedEvent)
      Bus->>Router: handle(event)
      Router->>GH: list issues + dedupe marker / create issue
      note over Router,GH: issue assigned to assignees, mentions extraMentions<br/>and automatically fetched stargazers
      Router->>Ntfy: POST JSON push to configured topic
      Router-->>UC: NotificationReport
      alt report.ok is true
        UC->>Repo: save(current) and advance latest
      else at least one channel failed
        UC-->>CLI: notification-failed (state not advanced)
        note over UC,Repo: next run re-detects same eventId<br/>and retries idempotently
      end
    end
  end
  CLI->>Repo: write sources/{id}/last-run.json
  Cron->>Cron: upload artifact + push branch watchdog-state
```

Idempotency is achieved without relying on wall-clock time. The event identifier
comes from the previous and current content-addressed snapshots, so a failed
notification leaves `latest.json` unchanged and the next run produces the same
event identifier. The GitHub issue contains the marker
`<!-- parthenope-watchdog:event:{eventId} -->` and the adapter searches issues
with the dedupe label before creating a new one, returning a duplicate receipt
when the marker already exists. The issue is assigned to the configured
`assignees` and mentions them together with `extraMentions`. The automatically
fetched stargazer list is split into chunks of at most
`stargazers.mentionsPerIssue` logins; a single chunk uses the base marker, while
multiple chunks produce one issue per chunk up to `stargazers.maxIssues`, each
with a unique marker rendered from `partMarkerTemplate`
(`<!-- parthenope-watchdog:event:{eventId}:part:{chunkNumber} -->`) and a title
suffix from `partTitleSuffixTemplate`. On retry, parts whose marker already
exists are skipped and only missing parts are created, so the event stays
idempotent at part level. The ntfy adapter publishes the message to the topic
stored in `WATCHDOG_NTFY_TOPIC` and never logs the topic. Observer failures are
isolated so one broken channel does not prevent the other channels from
receiving the event.

## Webhook audit flow

```mermaid
sequenceDiagram
  autonumber
  participant GH as GitHub
  participant HTTP as Webhook HTTP server
  participant Ledger as AuditLedger (JSONL)
  participant Proc as WebhookEventProcessor

  GH->>HTTP: POST /webhooks/github<br/>X-GitHub-Event, X-GitHub-Delivery, X-Hub-Signature-256
  HTTP->>HTTP: read raw body (maxBodyBytes)
  HTTP->>HTTP: HMAC SHA-256 timing-safe over raw body
  alt missing or invalid signature
    HTTP-->>GH: 401 invalid_signature
  else valid signature
    HTTP->>HTTP: parse JSON + event/delivery headers
    HTTP->>Proc: process(event, deliveryId, rawBody, payload)
    Proc->>Ledger: has(deliveryId)?
    alt delivery already seen
      Proc-->>HTTP: 202 duplicate
    else unsupported event
      Proc-->>HTTP: 202 ignored-unhandled
    else ping
      Proc->>Ledger: record(outcome=pong)
      Proc-->>HTTP: 200 pong
    else star / watch / repository_dispatch
      Proc->>Ledger: record(outcome=recorded|ignored, policy=audit-only)
      Proc-->>HTTP: 202 accepted
    end
  end
```

The webhook policy in the schema is constrained to `audit-only`. A star does not
make the user an issue subscriber and does not expose an email address; for this
reason `star.created` increments `watchdog_star_not_email_deliverable_total` and
is only recorded in the audit ledger. A `watch.started` event is also recorded
for audit, while actual issue notifications are delivered by GitHub according to
each user's own settings. A `repository_dispatch` is accepted only when its
`event_type` is listed in `dispatchPolicy.allowedEventTypes`. The audit ledger is
append-only and tolerates malformed lines while deduplicating by delivery
identifier across restarts.

## Data catalog and validation

`packages/config-data/src/schema.ts` defines a strict Zod schema for the entire
catalog, using `z.strictObject` at every level. Unknown keys, invalid
regular expressions, invalid URLs, duplicate strategy identifiers, enabling the
mock channel in production (`allowInProduction: true`) and disabling every
notification channel are rejected at startup with a `ConfigValidationError` and
the offending issue paths. The schema is the authoritative contract for both
applications and for the test suite.

The observability section configures the service name, log level, redaction
replacement, sensitive key list, maximum depth and maximum string length. The
storage section defines templates for `latest.json`, history files, the run
report and the webhook audit ledger, together with the snapshot retention count.
The source section defines the monitored page URL and accept header, the content
API URL and accept header, the article JSON path and field names, cheerio
selectors and DOM normalisation rules, the attachment link selector and URL and
PDF regex patterns, probe timeout, concurrency, maximum attachments and the
`reprobeWhenContentUnchanged` flag, the enabled diff strategies and their limits,
and the notification router with its channels. The notification channels section
configures the GitHub labels, dedupe label, assignees, extra mentions, stargazer
pagination and mention limits and templates, the ntfy endpoint, topic environment
variable, priority, tags, click URL and templates, and the local mock flags. The
GitHub section defines the API base URL, API version, default repository and
repository environment variable override, request timeout, response size limit
and retry policy including rate limit handling. The webhook section defines the
bind host, port, webhook path, health path, maximum body size, secret environment
variable, signature and delivery headers, handled event list, audit-only star
and watch policies and the allowed repository dispatch event types.

## Infrastructure and deployment

```mermaid
flowchart TB
  subgraph GH["GitHub free public repository"]
    Schedule["Actions schedule 0 11 * * * (UTC)<br/>+ workflow_dispatch"]
    Job["watchdog job<br/>pnpm check<br/>pnpm watchdog"]
    State[("watchdog-state orphan branch<br/>sources/*/latest.json<br/>history + last-run.json")]
    Art["State artifact<br/>30 days, include hidden files"]
    Issues["GitHub Issues API<br/>assignees + mentions"]
    Watchers["GitHub notification delivery<br/>per-user Watch settings"]
  end

  subgraph Runner["Job environment"]
    Node["Node.js 24 + pnpm 12<br/>NODE_ENV=production"]
    CA["NODE_EXTRA_CA_CERTS<br/>infra/certs/harica-geant-tls-ecc-1.pem"]
    Env["Secrets: WATCHDOG_NTFY_TOPIC<br/>GITHUB_TOKEN (automatic)"]
  end

  subgraph Ext["External endpoints"]
    Site["uniparthenope.it<br/>HTML shell :443<br/>REST API :8443<br/>attachments HEAD"]
    Ntfy["ntfy.sh JSON publish<br/>public free topic"]
    Webhook["Optional webhook receiver<br/>/webhooks/github<br/>HMAC + JSONL audit ledger"]
  end

  Schedule --> Job
  Job --> Node
  Node --> CA
  Node --> Env
  Job -->|"restore / persist worktree"| State
  Job --> Art
  Node -->|"conditional GET + HEAD"| Site
  Node --> Issues
  Issues --> Watchers
  Node --> Ntfy
  GH -.->|"signed webhooks"| Webhook
```

The workflow keeps the default branch free of bot commits by restoring and
persisting state on an orphan branch in a temporary worktree, while the artifact
stores the same state for debugging. The job runs with `contents: write` and
`issues: write` only, relies on the public intermediate certificate without
disabling TLS verification, and serialises runs with a concurrency group so two
workers cannot race on the same snapshot or send duplicate notifications.

## State persistence and operational limits

The state directory has a predictable layout. Each source stores
`sources/<sourceId>/latest.json` as the last valid snapshot,
`sources/<sourceId>/last-run.json` as the summary and metrics report of the last
run, and history files under `sources/<sourceId>/history/` capped by the
configured retention count. The webhook application appends audit events to
`webhook/events.jsonl`. Snapshot writes are atomic, using a temporary file
followed by a rename, so a crash cannot leave a partially written
`latest.json`. In GitHub Actions the state directory lives in a dedicated
`watchdog-state` branch checked out into a temporary worktree, while the same
directory is uploaded as an artifact with hidden files included so recent state
is available for debugging even when the job fails.

Several real-world limits are handled explicitly. The Parthenope server omits
the intermediate certificate `GEANT TLS ECC 1`; the public intermediate is
versioned in `infra/certs` and trusted through `NODE_EXTRA_CA_CERTS` without
disabling TLS verification. The content API lacks `ETag` and `Last-Modified`,
so attachments are re-probed only when the content HTML changes, and the HTML
shell still benefits from conditional requests. GitHub Actions cron has a
minimum interval of five minutes and may be delayed, so the workflow runs once
a day at 11:00 UTC with a concurrency group that serialises runs; the state branch keeps
the default branch free of bot commits and avoids branch protection bypasses,
and the artifact retention is 30 days. The GitHub token uses minimal permissions
for contents and issues, and issues created with the workflow token do not
trigger recursive workflows. GitHub rate limits, including secondary limits,
are handled with `Retry-After` and `X-RateLimit-Reset` waits bounded by
`maxRetryAfterMs`, failing explicitly rather than blocking indefinitely. Finally,
GitHub does not expose private stargazer email addresses: stargazers are read
from the public API and mentioned in the issue as a group, and the watchdog
itself sends no email. Notification delivery therefore depends on GitHub's
mention notification settings for each mentioned user, while the ntfy channel
provides an independent free push notification path.
