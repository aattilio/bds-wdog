# Architettura — Parthenope Watchdog

Questo documento descrive l'architettura del monorepo, i pattern GoF usati, il flusso
dati e i vincoli che hanno guidato le scelte. Tutto ciò che è configurabile (URL,
selettori, regex, soglie, timeout, template) vive nel catalogo validato
`packages/config-data/sources/uniparthenope.json`: nel codice non ci sono URL,
regex o template hardcoded.

## 1. Contesto e vincoli del target

La pagina istituzionale è una SPA Angular: l'HTML pubblico
(`https://www.uniparthenope.it/Portale-Ateneo/articolo/SELEZIONE_PER_TITOLI_COLLABORAZI3b8c2d0cce724c1893e6c311d286c188`)
contiene solo la shell dell'applicazione. Il contenuto reale, i metadati e gli
allegati arrivano da una API JSON scoperta nel bundle `main.c7019bf099281358.js`:

- pagina shell: `GET https://www.uniparthenope.it/Portale-Ateneo/articolo/...`
  (supporta `ETag`/`Last-Modified` e `304 Not Modified`);
- contenuto: `GET https://www.uniparthenope.it:8443/ParthenopePortaleDidatticaRest/rest/render/articoli/...`
  (NESSUN `ETag`/`Last-Modified` osservato: risponde sempre `200`);
- allegati: link `/render/media/<hash>` e `/render/mediaDownloadByFileName/...pdf`
  presenti nell'HTML del campo `articolo.contenuto`; il contenuto reale viene
  sondato con `HEAD` per ricavare `Content-Type`, `Content-Length`, `ETag`,
  `Last-Modified` e `Content-Disposition`.

Conseguenze di progetto:

1. il diff non può basarsi solo sull'HTML della pagina: quattro strategie
   indipendenti coprono HTML hash, testo DOM normalizzato, metadati e allegati PDF;
2. poiché l'API contenuto non offre validatori condizionali, gli allegati vengono
   ri-sondati solo quando l'hash dell'HTML di contenuto cambia
   (`probe.reprobeWhenContentUnchanged: false`). Se il contenuto è invariato si
   riusano le impronte persistite, evitando richieste `HEAD` inutili;
3. i link `.pdf` la cui sonda `HEAD` fallisce vengono marcati `assumed-pdf`
   (non si perde l'allerta), mentre `/render/media/` non verificati come PDF
   vengono scartati per non generare rumore.

## 2. Diagramma dei componenti

```mermaid
flowchart LR
  subgraph GH["GitHub"]
    Cron["Actions: schedule */20 min<br/>+ workflow_dispatch"]
    StateBranch[("branch watchdog-state<br/>latest.json + history + report")]
    Issues["Issues API"]
    GHMail["Notifiche GitHub<br/>(Watch/Issue settings)"]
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
    STRAT["Strategy di diff<br/>html / dom-text / metadata / pdf-links"]
  end

  subgraph Infra["packages/adapters-infra"]
    FETCH["ResilientHttpFetcher<br/>(timeout, retry, ETag, max bytes)"]
    EXT["UniparthenopeSnapshotExtractor<br/>(Template Method)"]
    REPO["FileSnapshotRepository"]
    GHAD["GithubNativeWatchAdapter"]
    MOCK["MockNotificationsGithubMailAdapter<br/>(solo test/local)"]
    NFACT["createNotificationComposition<br/>(Factory)"]
  end

  subgraph Data["packages/config-data"]
    JSON["uniparthenope.json"]
    ZOD["schema Zod strict<br/>+ loader"]
  end

  subgraph Obs["packages/observability"]
    LOG["JsonLogger + redaction"]
    MET["InMemoryMetrics"]
  end

  subgraph Target["uniparthenope.it"]
    Page["Pagina pubblica (HTML shell)"]
    API["API REST articolo (JSON)"]
    Media["Allegati /render/media e .pdf"]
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
  NFACT --> MAIL
  NFACT --> MOCK
  ROUTER --> GHAD
  ROUTER --> MAIL
  ROUTER --> MOCK
  EXT --> FETCH
  FETCH --> Page
  FETCH --> API
  FETCH --> Media
  GHAD --> Issues --> GHMail
  GH -->|"webhook firmati HMAC"| WH
  WH --> Audit[(".watchdog-state/webhook/events.jsonl")]
  JSON --> ZOD
  ZOD --> CLI
  ZOD --> WH
```

## 3. Layer e direzione delle dipendenze (SOLID)

```mermaid
flowchart TD
  contracts["packages/contracts<br/>Porte, eventi, tipi dominio<br/>(nessuna dipendenza runtime)"]
  config["packages/config-data<br/>schema Zod + catalogo JSON + env helpers"]
  core["packages/core-engine<br/>Use case, Strategy, Observer, Factory strategie"]
  adapters["packages/adapters-infra<br/>Adapter HTTP, extractor, storage, GitHub, ntfy"]
  obs["packages/observability<br/>Logger JSON, metriche, redaction"]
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

Regole rispettate:

- il dominio (`core-engine`) dipende solo da `contracts` e dai tipi validati di
  `config-data`, mai da HTTP, filesystem, GitHub o ntfy;
- ogni dipendenza esterna entra tramite una porta definita in `contracts`
  (`HttpFetcherPort`, `SnapshotExtractorPort`, `SnapshotRepositoryPort`,
  `EventBusPort`, `NotificationPort`, `ClockPort`, `LoggerPort`, `MetricsPort`);
- le implementazioni concrete sono in `adapters-infra` e vengono iniettate
  esplicitamente dai composition root (`apps/watcher-cli/src/run-cli.ts`,
  `apps/github-app-webhook/src/main.ts`);
- niente singleton o stato globale nascosto: ogni esecuzione costruisce le
  proprie dipendenze e lo stato persistito è l'unica memoria tra run.

## 4. Pattern GoF

| Pattern | Dove | Ruolo |
| --- | --- | --- |
| **Strategy** | `packages/core-engine/src/diff/*.strategy.ts` | Quattro strategie intercambiabili (`html-hash`, `dom-text`, `metadata`, `pdf-links`) dietro `DiffStrategy`. |
| **Factory** | `strategy.factory.ts`, `notifications/factory.ts` | `createDiffStrategies` materializza le strategy abilitate; `createNotificationComposition` costruisce gli adapter notifiche da dati + env. |
| **Observer / Pub-Sub** | `events/event-bus.ts`, `notifications/notification-router.ts` | `InMemoryEventBus` pubblica `PageChangedEvent`; `NotificationRouter` è l'observer registrato che fan-outa sulle `NotificationPort`. |
| **Adapter** | `adapters-infra/src/**` | `ResilientHttpFetcher`, `UniparthenopeSnapshotExtractor`, `FileSnapshotRepository`, `GithubNativeWatchAdapter`, `NtfyAdapter`, `MockNotificationsGithubMailAdapter`. |
| **Template Method** | `extraction/uniparthenope.extractor.ts` | `extract()` fissa la pipeline (fetch pagina + API → normalizza testo → sonda allegati → assembla snapshot); i passi concreti sono metodi privati. |

## 5. Pipeline di estrazione e snapshot (Template Method)

```mermaid
flowchart LR
  A["extract(input)"] --> B["fetchPage + fetchContent<br/>in parallelo<br/>(validators condizionali)"]
  B --> C{"Pagina 304<br/>e API 304?"}
  C -- "sì, entrambe" --> D["not-modified<br/>nessuna scrittura"]
  C -- "no" --> E["parse articolo JSON<br/>campi da config-data"]
  E --> F["normalizza DOM con cheerio<br/>selettori, rimozioni, line-break"]
  F --> G{"HTML contenuto<br/>cambiato?"}
  G -- "no e reprobe=false" --> H["riusa fingerprints allegati<br/>persistiti"]
  G -- "sì" --> I["candidati link da<br/>attachmentLinkSelector + regex"]
  I --> J["HEAD probe con<br/>concorrenza e maxAttachments"]
  J --> K["classifica verified /<br/>assumed-pdf / scarta"]
  H --> L["hash canonico + snapshotId<br/>content-addressed (no capturedAt)"]
  K --> L
  L --> M["PageSnapshot schemaVersion 1"]
```

Lo `snapshotId` è calcolato da contenuti, metadati, allegati e validatori (non da
`capturedAt`): due esecuzioni sugli stessi contenuti producono lo stesso id.

## 6. Flusso schedulato (watch, diff, notifica, persistenza)

```mermaid
sequenceDiagram
  autonumber
  participant Cron as GitHub Actions (20 min)
  participant CLI as watcher-cli
  participant Repo as FileSnapshotRepository
  participant Ext as SnapshotExtractor
  participant Net as Sito Parthenope
  participant UC as WatchPageUseCase
  participant Bus as InMemoryEventBus
  participant Router as NotificationRouter
  participant GH as GitHub Issues API

  Cron->>CLI: pnpm watchdog --state-dir ...
  CLI->>Repo: loadLatest(sourceId)
  Repo-->>CLI: previous snapshot o null
  CLI->>Ext: extract(previous, capturedAt)
  Ext->>Net: GET pagina (If-None-Match / If-Modified-Since)
  Ext->>Net: GET API articolo (conditional)
  alt entrambe 304
    Ext-->>UC: not-modified (nessuna scrittura)
  else snapshot presente
    Ext-->>UC: snapshot corrente
    UC->>UC: strategy.diff(previous, current)
    alt nessuna modifica
      UC->>Repo: save(current) (refresh validators)
    else modifiche rilevate
      UC->>UC: eventId = hash(source, previous, current)
      UC->>Bus: publish(PageChangedEvent)
      Bus->>Router: handle(event)
      Router->>GH: lista issue + marker dedupe / crea issue + assegna/mention
      Router->>Ntfy: POST push ntfy
      Router-->>UC: NotificationReport
      alt report.ok = true
        UC->>Repo: save(current) e avanza latest
      else almeno un canale fallito
        UC-->>CLI: notification-failed (stato NON avanzato)
        Note over UC,Repo: al prossimo run stesso eventId<br/>→ dedupe/retry idempotente
      end
    end
  end
  CLI->>Repo: scrive sources/{id}/last-run.json
  Cron->>Cron: upload artifact + push branch watchdog-state
```

Punti chiave:

- **idempotenza**: `eventId = createEventId(previous, current)` dipende solo dallo
  snapshot precedente e da quello corrente (content-addressed), mai dall'orologio;
- una notifica fallita non avanza `latest.json`: al run successivo lo stesso
  cambiamento viene rilevato di nuovo con lo stesso `eventId`;
- l'issue GitHub contiene `<!-- parthenope-watchdog:event:{eventId} -->`, viene
  cercata per label prima della creazione, è assegnata/menzionata agli
  `assignees` configurati e menziona automaticamente gli stargazer letti via
  API (fino a `stargazers.maxMentions`, pagine `maxPages`) più gli eventuali
  `extraMentions` di gruppo;
- gli observer del bus sono isolati: l'eccezione di uno non blocca gli altri.

## 7. Flusso webhook GitHub (audit-only)

```mermaid
sequenceDiagram
  autonumber
  participant GH as GitHub
  participant HTTP as Webhook HTTP server
  participant Ledger as AuditLedger (JSONL)
  participant Proc as WebhookEventProcessor

  GH->>HTTP: POST /webhooks/github<br/>X-GitHub-Event, X-GitHub-Delivery, X-Hub-Signature-256
  HTTP->>HTTP: leggi raw body (maxBodyBytes)
  HTTP->>HTTP: HMAC SHA-256 timing-safe sul body grezzo
  alt firma mancante/errata
    HTTP-->>GH: 401 invalid_signature
  else firma valida
    HTTP->>HTTP: parse JSON + header evento/delivery
    HTTP->>Proc: process(event, deliveryId, rawBody, payload)
    Proc->>Ledger: has(deliveryId)?
    alt delivery già vista
      Proc-->>HTTP: 202 duplicate
    else evento non gestito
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

La policy nello schema è vincolata a `audit-only`: uno `star` non rende
l'utente sottoscrittore di issue né espone la sua email; per questo
`star.created` incrementa `watchdog_star_not_email_deliverable_total` e viene
solo registrato nell'audit ledger. Anche `watch.started` viene registrato, ma le
notifiche sono quelle native di GitHub in base alle impostazioni dell'utente.
`repository_dispatch` accetta solo gli `event_type` elencati in
`dispatchPolicy.allowedEventTypes`.

## 8. Catalogo data-driven e validazione

`packages/config-data/src/schema.ts` definisce uno schema Zod **strict** per
l'intero documento (`z.strictObject` a ogni livello): chiavi sconosciute,
regex non valide, URL non validi, `id` strategy duplicati, mock in produzione
(`allowInProduction: true`) e assenza totale di canali attivi vengono rifiutati
all'avvio con `ConfigValidationError` e path dell'issue.

Sezioni del catalogo:

| Sezione | Contenuto |
| --- | --- |
| `observability` | nome servizio, livello log, chiavi sensibili da redigere, limiti profondità/lunghezza. |
| `storage` | template path per `latest.json`, history, report e audit webhook; retention `maxSnapshots`. |
| `source.page` | URL e `Accept` della pagina HTML. |
| `source.content` | URL API, `Accept`, `articlePath`, campi titolo/contenuto/metadati, selettori cheerio e normalizzazione testo. |
| `source.extraction` | selettore link, regex allegati/PDF, parametri probe `HEAD` (timeout, concorrenza, max allegati, `reprobeWhenContentUnchanged`). |
| `source.diff` | strategie abilitate, limiti preview testo, algoritmo hash. |
| `source.notification` | router, `channelsEnv`, configurazione canali: labels/assignees/extraMentions, stargazers (paginazione/limite/template menzione) e template GitHub; endpoint/topicEnv/priority/tags/template ntfy; mock locale. |
| `github` | API base/version, repository di default e nome env di override, timeout/retry/rate limit. |
| `webhook` | host/porta/path, header GitHub, `maxBodyBytes`, eventi gestiti e policy `audit-only`. |

## 9. Stato persistito e limiti

```text
.watchdog-state/
├── sources/<sourceId>/latest.json                  # ultimo snapshot valido
├── sources/<sourceId>/last-run.json                # summary + metriche ultimo run
├── sources/<sourceId>/history/<timestamp>-<snapshotId>.json
└── webhook/events.jsonl                            # audit ledger idempotente
```

- Scrittura di `latest.json` atomica (file temporaneo + `rename`).
- History limitata a `retention.maxSnapshots` (default 20).
- Sul target l'API contenuto non fornisce `ETag`/`Last-Modified`: il risparmio
  di richieste viene dalla cache delle impronte allegati e dal fatto che la
  pagina shell supporta i validatori condizionali.
- TLS: il server Parthenope presenta solo il certificato foglia; l'intermediate
  pubblico `GEANT TLS ECC 1` è versionato in `infra/certs/` e aggiunto al trust
  store Node dal workflow via `NODE_EXTRA_CA_CERTS` (nessuna verifica TLS
  disabilitata).
- GitHub Actions:
  - cron minimo effettivo 5 minuti, ma schedule può subire ritardi; il workflow
    usa ogni 20 minuti (intervallo 15–30 min richiesto) con
    `concurrency: parthenope-watchdog` per serializzare i run;
  - lo stato è su branch dedicato `watchdog-state` + artifact di 30 giorni,
    così il branch principale non riceve commit ogni 20 minuti;
  - `GITHUB_TOKEN` con permessi minimi `contents: write` e `issues: write`;
  - GitHub non espone le email private degli stargazer: gli stargazer sono letti
    dall'endpoint pubblico `stargazers` e taggati con `@username` nella issue
    (oltre agli `assignees` e agli `extraMentions` di gruppo), senza inviare
    email dal watchdog.
