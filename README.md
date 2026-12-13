# AI News Intelligence

An AI news product that runs entirely on Cloudflare. Every hour it reads RSS feeds, removes
duplicates, uses Google Gemini to enrich each article and group articles into events, then writes a
grounded brief for each event: what happened, what changed since the last brief, and where sources
agree or disagree.

**Live site:** https://frontend.ai-news-intelligence.workers.dev/

## The problem it solves

A news reader shows many articles about the same story, each from one outlet's angle. This
project turns them into one page per **event**: a short brief built only from the source articles,
the claims that changed as the story developed, a side-by-side view of what each source says,
and a community discussion. Readers can follow topics and events, save or hide stories, and see
what is new since their last visit.

## Screenshots

Captured from the live site on 2026-12-12.

| Daily AI Briefing (light, desktop) | Event Intelligence (dark, desktop) |
|---|---|
| ![Daily AI Briefing home page in the light theme at 1280 px](docs/screenshots/home-light-desktop.png) | ![Event Intelligence page in the dark theme at 1280 px](docs/screenshots/intelligence-dark-desktop.png) |

| Event page (light, desktop) | Event Intelligence (light, desktop) |
|---|---|
| ![Event page in the light theme at 1280 px](docs/screenshots/event-light-desktop.png) | ![Event Intelligence page in the light theme at 1280 px](docs/screenshots/intelligence-light-desktop.png) |

| Home (dark, mobile) | Event page (dark, mobile) | Event Intelligence (light, mobile) | Event Intelligence (dark, mobile) |
|---|---|---|---|
| ![Home page in the dark theme at 390 px](docs/screenshots/home-dark-mobile.png) | ![Event page in the dark theme at 390 px](docs/screenshots/event-dark-mobile.png) | ![Event Intelligence page in the light theme at 390 px](docs/screenshots/intelligence-light-mobile.png) | ![Event Intelligence page in the dark theme at 390 px](docs/screenshots/intelligence-dark-mobile.png) |

## How it works

```mermaid
flowchart LR
  RSS["RSS feeds"] --> CRON
  subgraph Backend["Backend Worker: ai-news-intelligence"]
    CRON["Hourly cron pipeline"] --> BREAKER["Per-source circuit breaker"]
    BREAKER --> INGEST["Fetch and entity-safe parse"]
    INGEST --> DEDUPE["Batched dedupe"]
    DEDUPE --> ENRICH["Gemini enrichment and event matching"]
    ENRICH --> BRIEFS["Event briefs, narrative changes, claim comparisons"]
    ROUTER["Gemini model router"]
    API["API: /api/v1 and /internal/v1"]
  end
  ENRICH -.-> ROUTER
  BRIEFS -.-> ROUTER
  ROUTER --> GEMINI["Google Gemini"]
  Backend --> D1[("D1 database")]
  Backend --> KV[("KV cache")]
  subgraph Frontend["Frontend Worker: Next.js App Router on vinext"]
    PAGES["Pages"]
    PROXY["/api proxy, signs requests with HMAC"]
  end
  Browser["Browser"] --> PAGES
  Browser --> PROXY
  PROXY -->|"service binding"| API
```

1. A cron trigger (`0 * * * *`) runs the pipeline in `workers/src/tasks/orchestrator.ts`.
2. Each source passes a circuit breaker. Sources that keep failing are skipped with a growing
   backoff instead of being fetched every hour.
3. Feeds are fetched with a 20-second timeout and parsed. HTML entities in titles and summaries
   are decoded exactly once.
4. New articles are found with batched, chunked lookups against D1, then stored, at most 15 per
   source per run; the rest wait for later runs.
5. Clearly off-topic items (deals posts, gift guides, trailer-only items) are marked `filtered`.
   Gemini enriches each remaining article, then matches each of its events against the active
   events of the previous 72 hours that share enough words with it, or creates a new event.
   Each run stops starting articles before it would pass the Workers Free per-run request limits.
6. For active events, Gemini writes a grounded brief and, where possible, a narrative change
   summary and a cross-source claim comparison.
7. The frontend Worker renders the pages. Its `/api/*` routes sign each request with HMAC and
   forward it to the backend over a Cloudflare service binding.

More detail, diagrams and the data model: [docs/architecture.md](docs/architecture.md).
A 3-minute tour of the live site: [docs/demo-guide.md](docs/demo-guide.md).

## Stack

| Layer | Technology |
|---|---|
| Backend | Cloudflare Workers, TypeScript, a custom router (`workers/src/router.ts`) |
| Storage | Cloudflare D1 (SQLite) and Workers KV |
| AI | Google Gemini, Flash-Lite models by default |
| Frontend | Next.js App Router (React 19) built with vinext, Tailwind CSS, deployed as a Worker |
| Tests | Vitest; `@cloudflare/vitest-pool-workers` with a real local D1 for the backend; Testing Library with jsdom for UI tests |
| CI | GitHub Actions: Workers CI and Frontend CI |

## Engineering highlights

- **HMAC-signed API behind a frontend proxy.** The browser never talks to the backend directly.
  The frontend's `/api/*` routes sign the method, path, timestamp, nonce, body and anonymous user
  id with HMAC-SHA256 (`frontend/src/utils/hmac.ts`). The backend verifies the signature and
  rejects reused nonces and stale timestamps (`workers/src/middleware/auth.ts`,
  `workers/src/utils/replay.ts`). The feed, personalized routes and reader actions require a
  signature, and internal routes also need a pipeline token. Public reads such as health, the
  events list, topics and sources need no signature and are rate limited. Readers are identified
  by an anonymous, HTTP-only cookie.
- **Entity-safe ingestion.** A single-pass decoder (`workers/src/utils/html-entities.ts`) decodes
  titles and summaries once. Unknown or malformed entities are kept as they are, so text like
  "AT&T" is never corrupted. Rows stored before decoding existed are still recognized through
  their legacy identity, so they are not ingested twice.
- **Per-source circuit breaker** (`workers/src/tasks/source-breaker.ts`). It opens after 3
  consecutive failures. The backoff starts at 15 minutes, doubles, and is capped at 6 hours, with
  a 5-minute grace for cron timing. A later run sends one probe fetch, and a success closes the
  breaker. It uses only existing `source_health` columns and records each fetch's response time
  there. The sources API reports the last successful fetch as `last_fetched_at`. Skipped and failed
  sources are listed as `warnings` in the run's result.
- **Batched dedupe with a query counter.** Dedupe lookups for a whole feed run as IN-list queries
  of at most 90 keys, below D1's 100-parameter limit, instead of one query per check per item.
  Equivalence tests compare the results against a verbatim copy of the old per-item loop
  (`workers/tests/dedupe-batch.test.ts`). An AsyncLocalStorage counter
  (`workers/src/db/query-counter.ts`) records the number of D1 statements per run in the job
  result as `d1_queries` and logs one line, without issuing any query of its own.
- **Gemini model routing with an escalation budget** (`workers/src/tasks/model-router.ts`,
  `workers/src/tasks/gemini-escalation.ts`). Only allow-listed models are called, with Flash-Lite
  models first. Quota-limited models go on a cooldown in KV, and a task with no available model is
  deferred, not failed. A stronger model is tried once, only when every Flash-Lite attempt
  returned invalid output and a daily budget allows it. Escalation is off unless configured.
- **Gemini attempt telemetry** (`workers/src/tasks/gemini-telemetry.ts`). One `gemini_attempts`
  row per Gemini request: model, outcome, latency and token counts, with no prompt or article
  text. Rows are written in a single batch after the main work and kept for 30 days. It is enabled
  by `GEMINI_TELEMETRY_ENABLED`.
- **CI that checks the tests really ran** (`.github/workflows/workers-ci.yml`). It compares the
  test files Vitest discovers with the files that executed, and fails if any differ. It also fails
  if a test touches the real request ledger. The frontend build runs a guard
  (`frontend/scripts/validate-build-assets.mjs`) that checks the generated font and asset files.
- **Health endpoint for uptime monitoring** (`workers/src/utils/health.ts`). `/api/v1/health`
  reports the deployed version, the time of the last successful pipeline run and counts of
  active, healthy and breaker-open sources. It answers HTTP 503 `degraded` when the last
  successful run is more than 3 hours old or every active source's breaker is open, and exposes
  only counts and timestamps.
- **Security headers on both Workers.** HSTS, `nosniff`, a referrer policy, a permissions policy
  and `X-Frame-Options: DENY` on every page, static file and API response, with a Content Security
  Policy in report-only mode. The backend sends CORS headers only for GET requests to its public,
  unsigned routes.
- **Release process** ([docs/release-runbook.md](docs/release-runbook.md)). Each release is built
  from a clean, locked worktree at the exact commit that passed CI. The runbook covers read-only
  pre-checks, a D1 Time Travel bookmark taken just before deploying, a rollback target, smoke
  checks, and a written record of each release.

## Run and test locally

Requirements: Node.js and npm. Each Worker has its own `package.json`; there is none at the
repository root.

Backend (`workers/`):

```bash
cd workers
npm ci
npm run typecheck
npm test              # Vitest in the Workers runtime with a local D1
npm run test:ledger   # request-ledger tests
npm run dev           # wrangler dev with local D1 and KV emulation
```

Frontend (`frontend/`; Frontend CI runs these in this order):

```bash
cd frontend
npm ci
npm run lint
npm run typecheck
npm test          # node tests (*.test.ts)
npm run test:ui   # jsdom UI tests (*.test.tsx)
npm run build     # vinext build plus the asset guard
```

Local secrets go in `.dev.vars` in each Worker directory and must never be committed:
`HMAC_SECRET` for both Workers, and `GEMINI_API_KEY` for the backend.

Create a fresh local database from the schema. It also seeds the starter sources:

```bash
cd workers
npx wrangler d1 execute ai-news-db --local --file=../d1/schema.sql
```

Do not add `--remote` to local commands: it runs against the real Cloudflare resources.

`d1/migrations/` holds numbered changes for existing databases. They are applied by hand with
`wrangler d1 execute --file`, not through Wrangler's migration tracking. The runbook lists a
read-only check for each one.

## Deployment

Deploying replaces the live production Workers. Releases follow
[docs/release-runbook.md](docs/release-runbook.md): approved migrations first, then the backend
(`cd workers && npx wrangler deploy`), then the frontend
(`cd frontend && npm run build && npx wrangler deploy`). Never pass `--env`: `wrangler.toml`
defines no named environments, and `--env <name>` would deploy a second Worker with the
production bindings. What is live is recorded in the runbook's release record, and it is not
necessarily the latest `main`.

## Limitations

- **Six sources, five reachable.** TechCrunch, The Verge, Ars Technica, The Next Web,
  SiliconANGLE and The Decoder (the last three added on 2026-12-12). TechCrunch's feed answers the
  Worker with HTTP 403; the circuit breaker backs it off and probes it every 6 hours.
- **Few multi-source events.** About 7 percent of active events have coverage from more than one
  source (167 of 2,358 on 2026-12-12, right after the new sources were added). Matching now looks
  at events from the previous 72 hours, but it only offers Gemini events that share at least two
  content words with the new one, so paraphrased coverage of the same story can still be split.
- **Single-source severity is capped.** An event with one source is shown at most `medium`
  severity until a second source covers it; its stored severity is kept.
- **Title-only relevance filter.** Deals posts, gift guides and trailer-only items are dropped by
  conservative title rules; an unusual headline can be dropped or kept wrongly.
- **Free-tier limits.** Production runs on the Workers Free plan and free D1. Each hourly run
  stops starting new articles at 40 of the 50 allowed outbound requests, at 600 of 1,000 internal
  (D1 and KV) requests, or after 7 minutes, so a large backlog takes several runs to drain. D1
  caps rows read per day; when the cap was exceeded once (2026-10-14), D1-backed endpoints
  returned errors until the daily reset. `/api/v1/health` makes two small D1 reads and answers
  HTTP 503 when D1 is unavailable.
- **Content Security Policy is report-only.** Violations are not blocked yet, and no report
  endpoint collects them.
- **Rate-limit records keep client IP addresses.** `rate_limit_logs` stores the IP address used
  for rate limiting, and older rate-limit records are deleted automatically; the
  [Privacy page](https://frontend.ai-news-intelligence.workers.dev/privacy) says so.
- **The digest setting has no effect.** Settings offers a "Digest Frequency" choice, but the site
  collects no email address and sends no email.
- **Single environment.** There is no separate staging deployment. Local development uses
  emulated D1 and KV.

## Roadmap

- Measure the multi-source share over a few days with the new sources, then tune matching
  (shorter tokens such as "AI" or "EU", verb forms) with real but offline-checked examples.
- Enforce the Content Security Policy after a period in report-only mode with no violations.
- Delete old `rate_limit_logs` rows on a schedule, and remove or implement the digest setting.
- Abort timed-out feed requests with an `AbortSignal`, instead of abandoning them.
- A distinct run status for runs that complete with source warnings.
- Handle a rare concurrent insert of the same article without failing that source's run.

## Repository layout

```
workers/            backend Worker (wrangler.toml, src/, tests/)
frontend/           frontend Worker (wrangler.toml, src/app, src/components, tests/)
d1/schema.sql       full schema for a fresh database
d1/migrations/      numbered changes for existing databases, applied by hand
docs/               architecture, demo guide, release runbook
.github/workflows/  Workers CI and Frontend CI
```
