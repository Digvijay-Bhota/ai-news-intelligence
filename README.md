# AI News Intelligence

An event-centric AI news intelligence product built on Cloudflare's free tier. Every hour it ingests RSS feeds, removes duplicates, enriches articles with Google Gemini, clusters coverage into ongoing events, and synthesizes grounded event briefs—showing what happened, what changed since the previous brief, and where sources agree or disagree.

**Live site:** https://frontend.ai-news-intelligence.workers.dev/  
**Demo video:** https://www.youtube.com/watch?v=UWQba_G2C5M  
**3-minute walkthrough:** [docs/demo-guide.md](docs/demo-guide.md) · **Full architecture:** [docs/architecture.md](docs/architecture.md) · **Release log:** [docs/release-runbook.md](docs/release-runbook.md)

---

## What I built and why

One tech story often shows up on several news sites, each with part of the picture. I built AI News Intelligence to group that coverage into a single **event**, summarise it with Google Gemini, and show what changed and where sources disagree, with links back to the originals. I also built it to practise real system design under tight limits: everything runs on free tiers.

**In numbers:** 6 RSS feeds, checked every hour. **367 articles** published in the 7 days to 31 December 2026 were ingested, about 52 a day.

```mermaid
flowchart LR
  RSS["6 RSS feeds"] -->|hourly cron| ING["Backend Worker: fetch, dedupe, cluster"]
  ING <--> AI["Google Gemini: enrich, match, brief"]
  ING --> DB[("D1 database")]
  ING -->|precomputed lists| KV[("KV cache")]
  API["Backend Worker: signed API"] --> DB
  API --> KV
  USER["Browser"] --> FE["Frontend Worker: Next.js on vinext"]
  FE -->|service binding, HMAC signed| API
```

The two "Backend Worker" boxes are one deployed Worker, doing its scheduled job and its request job. Details: [docs/architecture.md](docs/architecture.md).

---

## Screenshots

Captured from the live public site (`GET` requests only) on `2026-12-14` at `1280x800` (desktop) and `390x844` (mobile):

| Daily AI Briefing (light, desktop) | Top Global Events (light, desktop) |
|---|---|
| ![Daily AI Briefing home page in light theme at 1280 px](docs/screenshots/home-light-desktop.png) | ![Top Global Events page in light theme at 1280 px](docs/screenshots/events-light-desktop.png) |

| Event brief & intelligence (dark, desktop) | For You personalization (light, desktop) |
|---|---|
| ![Event page in dark theme at 1280 px](docs/screenshots/event-dark-desktop.png) | ![For You feed in light theme at 1280 px](docs/screenshots/foryou-light-desktop.png) |

| Home briefing (dark, 390 px mobile) | Event hero (light, 390 px mobile) |
|---|---|
| ![Home page in dark theme at 390 px](docs/screenshots/home-dark-mobile.png) | ![Event page in light theme at 390 px](docs/screenshots/event-light-mobile.png) |

---

## Architecture (in 5 lines)

1. **Hourly ingestion cron (`workers/`):** Runs `0 * * * *` via Cloudflare Workers (`ai-news-intelligence`), fetching RSS feeds through a per-source circuit breaker, decoding entities once, and running batched deduplication against Cloudflare D1.
2. **Grounded AI synthesis:** Google Gemini enriches kept articles, matches them into active 72-hour event clusters, and writes versioned event briefs, narrative deltas, claim comparisons, and community discussion signals with prompt-sandboxing and citation checks.
3. **KV precomputation & hardened API:** Each cron finish precomputes 18 public `/events` views into Workers KV; `/api/v1/*` enforces rate limits, security headers, and HMAC-SHA256 replay protection against D1 `request_logs`.
4. **Frontend BFF Worker (`frontend/`):** A Next.js App Router app built with `vinext` renders pages on Cloudflare Workers and signs `/api/*` requests over an internal Cloudflare service binding (`BACKEND_API`), so browsers never call the backend directly.
5. **Browser-local `/foryou` personalization:** The `/foryou` ranking profile stays in the browser (`localStorage` key `ai_news_foryou_profile_v1` with time-decayed category/source weights plus local Save/Hide state). Save, Hide, and Reset make no API request of their own, though Next.js link-prefetch `GET`s still run; opening a story sends `POST /api/feed/read-event` (`user_event_reads`) tied to the anonymous `ai_news_user_id` cookie set on a reader's first page view when the site-wide follows sync runs after load (page HTML carries no `Set-Cookie`).

---

## Free-tier engineering decisions

Operating a multi-stage AI pipeline and public web app inside Cloudflare Workers Free (`50` external fetches and `1,000` D1/KV subrequests per cron run), free D1 daily row quotas, and free-tier Gemini limits drove the core design:

- **Precomputed `/events` KV cache (`workers/src/utils/events-cache.ts`):** At the end of every hourly run, the pipeline reads active event stats once, derives all `18` sort/freshness/severity payloads with lead images in memory, and writes them to KV (24-hour TTL). Public `/events` traffic hits KV rather than scanning D1.
- **Explicit cron subrequest budget (`workers/src/tasks/run-budget.ts`):** Uses `AsyncLocalStorage` to cap cron runs at `40/50` external fetches and `600/1,000` internal D1/KV operations, stopping cleanly before hitting platform limits and draining backlogs safely across subsequent hours.
- **In-memory read rate limiter (`workers/src/utils/memory-rate-limiter.ts`):** Public and per-user `GET` routes enforce limits per isolate (bounded at `5,000` keys so single-client traffic cannot evict other visitors), removing `rate_limit_logs` D1 writes from read traffic while keeping D1-backed enforcement on writes plus bounded hourly log pruning.
- **Batched D1 dedupe & per-source circuit breaker (`workers/src/tasks/source-breaker.ts`):** Article dedupe runs as chunked `IN` queries (`<= 90` keys, below D1's 100-parameter limit) rather than N+1 queries; failing feeds (such as HTTP 403 responses) open a backoff circuit (`15m` doubling to `6h` after `3` failures). A per-run `AsyncLocalStorage` counter records `d1_queries` on every job row.
- **Flash-Lite model router & post-run telemetry (`workers/src/tasks/model-router.ts`):** Tasks try free-tier Flash-Lite models (`gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`) first, put rate-limited models on a KV cooldown, defer rather than fail when quotas exhaust, allow optional budget-gated escalation only on invalid structured outputs, and flush compact `gemini_attempts` metrics in one post-run batch.
- **Client-side `/foryou` ranking (`frontend/src/lib/foryouRanking.ts`):** Re-ranks the feed locally using a 14-day half-life ranking profile (`16` categories, `40` sources, `100` saved/hidden caps, ~1-in-5 exploratory slots outside top categories). The ranking profile stays in the browser—Save, Hide, and Reset send no API calls of their own (link-prefetch `GET`s still happen)—while opening a story records `user_event_reads` (`POST /api/feed/read-event`). Page HTML carries no `Set-Cookie`; the anonymous `ai_news_user_id` HTTP-only cookie is set on a reader's first page view when the site-wide follows sync runs after load.

---

## How releases ship

Every change lands via small, single-scope pull requests and follows [docs/release-runbook.md](docs/release-runbook.md):

1. **Automated CI verification (`.github/workflows/`):**
   - **Workers CI:** Runs `tsc --noEmit` and `@cloudflare/vitest-pool-workers` against local D1 (`d1/schema.sql`), plus a harness check guaranteeing every discovered test file actually executed and never wrote to the real request ledger.
   - **Frontend CI:** Runs ESLint, `tsc --noEmit`, Vitest node + jsdom UI suites, `vinext` production build, and `frontend/scripts/validate-build-assets.mjs` (checking output bundles, self-hosted fonts, and zero local path leaks).
2. **Independent PR review & clean deploy:** Reviewed PRs merge to `main`, and releases deploy outside the `:55–:05` hourly cron boundary using Wrangler from a clean, locked worktree pinned to the exact CI-passing commit—never passing `--env` (which would create a duplicate Worker against production D1/KV).
3. **Rollback prep & post-deploy checks:** Each release captures a read-only D1 Time Travel bookmark and prior Worker version IDs beforehand, applies numbered migrations (`d1/migrations/`) manually before code, deploys backend (`ai-news-intelligence`) then `frontend`, verifies `200` + `Set-Cookie` behavior, confirms the next hourly cron writes `18/18` `events_cache` shapes with expected `d1_queries`, verifies live routes in headless Chromium, and appends a full verification entry to [docs/release-runbook.md](docs/release-runbook.md).

---

## Run and test locally

Requirements: Node.js (`20+` / `22` recommended for frontend `vinext`) and npm. Local secrets belong in untracked `.dev.vars` files (`HMAC_SECRET` in both Workers; `GEMINI_API_KEY` in `workers/`). Never add `--remote` during local development.

```bash
# Backend Worker (workers/)
cd workers
npm ci
npx wrangler d1 execute ai-news-db --local --file=../d1/schema.sql
npm run typecheck
npm test                # Vitest in Workers runtime with local D1
npm run dev

# Frontend Worker (frontend/)
cd frontend
npm ci
npm run lint
npm run typecheck
npm test                # node unit tests (*.test.ts)
npm run test:ui         # jsdom UI tests (*.test.tsx)
npm run build           # vinext build + asset guard
```

## Current scope & limitations

- **Sources & clustering:** Tracks 6 configured feeds (with per-source backoff when a feed such as TechCrunch answers HTTP 403); single-source events are capped at `medium` display severity until corroborated by another outlet.
- **No email delivery yet:** The site collects no email addresses and sends no emails (`/settings` hides digest controls and `/privacy` guarantees zero email collection).
- **Single production environment:** Local development uses emulated D1/KV; there is no separate cloud staging deployment yet.
- **CSP in report-only mode:** Content Security Policy headers currently run in report-only mode while other security headers (`HSTS`, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`) enforce on both Workers.

## Repository layout

```text
workers/            Backend Worker (wrangler.toml, src/, tests/)
frontend/           Frontend Worker (wrangler.toml, src/, tests/, scripts/)
d1/                 D1 schema.sql and manual numbered migrations/
docs/               Architecture, demo guide, release runbook, screenshots/
.github/workflows/  Workers CI and Frontend CI
```
