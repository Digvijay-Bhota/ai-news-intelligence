# Architecture

This document explains how the parts of AI News Intelligence fit together. For a short overview,
start with the [README](../README.md). For releases, see the [release runbook](release-runbook.md).

## Components

| Component | Where | Role |
|---|---|---|
| Backend Worker `ai-news-intelligence` | `workers/` | Hourly ingestion and AI pipeline, public API `/api/v1/*`, internal API `/internal/v1/*` |
| Frontend Worker `frontend` | `frontend/` | Next.js App Router pages built with vinext, and the `/api/*` proxy that signs backend requests |
| D1 database | `d1/schema.sql`, `d1/migrations/` | Sources, articles, events, AI output, users, community, pipeline and telemetry records |
| Workers KV (binding `CACHE`) | `workers/src/utils/cache.ts`, `workers/src/tasks/model-router.ts` | Response cache for the feed, events, event and article details, topics and sources (5 minutes by default), and Gemini model cooldowns |
| Google Gemini | `workers/src/tasks/gemini.ts` | Enrichment, event matching, briefs, narrative changes, claim comparisons, community signals |

The frontend reaches the backend through a Cloudflare service binding (`BACKEND_API` in
`frontend/wrangler.toml`), not over the public internet.

## Request path

```mermaid
sequenceDiagram
  participant B as Browser
  participant F as Frontend Worker
  participant W as Backend Worker
  participant K as KV
  participant D as D1
  B->>F: GET /api/feed (cookie ai_news_user_id)
  F->>F: Sign method, path, timestamp, nonce, body, user id (HMAC-SHA256)
  F->>W: GET /api/v1/feed through the service binding
  W->>W: Rate limit, verify signature and timestamp window
  W->>D: Record the nonce, reject it if already used
  W->>K: Read the cached response
  alt cache miss
    W->>D: Query
    W->>K: Store the response
  end
  W-->>F: JSON
  F-->>B: JSON
```

- **Identity.** The frontend sets an anonymous, HTTP-only cookie (`ai_news_user_id`,
  `frontend/src/lib/session.ts`). Its value is included in the signature, so the backend can trust
  which reader a request belongs to.
- **Signatures.** `frontend/src/utils/hmac.ts` signs; `workers/src/middleware/auth.ts` verifies.
  Nonces are stored in `request_logs` and checked by `workers/src/utils/replay.ts`, and a timestamp
  outside the replay window (`REPLAY_WINDOW_SECONDS`) is rejected.
- **Which routes need a signature.** The feed, the personalized routes (for you, since last seen,
  follows, preferences, saved, hidden) and community actions that act as a reader. Internal routes
  use `authenticateInternal`, which also checks a pipeline token. Health, the events list, topics,
  sources and the public community reads need no signature and are rate limited.
- **Limits.** Rate limiting (`workers/src/utils/rate-limiter.ts`, counted in `rate_limit_logs`),
  request body limits and CORS are applied in `workers/src/middleware/`. CORS headers are sent only
  for GET requests to the routes that need no signature (`workers/src/utils/cors.ts`); the
  frontend uses the service binding, so no browser calls the signed routes directly.
- **Response headers.** Every backend response carries HSTS, `X-Content-Type-Options`,
  `Referrer-Policy`, `Permissions-Policy`, `X-Frame-Options: DENY` and a report-only CSP
  (`workers/src/utils/security-headers.ts`).

## Hourly pipeline

The cron trigger `0 * * * *` calls `runPipeline` in `workers/src/tasks/orchestrator.ts`. Each run
writes one `pipeline_jobs` row whose `result` holds a JSON summary of the run.

```mermaid
flowchart TD
  START["Cron 0 * * * *"] --> STALE["0. Close earlier runs that were cut off"]
  STALE --> SRC["1. For each active source, at most 10"]
  SRC --> BRK{"Circuit breaker"}
  BRK -->|"open"| WARN["Skip, add a circuit_open warning"]
  BRK -->|"closed or probe"| FETCH["Fetch the feed, 20 s timeout"]
  FETCH -->|"error"| FAIL["Record failure and response time, add a fetch_failed warning"]
  FETCH -->|"ok"| PARSE["Parse RSS or Atom, decode entities once"]
  PARSE --> DD["Batched dedupe lookups"]
  DD --> INS["Insert new articles and their hashes"]
  INS --> OK["Record success and response time"]
  WARN --> PROC
  FAIL --> PROC
  OK --> PROC["2. Process pending articles: Gemini enrichment and event matching"]
  PROC --> RETRY["3. Retry failed articles, at most 20 attempts per run in total"]
  RETRY --> BRIEF["4. For up to 5 recent active events: brief, narrative change, claim comparison, community signals"]
  BRIEF --> DONE["Write run summary with warnings and d1_queries"]
  DONE --> TEL["Flush Gemini telemetry in one batch"]
```

### Ingestion

- **Circuit breaker** (`workers/src/tasks/source-breaker.ts`). It reads `source_health`. A source
  with 3 or more consecutive failures and status `down` is skipped until its backoff has passed.
  The backoff is 15 minutes × 2^(failures − 3), capped at 6 hours, with a 5-minute grace so an
  hourly run is not skipped one hour too many. After the backoff, one run makes a probe fetch.
  A missing or future failure time always leads to a probe, never to a skip.
- **Fetch** (`workers/src/tasks/fetcher.ts`). A 20-second timeout covers both the request and
  reading the body, so one hanging feed cannot block the others. The response time is stored in
  `source_health.response_time_ms`.
- **Parsing.** A small RSS and Atom parser with no dependencies. Titles and summaries go through
  `workers/src/utils/html-entities.ts`, which decodes one layer of entities and keeps unknown or
  malformed ones verbatim. Each item also keeps its pre-decoding ("legacy") identity, so rows
  stored by earlier versions are still recognized.
- **Dedupe.** An article is known if any of these keys is already stored, checked in this order:
  its title-and-URL hash, its `external_id`, its legacy `external_id`, its legacy hash, or its
  hash over the XML-level title. The lookups for a whole feed are done in two rounds of IN-list
  queries, at most 90 keys per statement. The second round only covers items the first round did
  not resolve. Items inserted earlier in the same feed are tracked in memory, and a key outside
  the prefetched set falls back to a single lookup.

### AI processing

- **Enrichment and event matching** (`workers/src/tasks/processor.ts`). Gemini writes a summary
  for each article, assigns topics and proposes the event it describes. A second Gemini task
  (`event_match`) matches that event against recent candidate events. The article is linked to the
  match, or a new event is created (`events`, `article_events`).
- **Briefs** (`workers/src/tasks/brief-generator.ts`). A SHA-256 fingerprint covers the event's
  article set. A new brief version is generated only when the fingerprint changes.
- **Narrative changes** (`workers/src/tasks/narrative-delta-generator.ts`) compare brief version
  N−1 with version N. **Claim comparisons** (`workers/src/tasks/claim-comparison-generator.ts`)
  list factual claims and which sources support or dispute them. Both validate that every cited
  article and source belongs to the event.
- **Prompt boundaries** (`workers/src/tasks/prompt-sandbox.ts`). Untrusted feed text is bounded in
  length, and tag-like boundaries inside it are neutralized before it is placed in a prompt.

### Gemini model routing

```mermaid
flowchart LR
  TASK["AI task"] --> ROUTE["Route for the task, from an allow-list"]
  ROUTE --> M1["Flash-Lite model 1"]
  M1 -->|"invalid output or error"| M2["Flash-Lite model 2"]
  M1 -->|"quota limited"| CD["Cooldown in KV"]
  M2 -->|"all invalid, synthesis task, budget reserved"| ESC["One escalation attempt"]
  M2 -->|"all quota limited"| DEFER["Defer the task to a later run"]
```

- `workers/src/tasks/model-router.ts` is the only retry layer for Gemini calls. Attempts are
  bounded per model and per task. Only models in `ALLOWED_MODELS` are ever called, and every task
  defaults to the Flash-Lite chain. An operator can override the route per task with
  `GEMINI_MODEL_ROUTES`.
- `workers/src/tasks/gemini-escalation.ts` applies only to the three synthesis tasks: briefs,
  narrative changes and claim comparisons. It makes one extra attempt with a stronger model only
  when every Flash-Lite model returned invalid output, never for quota, network or configuration
  failures, and only after a slot in the daily budget (`gemini_escalation_budget`) has been
  reserved. It is off unless `GEMINI_ESCALATION_ENABLED` and a daily limit are set.

### Observability

- **Run summary.** Each `pipeline_jobs.result` records per-source outcomes, counts, `warnings`
  for skipped or failed sources, and `d1_queries`, the number of D1 statements the run sent.
  The run status stays `completed` when only some sources failed.
- **Query counter** (`workers/src/db/query-counter.ts`). An AsyncLocalStorage scope wraps the D1
  binding during a pipeline run and counts each executed statement, including each statement of
  a batch. Outside a run it returns the binding unchanged. It never issues a query and never
  throws into the query path. The run also logs one line: `{"event":"pipeline_d1_queries",...}`.
- **Gemini telemetry** (`workers/src/tasks/gemini-telemetry.ts`). One `gemini_attempts` row per
  outbound Gemini request, with task, model, attempt number, outcome, HTTP status, latency and
  token counts. Rows hold no prompt, article, output, key or error text. They are buffered and
  written in a single batch after the main work, and rows older than 30 days are pruned. It is
  enabled by `GEMINI_TELEMETRY_ENABLED = "true"`.

## Data model

The full schema is `d1/schema.sql`. The main groups:

```mermaid
erDiagram
  sources ||--o{ articles_raw : publishes
  sources ||--o| source_health : "has"
  articles_raw ||--o| article_content : "enriched as"
  articles_raw ||--o{ dedup_hashes : "identified by"
  articles_raw ||--o{ article_topics : tagged
  topics ||--o{ article_topics : groups
  articles_raw ||--o{ article_events : "belongs to"
  events ||--o{ article_events : covers
  events ||--o{ event_briefs : "summarized by"
  events ||--o{ event_narrative_deltas : "changes"
  events ||--o{ event_claim_comparisons : "claims"
  events ||--o{ community_posts : "discussed in"
  events ||--o{ community_signals : "signals"
```

| Group | Tables |
|---|---|
| Sources and ingestion | `sources`, `source_health`, `articles_raw`, `dedup_hashes` |
| Enrichment | `article_content`, `topics`, `article_topics`, `ai_jobs`, `ai_logs` |
| Events and AI output | `events`, `article_events`, `event_briefs`, `event_narrative_deltas`, `event_claim_comparisons` |
| Readers | `users`, `user_profiles`, `user_follows`, `user_preferences`, `saved_articles`, `hidden_stories`, `user_event_reads` |
| Community | `community_posts`, `community_votes`, `community_reports`, `moderation_audits`, `community_metrics_snapshots`, `community_signals`, `community_signal_evidence`, `community_signal_reviews`, `community_signal_generation_state` |
| Operations | `pipeline_jobs`, `pipeline_tokens`, `request_logs`, `rate_limit_logs`, `analytics_daily`, `newsletter_queue`, `gemini_escalation_budget`, `gemini_attempts` |

Notes:

- `articles_raw.external_id` and `dedup_hashes.hash` are unique, which backs the dedupe rules
  above.
- `event_briefs` are versioned per event and store the article fingerprint they were built from,
  together with the model used and a status.
- `source_health` has one row per source: status, consecutive failures, last success and
  failure times, last error and response time. The sources API reports `last_success_at` as
  `last_fetched_at`.
- Migrations in `d1/migrations/` are applied by hand. `schema.sql` already includes all of them,
  for fresh databases.

## Frontend

| Route | Page |
|---|---|
| `/` | Daily Briefing and the news feed with filters |
| `/events` | Top events |
| `/events/[hash]` | One event: brief, key entities, narrative changes, claim comparisons, source articles, community discussion |
| `/article/[id]` | One article with its summary and key entities |
| `/topics`, `/topics/[slug]` | Topics and their stories |
| `/foryou` | Events ranked by the reader's follows (`workers/src/utils/ranking.ts`) |
| `/saved` | Saved articles |
| `/settings` | Preferences and community profile |

The frontend's `/api/*` routes (`frontend/src/app/api/`) are a backend-for-frontend layer. They
read the cookie, sign the request, forward it through the service binding and pass the response
back, including rate-limit headers.

## Testing and CI

- **Backend.** Vitest runs inside the Workers runtime (`@cloudflare/vitest-pool-workers`). Many
  tests build a real local D1 from `d1/schema.sql`. `npm run test:ledger` runs the request-ledger
  tests with their own configuration.
- **Frontend.** `npm test` runs the node tests (`*.test.ts`) and `npm run test:ui` the jsdom UI
  tests (`*.test.tsx`). `npm run build` ends with `scripts/validate-build-assets.mjs`, which checks
  the generated font and asset files.
- **Workers CI** (`.github/workflows/workers-ci.yml`) lists the test files Vitest discovers and
  compares them with the files that actually executed, then prints
  `[workers] discovered=N, executed=N, tests=M`. It fails on any difference, and if a test created
  or modified the real request ledger.
- **Frontend CI** (`.github/workflows/frontend-ci.yml`) runs lint, typecheck, tests, UI tests and
  the build, in that order.
