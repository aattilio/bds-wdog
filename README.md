# Parthenope Watchdog

Parthenope Watchdog is a data-driven TypeScript monorepo that watches the
University of Naples Parthenope institutional page “Selezione per titoli
collaborazioni part-time”. It detects changes in the page HTML, rendered text,
metadata and PDF attachments, and notifies subscribers through a GitHub issue
and free ntfy push notifications while respecting the real limits of GitHub and
avoiding aggressive scraping. The architecture and Mermaid diagrams live in
[`docs/architecture.md`](docs/architecture.md), and every configurable value
lives in [`packages/config-data/sources/uniparthenope.json`](packages/config-data/sources/uniparthenope.json).

The monitored page is
`https://www.uniparthenope.it/Portale-Ateneo/articolo/SELEZIONE_PER_TITOLI_COLLABORAZI3b8c2d0cce724c1893e6c311d286c188`.
Because the page is an Angular single-page application, the public HTML only
contains the application shell. The real article content, metadata and
attachment links are loaded from the JSON API under
`https://www.uniparthenope.it:8443/ParthenopePortaleDidatticaRest/rest/render/articoli/`.
The extractor combines both sources and probes each attachment with a bounded
`HEAD` request.

## Cost

The whole watchdog costs zero euros and requires no credit card. GitHub Actions
minutes are unlimited for public repositories, GitHub Issues and Watch
notifications are included in the free GitHub plan, and the university page is
public. The optional ntfy push channel uses the free public ntfy.sh service and
needs no account; a random topic name is stored as a repository secret. The
optional email channel was removed on request, so no third-party email provider
is needed. The mock channel exists only for local tests and local runs and is
rejected when `NODE_ENV=production`.

## Quick start

Node.js 22 or newer and pnpm 12 are required, and the repository pins
`pnpm@12.31.0` through `packageManager`. The usual local commands are shown
below. The complete check runs the strict TypeScript typecheck, ESLint and the
Vitest suite, which currently contains 118 passing tests across 13 test files.

```bash
pnpm install
pnpm check
pnpm watchdog --dry-run
pnpm watchdog --test-notification
pnpm watchdog --state-dir .watchdog-state
```

The `--dry-run` flag fetches and extracts the page and computes the diff without
writing state or sending notifications. The `--test-notification` flag sends a
synthetic event through the configured notification channels without fetching
the page or touching the state directory, which is useful for verifying real
delivery. For a completely local mock run with no external network retries use
`NODE_ENV=development WATCHDOG_CHANNELS=mock pnpm watchdog --state-dir /tmp/watchdog-state`.
The webhook receiver can be started locally with
`GITHUB_WEBHOOK_SECRET=... pnpm webhook --port 3000 --state-dir /tmp/watchdog-webhook`.

The Parthenope server presents only its leaf certificate and omits the public
intermediate certificate `GEANT TLS ECC 1`, and Node.js does not perform AIA
chasing. The intermediate certificate is therefore stored in
`infra/certs/harica-geant-tls-ecc-1.pem` and the workflow trusts it through
`NODE_EXTRA_CA_CERTS`. Local live runs should use
`NODE_EXTRA_CA_CERTS=infra/certs/harica-geant-tls-ecc-1.pem pnpm watchdog --dry-run`.
TLS verification is never disabled in the application; setting
`NODE_TLS_REJECT_UNAUTHORIZED=0` is not a supported production setting.

## How it works

Each scheduled run loads the latest snapshot from `.watchdog-state`, extracts a
fresh snapshot from the target site and compares the two. Because the content
API does not expose `ETag` or `Last-Modified` validators while the HTML shell
does, the fetcher sends conditional request headers where supported and the
extractor only re-probes attachments when the article content HTML changes. The
provider snapshot identifier is content-addressed and excludes the capture
timestamp, so identical content always produces the same snapshot identifier.
Attachments are classified as verified PDFs, assumed PDFs when a `.pdf` link
fails its probe, or unverified media links that are discarded to avoid noise.

Four independent diff strategies run on the snapshots: HTML hash, normalised
DOM text with bounded line delta previews, article metadata, and PDF attachment
links. The resulting `PageChangedEvent` carries a deterministic event identifier
derived from the source and the previous and current snapshots. An in-memory
event bus publishes that event to the notification router, which fans out to
each configured notification channel in isolation. If any required channel
fails, the snapshot does not advance, so the next run detects the same change
with the same event identifier and retries idempotently at channel level. The
first run only records a baseline snapshot and sends no notification, and a run
with no detected change only refreshes the stored validators.

## Notifications

The default enabled channels are `github-native-watch` and `ntfy`. The
`WATCHDOG_CHANNELS` environment variable can override the selection with a
comma-separated list such as `github-native-watch,ntfy` or `mock`; unknown names
and the mock channel in production are rejected at startup.

The GitHub channel creates an issue in the configured repository. Before
creating it, the adapter lists issues carrying the dedupe label and searches
their bodies for the deterministic HTML marker
`<!-- parthenope-watchdog:event:{eventId} -->`; if the marker already exists it
returns a duplicate receipt instead of creating another issue. The issue is
assigned to the users listed in `assignees` (empty by default, so nobody is
hardcoded) and mentions them in the body when configured, so GitHub delivers a
participation notification even when the user's watch setting is limited.

The adapter also reads the public stargazer list from
`GET /repos/{owner}/{repo}/stargazers`, paginated up to `maxPages` with
`perPage` entries, removes duplicates and already-mentioned assignees, and
splits the remaining logins into chunks of at most `mentionsPerIssue` (50 by
default). When one chunk is enough, the issue is created with the base event
marker. When the stargazer list exceeds one chunk, the event is split across
multiple issues up to `maxIssues` (10 by default, so up to 500 stargazers): each
issue contains its own chunk of mentions, a unique part marker
`<!-- parthenope-watchdog:event:{eventId}:part:{chunkNumber} -->` produced by
`partMarkerTemplate`, and a title suffix from `partTitleSuffixTemplate`. On a
retry, issues whose part marker already exists are skipped and only the missing
parts are created, so a partial failure does not duplicate already delivered
issues. This means people who star the repository do not need to be added
individually and the 50-mention single-issue cap no longer limits the total
reach. For organisation repositories, the `extraMentions` configuration accepts
group handles such as `@organisation/team`; on a personal repository GitHub
teams do not exist, so the automatic stargazer chunking is the available group
mechanism. GitHub never exposes private stargazer email addresses, so stargazer
notifications are GitHub mentions subject to each user's GitHub notification
settings, not emails sent by the watchdog. The stargazer list is read at issue
creation time, so someone who stars after an issue was created is not added
retroactively to that old issue.

The ntfy channel publishes a JSON message to `https://ntfy.sh` with the
configured title, text, priority, tags and click URL pointing to the monitored
page. The topic is supplied through the `WATCHDOG_NTFY_TOPIC` secret and is
never logged. When the topic is missing the channel returns a skipped receipt
without network I/O and does not fail the run; an invalid topic returns a failed
receipt. With a topic configured, anyone subscribed to the same topic in the
ntfy app or web client receives an instant free push notification when a change
is detected.

The mock channel performs no network I/O and records simulated deliveries for
local development and tests. It is rejected both by the adapter and by the
factory when `NODE_ENV=production`. The `NotificationPort` contract is covered
by contract tests that verify every adapter resolves rather than rejects, and
that every receipt has a consistent channel, provider, event identifier,
target URL, status and detail message.

## Configuration

The catalog in `packages/config-data/sources/uniparthenope.json` is the single
source of configuration and is validated at startup with a strict Zod schema.
URLs, HTTP headers, retry and timeout policies, extraction selectors, attachment
URL patterns, PDF regexes, probe concurrency and limits, diff strategy settings,
notification templates, GitHub repository and labels, assignees, extra
mentions, stargazer limits, ntfy settings, webhook policy and snapshot retention
all live in that file. Unknown keys, invalid URLs, invalid regular expressions,
duplicate strategy identifiers, enabling the mock channel in production and
disabling every notification channel are rejected with a
`ConfigValidationError` containing the failing paths. The schema and loader
live in `packages/config-data/src/schema.ts` and `loader.ts`, while the runtime
environment helpers parse comma-separated lists in `env.ts`.

## Webhook application

`apps/github-app-webhook` is an optional HTTP receiver for GitHub webhooks. The
`GET /healthz` route returns a health payload, while
`POST /webhooks/github` verifies the `X-Hub-Signature-256` HMAC-SHA-256
signature with a timing-safe comparison over the raw request body, enforces the
`maxBodyBytes` limit and reads the `X-GitHub-Event` and `X-GitHub-Delivery`
headers. Processed delivery identifiers are appended to a JSONL audit ledger
under `.watchdog-state/webhook/events.jsonl`, so duplicate deliveries are
recognised even after a restart. The supported events are `ping`, which replies
with a pong response, and `star`, `watch` and `repository_dispatch`, which are
recorded under an `audit-only` policy; a dispatch is accepted only when its
event type is allowed by configuration. A star is recorded for audit only,
increments the `watchdog_star_not_email_deliverable_total` metric and never
creates a subscription or claims an email delivery, because GitHub does not
expose stargazer email addresses. Unhandled events are acknowledged as ignored.
In production the server should run behind HTTPS and a reverse proxy with
`GITHUB_WEBHOOK_SECRET` stored as a secret; by default it listens on
`127.0.0.1:3000` as defined in the catalog.

## Environment variables

The runtime reads `GITHUB_TOKEN` for creating and searching GitHub issues and
`GITHUB_REPOSITORY` as an optional `owner/repository` override; GitHub Actions
provides both automatically when the repository is known from the workflow
context. `WATCHDOG_NTFY_TOPIC` carries the optional random ntfy topic,
`WATCHDOG_CHANNELS` overrides the enabled channel list, and `WATCHDOG_STATE_DIR`
sets the default state directory for the CLI. `GITHUB_WEBHOOK_SECRET` is used by
the webhook server, `NODE_EXTRA_CA_CERTS` points Node at the bundled public
intermediate certificate for live runs, and `NODE_ENV=production` prevents the
mock channel from being used. The `.env.example` file documents these variables
without containing any real secret. Real `.env` files, `.watchdog-state`
directories, build output and coverage output are excluded by `.gitignore`, and
the JSON logger applies recursive redaction to sensitive keys, depth and string
length so authorization headers and tokens are never written to logs.

## GitHub Actions workflow and deployment

The active workflow is [`.github/workflows/watchdog.yml`](.github/workflows/watchdog.yml).
It runs once a day at 11:00 UTC (12:00 in Italy during CET winter time, 13:00 during CEST summer time) and can also be dispatched manually with two boolean
inputs: `dry_run` performs fetch, extraction and diff without writing state or
sending notifications, and `test_notification` sends a synthetic event through
the configured channels without fetching the page or touching state. Each run
checks out the repository with full history, installs pnpm and Node.js 24,
installs dependencies with a frozen lockfile, runs `pnpm check`, restores the
state branch into a temporary worktree, runs the CLI with the bundled CA
certificate, uploads the state directory as a 30-day artifact including hidden
files, and commits the state back to the dedicated `watchdog-state` branch
unless the run is a dry run or a test notification. The workflow uses
`concurrency` to serialise runs and declares only `contents: write` and
`issues: write` permissions.

The runtime infrastructure is shown below.

```mermaid
flowchart LR
  subgraph GitHub["GitHub (free public repository)"]
    Cron["Actions schedule<br/>daily 11:00 UTC<br/>workflow_dispatch"]
    Runner["Ubuntu runner<br/>pnpm check + CLI<br/>NODE_EXTRA_CA_CERTS"]
    State[("watchdog-state branch<br/>.watchdog-state/latest.json<br/>history + last-run.json")]
    Artifact[("Actions artifact<br/>30 days, hidden files")]
    Issues["GitHub Issues API<br/>issue + mentions"]
    Notify["GitHub notifications<br/>Watch / mention settings"]
  end

  subgraph External["External free/public services"]
    Site["uniparthenope.it<br/>HTML shell + JSON API<br/>+ PDF/media HEAD probes"]
    Ntfy["ntfy.sh<br/>JSON push topic"]
    Webhook["Optional webhook app<br/>HMAC + audit ledger"]
  end

  Cert["infra/certs<br/>GEANT TLS ECC 1<br/>public intermediate"] --> Runner
  Cron --> Runner
  Runner -->|"HTTPS with CA trust"| Site
  Runner --> Issues
  Issues --> Notify
  Runner --> Ntfy
  Runner <-->|"restore / persist via worktree"| State
  Runner --> Artifact
  GitHub -->|"signed webhooks"| Webhook
```

Deployment is straightforward. Push the repository to GitHub, keep the
repository public so Actions minutes remain free, and confirm that the catalog
repository owner and name match the actual repository or rely on the automatic
`GITHUB_REPOSITORY` variable. Optionally configure the ntfy topic with
`gh secret set WATCHDOG_NTFY_TOPIC -R aattilio/bds-wdog`, and optionally
configure `GITHUB_WEBHOOK_SECRET` for the webhook application. Run a manual
dispatch with `dry_run=true` to validate extraction, then a manual dispatch with
`test_notification=true` to verify that the GitHub issue is created with
assignment and mentions and that the ntfy push is accepted, and finally a normal
dispatch to record the baseline snapshot and create the `watchdog-state` branch.
For the webhook application deploy `pnpm webhook` behind HTTPS, configure the
GitHub webhook URL as `https://<host>/webhooks/github` with JSON content type
and the same secret, and verify the health endpoint and a ping event. Monitor the
`last-run.json` report and the `watchdog-state` branch or artifacts; for a
long-lived repository the state branch can be compacted periodically.

## Operational constraints and verification

GitHub does not expose private stargazer email addresses, so stargazers are
notified through issue mentions rather than email, and only users listed in
`assignees` are assigned to the issue; assigning requires repository access
while mentioning notifies according to each user's GitHub settings. When more
than `mentionsPerIssue` stargazers exist, the event is split across multiple
issues with per-part markers so retries create only missing parts; the total is
bounded by `mentionsPerIssue * maxIssues` (500 by default). GitHub
rate limits, including primary and secondary limits, are handled by the GitHub
client with `Retry-After` and `X-RateLimit-Reset` waits bounded by
`maxRetryAfterMs`; requests beyond that bound fail explicitly instead of hanging.
GitHub Actions schedules have a minimum interval of five minutes, may be delayed
under load and can be disabled after sixty days of repository inactivity, which
can be reactivated with a manual dispatch. Issues created with the workflow
`GITHUB_TOKEN` do not trigger recursive workflows. The Parthenope content API
does not provide conditional validators, so attachments are re-probed only when
the content HTML changes, with a descriptive `User-Agent`, timeouts, retries
with jitter, bounded response sizes and a probe concurrency of three.

Verification is executed locally and on GitHub. `pnpm check` runs the strict
TypeScript typecheck, ESLint and the Vitest suite, which currently passes 118
tests across 13 test files, including contract tests for `NotificationPort`,
multi-issue stargazer chunking tests and partial-retry tests. A live dry run
extracted 20 attachments from the university page, a real test notification
delivered a GitHub issue and an ntfy push through the active workflow, the
workflow completed green on the runner, and the infrastructure shell scripts
pass `bash -n`. The live TLS trust required for the runner is provided by the
public intermediate certificate in `infra/certs`, and TLS verification remains
enabled everywhere.
