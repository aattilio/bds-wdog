# Parthenope Watchdog

Watchdog data-driven per la pagina istituzionale dell'Università degli Studi di
Napoli Parthenope **“Selezione per titoli collaborazioni part-time”**. Rileva
modifiche di contenuto, HTML, metadati e allegati PDF e le notifica tramite
canali GitHub nativi (issue) ed email opt-in esplicite, rispettando i limiti
reali di GitHub e senza scraping aggressivo.

- Target: `https://www.uniparthenope.it/Portale-Ateneo/articolo/SELEZIONE_PER_TITOLI_COLLABORAZI3b8c2d0cce724c1893e6c311d286c188`
- Architettura e diagrammi Mermaid: [`docs/architecture.md`](docs/architecture.md)
- Catalogo dati unico: [`packages/config-data/sources/uniparthenope.json`](packages/config-data/sources/uniparthenope.json)

## Costi: 0 €

Il watchdog funziona interamente con servizi gratuiti e non richiede alcuna
carta di credito:

- **GitHub Actions**: minuti illimitati e gratuiti sui repository pubblici.
- **GitHub Issues**: creazione/ricerca issue e notifiche Watch incluse nel piano
  gratuito di GitHub.
- **Pagina Parthenope**: contenuto pubblico, nessun servizio a pagamento.
- **Notifiche push ntfy (opzionale)**: `ntfy.sh` è gratuito, senza account e
  senza carta di credito; basta un topic casuale in `WATCHDOG_NTFY_TOPIC` e
  l'app ntfy (Android/iOS/desktop) sottoscritta allo stesso topic. Senza topic il
  canale risulta `skipped` e non genera errori. Il topic va trattato come un
  segreto (chi lo conosce può leggere gli avvisi pubblici e pubblicarci).
- **Email opt-in (opzionale)**: se non si configurano `WATCHDOG_EMAIL_API_KEY` e
  `WATCHDOG_OPTIN_EMAILS`, il canale `optin-email` risulta `skipped` e non genera
  errori. Volendo attivarlo, si può usare il piano gratuito di un provider
  Resend-compatible (es. Resend: piano free con quota mensile/giornaliera e
  dominio mittente verificabile; verificare i limiti correnti del provider).
- **Webhook (opzionale)**: il server Node gira dove si vuole (anche su una
  macchina già disponibile); non è richiesto per il polling schedulato.

Quindi con la configurazione attuale (issue GitHub, senza email) il costo è
esattamente **zero**.

## Avvio rapido

Requisiti: Node.js >= 22, pnpm 12 (`packageManager: pnpm@12.31.0`).

```bash
pnpm install
pnpm check                      # typecheck + lint + test (122 test)
pnpm watchdog --dry-run         # fetch + estrazione + diff, nessuna scrittura/notifica
pnpm watchdog --test-notification  # invia un evento sintetico sui canali configurati
pnpm watchdog --state-dir .watchdog-state
```

Prova locale con il canale mock (nessuna rete verso GitHub/email):

```bash
NODE_ENV=development WATCHDOG_CHANNELS=mock pnpm watchdog --state-dir /tmp/watchdog-state
```

Webhook receiver GitHub (server HTTP locale):

```bash
GITHUB_WEBHOOK_SECRET=... pnpm webhook --port 3000 --state-dir /tmp/watchdog-webhook
```

> Nota TLS: il server Parthenope invia solo il certificato foglia e omette
> l'intermediate `GEANT TLS ECC 1`; Node.js non esegue AIA chasing, quindi in
> locale serve `NODE_EXTRA_CA_CERTS=infra/certs/harica-geant-tls-ecc-1.pem`
> (il workflow lo imposta già). Il certificato intermedio pubblico è in
> `infra/certs/` con fingerprint e provenienza documentati; la verifica TLS
> resta sempre attiva e non va mai disabilitata con
> `NODE_TLS_REJECT_UNAUTHORIZED=0`.

## Albero del monorepo

```text
parthenope-watchdog/
├── package.json                     # script root: check, watchdog, webhook
├── pnpm-workspace.yaml              # packages/* e apps/*
├── tsconfig.base.json               # strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes
├── vitest.config.ts
├── eslint.config.js                 # typescript-eslint recommended + stylistic type-checked
├── .env.example
├── .github/workflows/watchdog.yml   # schedule */20 min + workflow_dispatch
├── docs/architecture.md             # diagrammi Mermaid e scelte architetturali
├── infra/github-actions/
│   ├── restore-state.sh             # ripristina/crea worktree branch watchdog-state
│   ├── persist-state.sh             # commit + push stato su watchdog-state
│   └── README.md
├── apps/
│   ├── watcher-cli/
│   │   ├── src/{main,run-cli,args}.ts
│   │   └── test/args.test.ts
│   └── github-app-webhook/
│       ├── src/{main,server,processor,signature,audit-ledger}.ts
│       └── test/webhook.test.ts
└── packages/
    ├── contracts/                   # porte, eventi, tipi dominio (zero dipendenze runtime)
    ├── config-data/
    │   ├── sources/uniparthenope.json
    │   ├── src/{schema,loader,env,index}.ts
    │   └── test/config.test.ts
    ├── core-engine/
    │   ├── src/diff/*               # 4 Strategy + Factory
    │   ├── src/events/event-bus.ts  # Observer / Pub-Sub
    │   ├── src/notifications/notification-router.ts
    │   ├── src/usecase/watch-page.usecase.ts
    │   └── test/*
    ├── adapters-infra/
    │   ├── src/http/*               # fetcher resiliente (timeout, retry, ETag, max bytes)
    │   ├── src/extraction/*         # extractor Template Method (cheerio + HEAD probe)
    │   ├── src/storage/*            # snapshot atomici + history + report
    │   ├── src/notifications/*      # GitHub, email opt-in, mock, factory, formatter
    │   ├── src/system/clock.ts
    │   └── test/*                   # unit + contract NotificationPort
    └── observability/               # logger JSON con redaction + metriche
```

## Come funziona

1. **Estrazione**: `UniparthenopeSnapshotExtractor` (Template Method) scarica in
   parallelo la pagina shell e l'API JSON dell'articolo, normalizza il testo DOM
   con cheerio e produce uno `PageSnapshot` content-addressed (`snapshotId` non
   dipende da `capturedAt`). I link `/render/media/` e i `.pdf` vengono sondati
   con `HEAD` (concorrenza 3, max 50, timeout e limiti da config) e classificati
   `verified`, `assumed-pdf` o scartati.
2. **Diff**: `createDiffStrategies` (Factory) istanzia le strategie abilitate:
   `html-hash`, `dom-text` (delta a prefisso/suffisso con preview limitata),
   `metadata`, `pdf-links` (aggiunti/rimossi/modificati per URL e fingerprint).
3. **Evento**: `WatchPageUseCase` pubblica un `PageChangedEvent` su
   `InMemoryEventBus`; `eventId` è deterministico da sorgente + snapshot
   precedente + snapshot corrente.
4. **Notifica**: `NotificationRouter` (Observer registrato sul bus) fan-outa in
   modo isolato su ogni `NotificationPort`. Se almeno un canale fallisce, lo
   snapshot **non avanza**: al run successivo lo stesso cambiamento viene
   ri-rilevato con lo stesso `eventId` e deduplicato lato canale.
5. **Persistenza**: snapshot atomico in `latest.json`, history limitata (20),
   report `last-run.json` con summary e metriche.

### Primo run e stato

Al primo run viene registrata la baseline senza notifiche. In dry-run non viene
scritto nulla. Gli exit code della CLI sono: `0` successo/baseline/unchanged,
`1` errore di configurazione/rete/estrazione/persistenza, `2` cambiamento
rilevato ma almeno un canale di notifica fallito.

## Catalogo data-driven

Tutto ciò che è configurabile vive in
`packages/config-data/sources/uniparthenope.json` ed è validato all'avvio con
Zod strict (`packages/config-data/src/schema.ts`): URL, Accept, selettori
cheerio, regex allegati/PDF, timeout, retry, limiti di probe, strategie di diff,
template issue/email, policy webhook, retention. Configurazioni invalide
(regex errata, URL invalido, strategy id duplicato, mock in produzione, nessun
canale attivo, chiavi sconosciute) falliscono con `ConfigValidationError`.

## Canali di notifica

| Canale | Tipo | Comportamento | Note |
| --- | --- | --- | --- |
| `github-native-watch` | reale | Crea una issue nella repo configurata, la assegna agli utenti in `assignees` (default `aattilio`) e li menziona nel corpo; prima cerca per label un’issue con marker `<!-- parthenope-watchdog:event:{eventId} -->` e restituisce `duplicate` se esiste. | Assegnazione e menzione generano una notifica GitHub anche con Watch impostato su “solo partecipazioni”; GitHub invia poi email/push secondo le impostazioni account. |
| `optin-email` | reale | `POST` verso endpoint Resend-compatible con header `Idempotency-Key: parthenope-watchdog:{eventId}`; destinatari solo da lista esplicita (`recipients` in JSON o `WATCHDOG_OPTIN_EMAILS`). | Senza destinatari → `skipped`; con destinatari ma senza API key → `failed`. |
| `ntfy` | reale | `POST` JSON verso `https://ntfy.sh` con titolo, testo, priorità, tag e link alla pagina; topic letto da `WATCHDOG_NTFY_TOPIC` (non loggato). | Senza topic → `skipped`; topic non valido → `failed`. Push istantanea gratuita su app ntfy. |
| `mock` | solo test/local | Nessuna I/O di rete, registra ricevute simulate. | Rifiutato se `NODE_ENV=production` (sia dall'adapter sia dalla factory). |

Selezione canali: di default valgono i flag `enabled` del catalogo
(`github-native-watch`, `optin-email` e `ntfy` attivi, `mock` disattivo). La
variabile `WATCHDOG_CHANNELS` (es. `github-native-watch,ntfy` o `mock`)
sovrascrive la selezione; nomi sconosciuti o mock in produzione sono rifiutati
all'avvio. I canali opzionali senza segrete configurate (`optin-email` senza
destinatari, `ntfy` senza topic) risultano `skipped` e non fanno fallire il run.

### Limiti reali di GitHub (e del target)

- **Star ≠ email/notifica**: GitHub non espone l'email privata di chi mette star
  e una star non attiva le notifiche issue. Nel webhook `star.created` viene
  registrato solo nell'audit ledger (`audit-only`) e incrementa
  `watchdog_star_not_email_deliverable_total`; nessuna promessa di consegna.
- **Watch**: `watch.started` è registrato ma le notifiche restano quelle native
  di GitHub, secondo le impostazioni dell'utente.
- **Rate limit API GitHub**: il client gestisce rate limit primari/secondari
  (`Retry-After`, `X-RateLimit-Reset`) con attesa massima `maxRetryAfterMs`
  (60s); oltre soglia fallisce esplicitamente invece di restare appeso.
- **Actions**: cron minimo 5 minuti; lo schedule può ritardare e i workflow
  schedulati possono essere disattivati dopo 60 giorni di inattività della repo
  (si può riattivare con `workflow_dispatch`). Il workflow gira ogni 20 minuti
  con `concurrency` per evitare run sovrapposti.
- **`GITHUB_TOKEN`**: permessi minimi `contents: write` (branch stato) e
  `issues: write`. Le issue create con `GITHUB_TOKEN` non innescano altri
  workflow (comportamento GitHub anti-ricorsione).
- **Email**: il provider richiede dominio mittente verificato; `from` di default
  è `watchdog@example.invalid` ed è un placeholder da sostituire. I destinatari
  sono solo opt-in espliciti, mai derivati da star o profili GitHub. Le quote del
  provider (es. free tier Resend) e la deliverability dipendono dall'account.
- **Target**: l'API contenuto su `:8443` non fornisce `ETag`/`Last-Modified`,
  quindi risponde sempre `200`; per non stressare il sito gli allegati vengono
  ri-sondati solo se l'HTML del contenuto cambia (`reprobeWhenContentUnchanged:
  false`), con `User-Agent` identificativo, timeout, retry con jitter, limite
  dimensione risposta e concorrenza `HEAD` = 3.
- **Crescita branch stato**: `latest.json` e `last-run.json` possono cambiare a
  ogni run (timestamp/metriche) e quindi generare commit ogni 20 minuti; la
  history è limitata a 20 snapshot. Per repo di lunga durata si può compattare
  periodicamente il branch `watchdog-state` (es. orphan/squash) o disabilitare
  il commit del solo `last-run.json` (resta comunque l'artifact).

## Webhook GitHub App

`apps/github-app-webhook` espone:

- `GET /healthz` → health JSON;
- `POST /webhooks/github` → verifica firma HMAC-SHA-256 (`X-Hub-Signature-256`,
  confronto timing-safe sul body grezzo), limite `maxBodyBytes`, header
  `X-GitHub-Event` e `X-GitHub-Delivery`;
- audit ledger append-only in `.watchdog-state/webhook/events.jsonl`, con
  deduplica per `deliveryId` anche dopo restart (righe malformate tollerate);
- eventi gestiti: `ping` (200 `pong`), `star`, `watch`,
  `repository_dispatch` (solo `event_type` in `allowedEventTypes`), tutti in
  policy `audit-only`; eventi non gestiti → 202 `ignored-unhandled`.

In produzione va esposto dietro HTTPS/reverse proxy con `GITHUB_WEBHOOK_SECRET`
come secret; in locale ascolta su `127.0.0.1:3000` (config-data). Per il
webhook non è previsto invio email: è un ricevitore di audit.

## Variabili d'ambiente

| Variabile | Uso |
| --- | --- |
| `GITHUB_TOKEN` | Token GitHub per creare/cercare issue (nome da `github.tokenEnv`). In Actions è il `GITHUB_TOKEN` automatico. |
| `GITHUB_REPOSITORY` | Override `owner/repo` (nome da `github.repositoryEnv`); in Actions è automatico. |
| `WATCHDOG_CHANNELS` | Override lista canali separati da virgola (`github-native-watch`, `optin-email`, `mock`). |
| `WATCHDOG_EMAIL_API_KEY` | API key provider email Resend-compatible. |
| `WATCHDOG_OPTIN_EMAILS` | Lista esplicita destinatari email separati da virgola (sovrascrive `recipients` del JSON). |
| `WATCHDOG_NTFY_TOPIC` | Topic ntfy (1-64 caratteri `[A-Za-z0-9_-]`) per le push gratuite; segreto, non viene loggato. |
| `GITHUB_WEBHOOK_SECRET` | Secret HMAC per il webhook receiver (nome da `webhook.secretEnv`). |
| `WATCHDOG_STATE_DIR` | Directory stato di default per la CLI (default `.watchdog-state`). |
| `NODE_ENV` | `production` blocca il canale mock. |

Non committare mai `.env` o segreti: `.gitignore` esclude `.env*` (tranne
`.env.example`) e `.watchdog-state/`. I log passano da redaction ricorsiva
(chiavi sensibili, profondità e lunghezza massima) e non loggano header di
autorizzazione o token.

## Workflow GitHub Actions

File attivo: [`.github/workflows/watchdog.yml`](.github/workflows/watchdog.yml).
Passi: checkout (`fetch-depth: 0`), setup pnpm/Node 24, `pnpm install
--frozen-lockfile`, `pnpm check`, ripristino branch `watchdog-state` in un
worktree, esecuzione `pnpm watchdog`, upload artifact `.watchdog-state` (anche in
caso di errore), commit/push stato sul branch `watchdog-state` (solo fuori
dry-run). `workflow_dispatch` supporta gli input booleani `dry_run` e
`test_notification`: quest’ultimo crea una issue reale di prova assegnata e
menzionata senza scaricare la pagina né modificare lo stato. In locale si può
usare `pnpm watchdog --test-notification` (con `WATCHDOG_CHANNELS=mock` non
invia nulla all’esterno).

### Passi di deploy

1. La repo GitHub è `aattilio/bds-wdog`. Se si fa fork o si sposta il progetto,
   aggiornare `github.repository` in `config-data` oppure lasciare che
   `GITHUB_REPOSITORY` lo sovrascriva in Actions. Sostituire `from` email con un
   mittente di dominio verificato se si abilita l'email.
2. Impostare i secrets della repo: `WATCHDOG_EMAIL_API_KEY` e
   `WATCHDOG_OPTIN_EMAILS` (solo se si vuole l'email opt-in); eventualmente
   `GITHUB_WEBHOOK_SECRET` per il webhook. Verificare che le GitHub Actions
   possano ricevere `contents: write` e `issues: write` (i permessi sono già
   dichiarati nel workflow).
3. Eseguire `pnpm check` in locale e un `workflow_dispatch` con `dry_run=true`
   per verificare fetch/estrazione senza scrivere stato.
4. Eseguire un `workflow_dispatch` reale per registrare la baseline: crea il
   branch `watchdog-state` e il primo `latest.json`; da lì parte lo schedule
   `*/20 * * * *`.
5. Per il webhook: deployare `pnpm webhook` dietro HTTPS, configurare il
   webhook GitHub con URL `https://<host>/webhooks/github`, content type JSON e
   lo stesso secret; verificare `GET /healthz` e un evento `ping`.
6. Monitorare `watchdog-state` / artifact `last-run.json` e le metriche nel log
   JSON; in caso di cambiamento rilevato controllare la issue creata (label
   `watchdog`, `page-changed`) e la ricevuta email.

## Checklist finale

- [x] Monorepo pnpm con workspace, TypeScript strict
  (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, ecc.).
- [x] Catalogo unico data-driven con schema Zod strict e test di validazione
  (URL/regex/id/chiavi sconosciute/mock produzione).
- [x] GoF: Strategy (4 diff), Factory (strategie + notifiche), Observer/Pub-Sub
  (event bus + router), Adapter (HTTP, extractor, storage, GitHub, email,
  mock), Template Method (pipeline estrazione).
- [x] Adapter reali GitHub issue + email opt-in Resend-compatible; mock solo
  test/local e bloccato in produzione; contract test `NotificationPort`.
- [x] Timeout, retry con jitter, `ETag`/`Last-Modified`, `304`, limiti
  dimensione, rate limit GitHub primari/secondari, idempotenza `eventId` +
  marker issue + `Idempotency-Key` email.
- [x] Webhook con HMAC timing-safe, audit ledger JSONL dedupe, policy
  `audit-only` per star/watch/repository_dispatch.
- [x] Workflow ogni 20 minuti con `workflow_dispatch`, artifact, branch stato
  `watchdog-state`, `concurrency`, permessi minimi.
- [x] Documentazione italiana, diagrammi Mermaid, `.env.example`, redaction log.
- [x] Verifiche eseguite: `pnpm typecheck`, `pnpm lint`, `pnpm test`
  (13 file, 122 test verdi), prova live `pnpm watchdog --dry-run` con
  estrazione reale (20 allegati rilevati) e script infra verificati con
  `bash -n`.
- [x] Workflow GitHub Actions verificato end-to-end sul runner (TLS con
  intermedio pubblico `infra/certs/harica-geant-tls-ecc-1.pem` via
  `NODE_EXTRA_CA_CERTS`).
