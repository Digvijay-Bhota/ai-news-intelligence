# Release runbook

How to release `main` to production safely. This is a checklist of what must be true
before a deploy is authorized. It is **not** a statement that production is ready.

> **Every command marked "writes" changes production.** Run it only with explicit approval for
> that release. Commands marked "read-only" do not change production.

## What is deployed

| Piece | Cloudflare resource | Configuration | Deployed with |
|---|---|---|---|
| Backend API + hourly ingestion cron | Worker `ai-news-intelligence` | `workers/wrangler.toml` (top-level config only, no `[env.*]`) | `cd workers && npx wrangler deploy` |
| Frontend (vinext / Next.js App Router) | Worker `frontend` | `frontend/wrangler.toml`; the build writes `frontend/.wrangler/deploy/config.json`, which points Wrangler at the generated `frontend/dist/server/wrangler.json` | `cd frontend && npm run build && npx wrangler deploy` |
| Database | D1 `ai-news-db`, id `f174571c-041a-47aa-b59b-78e67b8fe176`, binding `DB` | `workers/wrangler.toml` | migrations applied by hand (see below) |
| Cache | KV namespace id `aa49bafbadca4a8196c164d92fb883e1`, binding `CACHE` | `workers/wrangler.toml` | — |

The frontend reaches the backend only through the service binding `BACKEND_API` →
`ai-news-intelligence`, so the backend must be deployed (and migrated) before a frontend that
depends on its changes.

**Secrets** (set with `npx wrangler secret put <NAME>` from the Worker's directory; values never
go in Git, docs, logs or PRs):

| Worker | Secret names (verified with `wrangler secret list`, 2026-10-14) |
|---|---|
| `ai-news-intelligence` | `GEMINI_API_KEY`, `HMAC_SECRET` |
| `frontend` | `HMAC_SECRET` (must match the backend's) |

Optional backend variables, unset by default: `GEMINI_MODEL_ROUTES`, `GEMINI_ESCALATION_ENABLED`,
`GEMINI_ESCALATION_DAILY_LIMIT` (`workers/src/types.ts`). With them unset, Gemini quality
escalation stays off. All other backend variables are in `[vars]` of `workers/wrangler.toml`.

### Never deploy with `--env`

`workers/wrangler.toml` defines no named environments. `--env <name>` only warns, then deploys a
**second** Worker `ai-news-intelligence-<name>` bound to the production D1 and KV, with the same
hourly cron. Deploy the top-level configuration only.

## Migrations: how this project applies them

Schema changes live in `d1/migrations/NNNN_*.sql` (0001–0017) and are applied **by hand** with
`wrangler d1 execute --file`. `workers/wrangler.toml` sets no `migrations_dir`, and the project
does not use Wrangler's migration tracking.

So `wrangler d1 migrations list` **cannot** tell you which of these files production has. The only
reliable check is to inspect the production schema for each migration's effect.

Read-only checks for recent migrations:

| Migration | Effect | Read-only check (writes nothing) | Re-runnable? |
|---|---|---|---|
| `0013_gemini_escalation_budget.sql` | creates table `gemini_escalation_budget` | `npx wrangler d1 execute ai-news-db --remote --command "SELECT name FROM sqlite_master WHERE type='table' AND name='gemini_escalation_budget';"` | yes (`CREATE TABLE IF NOT EXISTS`) |
| `0014_article_image_metadata.sql` | adds `articles_raw.image_url` and `articles_raw.image_credit` | `npx wrangler d1 execute ai-news-db --remote --command "PRAGMA table_info(articles_raw);"` | **no**: `ALTER TABLE ADD COLUMN` fails with `duplicate column name` the second time |
| `0015_article_events_event_id_index.sql` | creates index `idx_article_events_event_id` on `article_events(event_id)` | `npx wrangler d1 execute ai-news-db --remote --command "SELECT name, sql FROM sqlite_master WHERE type='index' AND name='idx_article_events_event_id';"` | yes (`CREATE INDEX IF NOT EXISTS`) |
| `0016_gemini_attempts.sql` | creates table `gemini_attempts` and index `idx_gemini_attempts_day` | `npx wrangler d1 execute ai-news-db --remote --command "SELECT type, name FROM sqlite_master WHERE name IN ('gemini_attempts','idx_gemini_attempts_day');"` (expect both rows) | yes (`IF NOT EXISTS`) |
| `0017_seed_additional_sources.sql` | adds sources `The Next Web`, `SiliconANGLE` and `The Decoder` (active, with feed URLs) | `npx wrangler d1 execute ai-news-db --remote --command "SELECT id, name, feed_url, active FROM sources ORDER BY id;"` (expect the three names after applying, none before) | yes (`INSERT OR IGNORE` on the unique `name`) |

Run these from `workers/`, where `wrangler.toml` is. `ai-news-db` resolves to the
`database_id` above through that file.

### Migration 0017: three more sources

Apply it **after** the backend that contains the per-run subrequest budget and the per-source
cap on new articles (`workers/src/tasks/run-budget.ts`, `MAX_NEW_ARTICLES_PER_SOURCE_PER_RUN`
in `fetcher.ts`) is deployed and validated. The new feeds' first fetch lists their whole
backlog; without the cap and the budget, the old backend would store all of it in one run and
process up to 20 articles without a subrequest limit. Apply it between minute 05 and minute 55
UTC, so the next hourly cron is the first to fetch the new feeds.

- **Apply** (writes, owner approval):
  `npx wrangler d1 execute ai-news-db --remote --file=../d1/migrations/0017_seed_additional_sources.sql`
- **Rollback** (writes, owner approval): stop fetching a source with
  `UPDATE sources SET active = 0 WHERE name IN ('The Next Web', 'SiliconANGLE', 'The Decoder');`
  (or name one source). Never delete the rows: stored articles reference them. Re-applying the
  migration does not switch a source back on; set `active = 1` for that.

### Migration 0016: Gemini attempt telemetry

The backend can record one row per Gemini HTTP attempt (task, model, outcome, HTTP status,
error class, latency, token counts) in `gemini_attempts`. It stores no prompt, article text,
model output, API key or error text. Rows are buffered in memory and written **once per cron
run or HTTP request**, after the main work has finished, as one D1 batch that also deletes up
to 1,000 rows older than 30 Pacific days. An invocation without Gemini calls writes nothing.

**Telemetry is off by default.** It runs only when the backend variable
`GEMINI_TELEMETRY_ENABLED` is exactly `"true"`. Unset, empty, `"false"` or any other value means
no capture and no D1 writes. Deploying this code therefore changes nothing until it is enabled.

Rollout, in this order:

1. **Pre-check** (read-only): the 0016 check in the table above returns no rows.
2. **Apply the migration** (writes, separate approval):
   `npx wrangler d1 execute ai-news-db --remote --file=../d1/migrations/0016_gemini_attempts.sql`
3. **Re-check** (read-only): the same command now returns the table and the index.
4. **Deploy the backend with telemetry OFF** (C, step 2). Historical: done in release 2
   (2026-12-11), when `workers/wrangler.toml` did not yet set `GEMINI_TELEMETRY_ENABLED`.
5. **Verify nothing changed** (read-only; historical, release 2), after the next hourly cron: the
   usual backend checks in D pass, and
   `npx wrangler d1 execute ai-news-db --remote --command "SELECT COUNT(*) FROM gemini_attempts;"`
   returns 0.
6. **Enable telemetry: a separate, approved production change.** Add
   `GEMINI_TELEMETRY_ENABLED = "true"` under `[vars]` in `workers/wrangler.toml` through a
   reviewed commit, then redeploy the backend. Do not set it only in the dashboard: this Worker
   has no `keep_vars`, so the next `wrangler deploy` would remove it.
7. **After the next hourly cron**, one small read-only check (replace the date with today's
   Pacific date):
   `npx wrangler d1 execute ai-news-db --remote --command "SELECT outcome, COUNT(*) FROM gemini_attempts WHERE pacific_date='<YYYY-MM-DD>' GROUP BY outcome;"`
   The first cron after enabling may legitimately write 0 rows if it made no Gemini calls; judge
   it by that run's Gemini activity.

- **Enabling, now that 0016 is applied:** `workers/wrangler.toml` sets
  `GEMINI_TELEMETRY_ENABLED = "true"` under `[vars]` (15 vars). Enable = the reviewed `[vars]`
  PR is merged, then the backend is redeployed from the merged commit after the owner's GO
  (never between minute 55 and minute 05 UTC), then the step 7 check after the next hourly cron.
- **Rollback, two ways:**
  - **Remove the var** (unset means off; any value other than `"true"` also means off) in a
    reviewed PR and redeploy from `main`. This keeps any newer code fixes.
  - **`npx wrangler rollback <previous version id>`** (E). This restores that version's code and
    vars together, so it also undoes code shipped with the telemetry deploy. It applies at once
    to new invocations only: one already running finishes on the old version and may still
    flush its rows. The next deploy from `main` turns telemetry back on unless the var has also
    been removed there.

  Either way, ingestion, routing, cooldowns and responses do not depend on telemetry. Rows already
  written stay, and pruning runs only while telemetry is on. The table is additive and inert, so
  leave it in place. Dropping it (`DROP TABLE IF EXISTS gemini_attempts;`, which also drops its
  index) is a separate, explicitly approved write.
- **Enabled before the migration:** the single telemetry write fails, is caught, and logs
  `{"event":"gemini_telemetry_write_failed","rows":N}`. Nothing else is affected.
- **Write budget (free tier: 100k rows written per day), when enabled:** each attempt row costs 2
  written rows (table and index), and each pruned row 2 more. Worst case, with 240 attempts per
  run every hour, is about 5,800 attempts per day: about 11.5k rows written per day, rising to
  about 23k once pruning reaches steady state (from day 31). Gemini daily-quota cooldowns keep
  the real number well below this. Retention changes how many rows are stored, not how many are
  written per day: at steady state about 30 days of attempts are kept, up to about 175k rows in
  the worst case (about 30k at a typical 1,000 attempts per day).

## A. Pre-deployment checks (all must pass)

1. **Source.** Record the `main` SHA being released:
   `git ls-remote https://github.com/Digvijay-Bhota/ai-news-intelligence refs/heads/main`.
   Check out that exact commit. The working tree must be clean.
2. **CI.** **Frontend CI** and **Workers CI** passed on that exact commit (GitHub Actions).
3. **Authentication.** Read-only: `npx wrangler whoami` shows the account that owns the Workers above.
4. **Targets.** `workers/wrangler.toml` still names Worker `ai-news-intelligence`, D1
   `ai-news-db` / `f174571c-041a-47aa-b59b-78e67b8fe176`, and has no `[env.*]` sections. In
   `frontend/wrangler.toml`, `BACKEND_API` targets `ai-news-intelligence`.
5. **Secrets.** Read-only, names only: `npx wrangler secret list --name ai-news-intelligence` and
   `npx wrangler secret list --name frontend` list the secrets in the table above.
6. **Current versions.** Read-only: `npx wrangler deployments list --name ai-news-intelligence` and
   `npx wrangler deployments list --name frontend`. Record the version IDs now serving 100%.
   These are your rollback targets.
7. **Database state.** Run every read-only check in [Migrations](#migrations-how-this-project-applies-them)
   for each migration added since the backend version being replaced, and record the results.
8. **Database recovery point.** Read-only:
   `npx wrangler d1 time-travel info ai-news-db --timestamp <now, RFC3339>`.
   Record the bookmark it returns. It is the point you would restore to.
9. **Local validation** of the release commit:
   - `cd workers && npm ci && npm run typecheck && npm test`
   - `cd frontend && npm ci && npm run lint && npm run typecheck && npm test && npm run test:ui && npm run build`

## B. Migration procedure (writes)

Only for migrations the read-only checks show are **missing**, approved for this release, in
numeric order:

1. Re-run the read-only check for the migration. Its effect must be fully absent. If it is
   partially present (for 0014: only one of the two columns), **stop** and investigate.
2. Read the SQL file and confirm what it does. Applying it is a separate approval.
3. Apply it once:
   `npx wrangler d1 execute ai-news-db --remote --file=../d1/migrations/<file>.sql` (writes)
4. Re-run the read-only check. The effect must now be present.

**Stop** without deploying if any migration's state is unknown, partial, or inconsistent with the
code being released.

Fresh databases are different: `d1/schema.sql` already contains every migration, so do not apply
migrations on top of it. The per-migration notes in the README (for example *Migration 0014*)
take precedence over this summary.

## C. Deployment order

1. Approved migrations (B), each verified.
2. **Backend** (writes): `cd workers && npx wrangler deploy`. Record the "Current Version ID" it prints.
3. Validate the backend (D, backend checks). If they fail, roll back the backend (E) before going on.
4. **Frontend** (writes): `cd frontend && npm run build && npx wrangler deploy`. Record the version ID.
5. Validate the frontend and its calls to the backend (D, frontend checks).
6. Record the release: `main` SHA, both version IDs, migrations applied, check results.
   Wrangler 3 `deploy` has no `--tag`/`--message`, and `VERSION` in `wrangler.toml` is not bumped
   per release, so this record is the only commit-to-version mapping.

## D. Smoke checks

Use the Workers' public URLs from the Cloudflare dashboard (they are not stored in this
repository). Read-only unless stated.

**Backend**

- `GET <backend-url>/api/v1/health` returns HTTP 200 with `status: "healthy"`. It makes two small
  D1 reads (the latest completed pipeline run and the active sources' health rows; about 13 rows)
  and returns HTTP 503 with `status: "degraded"` and `degraded_reasons` when:
  - `pipeline_stale`: no pipeline run has completed in the last 3 hours;
  - `all_sources_breaker_open`: every active source's circuit breaker is open;
  - `no_active_sources`: no active source has a feed URL;
  - `database_unavailable`: D1 could not be read (for example, the daily read limit was reached).

  It reports only counts and timestamps (`pipeline.last_success_at`, `sources.active`,
  `sources.healthy`, `sources.breaker_open`) and the deployed version (`deployment.version_id` and
  `deployment.deployed_at`, which match `wrangler deployments list`); no source names, URLs or
  error text. Right after a deploy, a 200 shows the new version is serving and the last run is
  recent; it does not prove the next cron will succeed.
- `npx wrangler tail ai-news-intelligence --format pretty` during the next hourly cron
  (`0 * * * *`): no insert errors. After 0014, an error naming `image_url`/`image_credit` means
  the migration is missing.
- After that cron, read-only:
  - `npx wrangler d1 execute ai-news-db --remote --command "SELECT status, COUNT(*) FROM source_health GROUP BY status;"`.
    Sources should not newly become `down`.
  - `npx wrangler d1 execute ai-news-db --remote --command "SELECT MAX(created_at) FROM articles_raw;"`
    should advance.

**Frontend** (each page loads with data, without an error message):

| Check | Route |
|---|---|
| Daily Briefing homepage, with the Feed and feed filters below it | `/` |
| Topics list, then one topic page | `/topics`, `/topics/<slug>` |
| Events: load, change Freshness/Severity/Ranking filters, Reset Filters | `/events` |
| Event detail with Community discussion (posts load; Load More if shown) | `/events/<hash>` |
| Article detail with Key Entities | `/article/<id>` |
| For You (feed or catch-up view) | `/foryou` |
| Settings (preferences and community profile load) | `/settings` |
| Saved articles | `/saved` |

Data on these pages comes through the backend binding. A page that loads but shows its error
state points at the backend, `HMAC_SECRET` mismatch, or schema.

**External uptime monitor (set up by the owner)**

The owner points a free external monitor at the health URL, so a degraded state sends them an
email. Nothing in this repository creates or changes the monitor. For example, with UptimeRobot's
free plan:

1. Create a monitor of type **HTTP(s)** for `<backend-url>/api/v1/health`, method `GET`.
2. Set the interval to 5 minutes or longer. Each check reads about 13 D1 rows and writes one
   rate-limit row, so 5-minute checks use about 4,000 of the 5 million rows read per day.
3. Leave the expected status at "2xx": HTTP 503 (degraded) and network errors both count as down.
   Optionally add a keyword check for `"status":"healthy"`.
4. Add the owner's email as the alert contact. Allow one or two failed checks before alerting if
   short D1 hiccups cause noise.

When an alert arrives, open the health URL: `degraded_reasons` says which check failed. For
`pipeline_stale`, look at the latest rows in `pipeline_jobs` (read-only); for
`all_sources_breaker_open`, at `source_health`; for `database_unavailable`, at the D1 metrics in
the Cloudflare dashboard (daily read limit). Do not roll back or change data because of an alert
without the owner's approval.

## E. Rollback and recovery

**Worker code.** Each deploy creates a version; rollback redeploys an earlier one (writes):

```bash
npx wrangler deployments list --name <worker>                         # read-only: find the previous version ID
npx wrangler rollback <version-id> --name <worker> -m "<reason>"      # writes
npx wrangler deployments list --name <worker>                         # read-only: confirm it serves 100%
```

Roll back the frontend and backend independently, newest first.

**Database.** Rolling back a Worker does **not** roll back D1. Migrations stay applied.

- Additive migrations (new nullable columns, new tables, like 0013 and 0014) are compatible with
  the previous Worker. The README documents this for 0014. Leave them in place.
- To return D1 to an earlier point: `npx wrangler d1 time-travel restore ai-news-db --bookmark <bookmark>`
  (writes). This **discards all writes since that point**, including ingested articles, community
  posts, follows and votes. It is a last resort and requires a reviewed recovery plan.
- If a migration is **not** backward compatible (drops or renames something the running code uses),
  **stop**. Do not deploy until a reviewed recovery plan exists.

## F. Go / no-go

**No-go** if any of these is true:

- The D1 state of any migration the release depends on is unknown, partial, or inconsistent.
- A required migration is missing and not approved for this release.
- Any target differs from this document (Worker names, `database_id`, `--env` used).
- Frontend CI or Workers CI is failing or missing for the release commit.
- A required secret is missing (names above), or `BACKEND_API` does not target the backend.
- The previous version IDs or the D1 bookmark were not recorded.
- A migration is not backward compatible and there is no reviewed recovery plan.

**Go** only when every check in A passes, the migration plan in B is approved, and someone is
available to run D and E.

## Release record

### 2026-10-14 — release of `92fbd1068eec87eb84c25346b2015ebac55dbb26`

Approved by the repository owner; performed with Wrangler 3.114.17 from a clean, locked worktree
at that commit. Frontend CI and Workers CI passed on the exact commit. Times are UTC.

**Pre-release production state** (read-only checks before any write):

- Backend served `613a3ea9-d5de-427d-a224-017a7e514d33` (deployed 2026-10-10 20:00); frontend
  served `bfb3b13f-a36d-4845-bdd5-11e554c727e8` (deployed 2026-09-15 17:00). Neither records a
  source commit.
- D1: migrations 0001–0011 present (every object they create exists; their added columns exist).
  **0012 not applied** (TechCrunch and The Verge had no feed URL and were `unconfigured`, so only
  Ars Technica was ingesting), **0013 not applied** (no `gemini_escalation_budget`), **0014 not
  applied** (neither image column; not partial).
- D1 recovery bookmark captured at 10:50:24, immediately before the first write:
  `0000052a-0000000a-00005104-403332aa8a3b586af104a60d7cc5bb9c` (not used).

**Changes** (each checked immediately before and after):

| Step | Time | Before | After |
|---|---|---|---|
| Migration 0012 | 10:50 | both feed URLs `NULL` | `https://techcrunch.com/feed/`, `https://www.theverge.com/rss/index.xml`; Ars Technica unchanged |
| Migration 0013 | 10:51 | table absent | `gemini_escalation_budget` with PK `(bucket_date, model)`, `reserved_count` default 0, `updated_at` default `unixepoch()` |
| Migration 0014 | 10:51 | 13 columns, 0 of 2 image columns | `image_url` and `image_credit` present, nullable `TEXT`, no default |
| Backend deploy | 10:52 | `613a3ea9…` | `720f79d8-bc35-49e2-8e22-bf865546f635` (100%) |
| Frontend deploy | 11:07 | `bfb3b13f…` | `d87005b1-de7a-4014-bb1e-210d5f1f7d2c` (100%) |

Rollback targets if needed: backend `613a3ea9-d5de-427d-a224-017a7e514d33`, frontend
`bfb3b13f-a36d-4845-bdd5-11e554c727e8` (see E). The three migrations are additive and stay.

**Verification after the release:**

- Backend `/api/v1/health` healthy. Between the backend and frontend deploys, the previously
  deployed frontend worked against the new backend: the 12 signed `/api/*` routes tested through it
  returned 200.
- 11:00 cron: outcome `ok`, no exceptions, no errors mentioning `image_url`/`image_credit`.
  `articles_raw` grew from 453 to 483 (TechCrunch 20, The Verge 10); all three sources
  `healthy`; a new event brief at 11:06. The Verge's new articles carry `image_url` (its image
  host is allow-listed); TechCrunch's do not (not allow-listed).
- 12:00 cron: outcome `ok`, no exceptions. `articles_raw` grew from 483 to 486 (TechCrunch 1,
  The Verge 2); all three sources configured and `healthy`; 4 new event briefs (latest 12:03).
- Frontend: all routes in D returned 200; 14 data routes returned `success: true`. A headless
  Chromium session (read-only: every non-GET `/api/*` request blocked) exercised the Daily
  Briefing, Feed with Load more, topic/source/search filters and Clear All, Topics and a topic page,
  Events with Freshness/Severity/Ranking filters and Reset Filters, event detail with Community
  discussion, article detail with Key Entities, For You, Settings (not submitted) and Saved.

**Open items after this release** (none blocks it):

- Community "Load More" was not exercised live: no event has more than 50 posts. It is covered by
  `frontend/tests/community-discussion.test.tsx`.
- Index `idx_article_events_event_id` is in `d1/schema.sql` but no migration creates it, so
  production lacks it. Lookups of `article_events` by `event_id` scan the table (255 rows on
  2026-10-14).
- Table `rate_limit_logs_backup` exists in production only, apparently a manual copy of
  `rate_limit_logs` (its untyped columns match `CREATE TABLE … AS SELECT`): 4,657 rows, window
  2026-08-30 to 2026-09-18, used by no code, with IP-address-like identifiers. Its origin is
  unrecorded; keep or remove it as a separate, reviewed decision.
- Community listings inner-join `user_profiles` (`workers/src/community.ts`; the join was added
  on 2026-09-13 and this release does not change the file), so posts whose author has no profile
  are not shown: 3 of the 7 posts in production. Pre-existing; not caused by this release.
- Wrangler's `d1_migrations` table records only 0005 and 0007; do not use `d1 migrations list`.

### 2026-10-15 — release of `5362d67d4263aef4d2a565db1fc2c523cb97fa05`

Released the pipeline-run summary and stale-job recovery feature from PR #34. Workers CI and
Frontend CI passed on the exact commit. Deployed with Wrangler 3.114.17 from a clean, locked
release worktree at the exact commit. Times are UTC.

**Source and pre-release state** (read-only unless noted):

- Commit `5362d67d4263aef4d2a565db1fc2c523cb97fa05`, parent
  `95eb93a6edabf247e832bbbc84a0a4a7d14cf983`; commit tree `93f6b0c`, identical to reviewed PR head
  `90f2a360dad7821256300bd31eb70779c50836be`. No `Co-Authored-By` trailer.
- Workers CI and Frontend CI passed on the merge commit. Local validation passed: Workers
  typecheck, 51 test files / 776 tests, ledger 4 files / 64 tests; frontend lint, typecheck,
  5 test files / 66 tests, UI 10 test files / 94 tests, and production build. Lint reported one
  existing `<img>` warning in `SourceChip.tsx`; frontend code was unchanged.
- Before deploy, backend served `2ff3ff88-ad22-4dfe-bda3-689f669ffcac` and frontend served
  `d87005b1-de7a-4014-bb1e-210d5f1f7d2c`, each at 100%.
- The live frontend was not redeployed: its source matched commit `92fbd106`, the code associated
  with deployed frontend version `d87005b1-de7a-4014-bb1e-210d5f1f7d2c`.
- Required secret names were present (values not read). Production D1 contained
  `gemini_escalation_budget`, `articles_raw.image_url`, `articles_raw.image_credit`,
  `idx_pipeline_jobs_status`, and `idx_article_events_event_id`. The recovery query plan used
  `idx_pipeline_jobs_status`.
- D1 recovery bookmark captured at 12:26:04Z, before deployment:
  `00000556-00000096-00005105-f881ac29fb9b8b73e3f29a35724f63a2` (not restored).
- No migration was applied in this release. Migration 0015 and its index were already present in
  production.

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 12:48:53 | `2ff3ff88-ad22-4dfe-bda3-689f669ffcac` | `54f4d8da-71ff-4bf3-ab4c-26ba417970b3` (100%) |
| Frontend deploy | — | `d87005b1-de7a-4014-bb1e-210d5f1f7d2c` | Not redeployed; frontend code unchanged |

Deployment used the top-level Worker configuration, with no `--env` and no migrations. Rollback
targets are backend `2ff3ff88-ad22-4dfe-bda3-689f669ffcac` and frontend
`d87005b1-de7a-4014-bb1e-210d5f1f7d2c`. Rolling back the Worker does not reverse the stale-job
status updates described below.

**Verification after deployment**:

- Backend version `54f4d8da-71ff-4bf3-ab4c-26ba417970b3` served 100% of traffic at the final
  check. `GET /api/v1/health` returned HTTP 200 / healthy on four consecutive checks (three
  immediate and one after the cron).
- Runtime tail covered 12:50–13:14Z and captured the scheduled run. No runtime exceptions, error
  logs, or warning logs were observed. The tail disconnected before its own timeout after the cron
  had finished.
- All 18 frontend smoke checks passed against the existing frontend and newly deployed backend.
  The browser test blocked non-GET `/api/*` requests. Checks covered the briefing/feed, topics,
  events and filters, event detail and community, article detail and Key Entities, For You,
  Settings, and Saved. All 7 production community posts rendered, including 3 labelled
  “Anonymous reader”; no page errors were observed. The first script timed out on three checks
  due to assumptions in the script; follow-up checks corrected those assumptions and passed.
- The first post-deploy scheduled cron was job `4471` at 13:00Z. It ran from 13:00:09Z to
  13:01:10Z, completed with outcome `ok`, no `error_message`, and `failed_stage: null`. The
  version-1 summary was persisted to `pipeline_jobs.result`.
- **Stale-job recovery:** `stale_jobs_recovered: 3243`, matching the exact pre-deploy eligibility
  count. Pipeline-run jobs 41–4457 were marked failed with `completed_at` 13:00:09Z and the
  recovery reason. Their `result` remained null because no historic summary was available. The
  table then held 1,228 completed and 3,243 failed jobs, with none running.
- All three sources were healthy:

  | Source | Parsed | Inserted |
  |---|---:|---:|
  | Ars Technica | 20 | 0 |
  | TechCrunch | 20 | 0 |
  | The Verge | 10 | 2 |

- Processing: 2 attempted, 2 succeeded; retries: none attempted; stale articles recovered: 0.
  Brief generation covered 5 events, generated 3 briefs, and recorded 0 failed, deferred, or
  in-progress briefs. Three completed event briefs were confirmed since the cron. Two articles
  were inserted; the newest was created at 13:00:10Z.
- Per-run D1 read cost was not measured. Post-cron read-only verification used about 8.4k rows
  read and wrote nothing.

**Follow-up**:

- Verify the next scheduled hourly run; it should report `stale_jobs_recovered: 0` if no
  additional eligible stale runs accumulate.
- Per-run D1 read accounting is not implemented; investigate separately if needed.
- No D1 Time Travel restore or rollback was required.

### 2026-12-11 — release of `11de28f37f1a3eab83e44627d3cf0283f1a6d606`

Released "preserve last successful Daily Briefing" from PR #39. On the push to `main` for this
commit, the Workers CI run failed once with the known vitest-pool-workers "fetch failed / other
side closed" runner flake (a test file was silently dropped) and passed on rerun (52 files, 786
tests); Frontend CI passed. Deployed manually with Wrangler 3.114.17 from a worktree pinned to
the exact commit. Times are UTC.

**Source and pre-release state**:

- Commit `11de28f37f1a3eab83e44627d3cf0283f1a6d606` (PR #39).
- Before deploy, backend served `54f4d8da-71ff-4bf3-ab4c-26ba417970b3` and frontend served
  `f9633756-e3d8-4568-b2e2-0d61a2982aae`.
- D1 recovery bookmark captured at 2026-12-11T09:38:09Z, before deployment:
  `00000b51-0000000a-0000513e-633e43a9e41aa858af5e4f232c3236d5` (not restored).
- No schema changes and no migration in this release.

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 09:40:37 | `54f4d8da-71ff-4bf3-ab4c-26ba417970b3` | `ead53f80-98b5-416c-b397-d3c714ac59a2` (100%) |
| Frontend deploy | 09:41:48 | `f9633756-e3d8-4568-b2e2-0d61a2982aae` | `d9c20ce6-5a3a-4c76-afe7-3b9440673fff` (100%) |

Rollback targets are backend `54f4d8da-71ff-4bf3-ab4c-26ba417970b3` and frontend
`f9633756-e3d8-4568-b2e2-0d61a2982aae` (see E).

**Verification after deployment** (read-only, from 10:02):

- `wrangler deployments list`: the last backend deployment is
  `ead53f80-98b5-416c-b397-d3c714ac59a2` at 100%, and the last frontend deployment is
  `d9c20ce6-5a3a-4c76-afe7-3b9440673fff` at 100%.
- The first scheduled run on the new backend was job `5855` (previous run `5854` at 09:00). It
  ran from 10:00:07Z to 10:00:24Z with status `completed`, no `error_message`, and
  `failed_stage: null`. Sources: Ars Technica healthy (parsed 20, inserted 0), The Verge healthy
  (parsed 10, inserted 1), TechCrunch down (`Forbidden`, a known pre-existing condition).
  Processing: 1 attempted, 1 succeeded. Briefs: 5 events, 1 generated, 0 failed, deferred or in
  progress.
- Fallback query (events whose newest brief is not completed but which have an older completed
  brief): 0 rows, so the last-known-good fallback was not exercised against production data.
- Public GET checks: backend `GET /api/v1/health` returned HTTP 200 / healthy (`GET /health` is
  not a route and returns 404). Frontend `/`, `/events` and one `/events/<hash>` page returned
  HTTP 200. The home page renders the Daily AI Briefing heading; its stories load client-side.
  The event page rendered the event's title, summary and coverage details. The backend event
  response for the same event served its completed version-1 brief (written by job `5855`) with
  `brief_metadata` and a `latest_attempt` field.
- Verification read about 2.3k D1 rows and wrote nothing.

**Not deployed and still pending** after this release:

- PR #40 (ground stored briefs on their own article IDs; also reports `updated_at` as
  `generated_at`, which production still reports as the brief row's `created_at`).
- PR #41 (remove brief-stage table existence checks in the orchestrator).

**Merged to `main` after this release**:

- PR #43 merged to `main` as `1018a0514a77bfb861b226faa0f34197df28f146` (CI-only: Workers tests
  run in batches of 2 files, with a guard step that fails if a discovered test file did not
  execute); nothing to deploy.
- PR #42 (Gemini attempt telemetry) merged to `main` as
  `3a053b4563d6dbf5767b8e6492079529ae6e5a54`; migration 0016 NOT applied; telemetry OFF by
  default; nothing deployed.

**Observations**:

- Frontend Wrangler commands print harmless "unexpected fields" warnings from the generated
  configuration.
- The real backend health route is `/api/v1/health`; `/health` returns 404.
- Known pre-existing conditions, not caused by this release: TechCrunch fetches fail with
  `Forbidden`; the briefs stage often generates 0 briefs (it generated 1 in job `5855`); a
  `completed` run status can mask failures inside individual stages.
- No D1 Time Travel restore or rollback was required.

### 2026-12-11 — release of `8c896c882b6c00d203572f263c6a8642ce09e221` (release 2)

Released PRs #40, #41 and #42 (telemetry code, telemetry OFF) with migration 0016. Workers CI and
Frontend CI passed on the exact commit (push to `main`; Workers: 53 files / 815 tests, ledger
4 files / 64 tests, every discovered test file executed). Deployed manually with Wrangler
3.114.17 from a clean, locked worktree pinned to the exact commit. Times are UTC.

**Source and pre-release state** (read-only unless noted):

- Commit `8c896c882b6c00d203572f263c6a8642ce09e221`. PRs merged to `main` since the previous
  release (`11de28f`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #43 | `1018a0514a77bfb861b226faa0f34197df28f146` | CI only: Workers tests in batches of 2 files, with a test-file guard |
  | #42 | `3a053b4563d6dbf5767b8e6492079529ae6e5a54` | Gemini attempt telemetry (`gemini_attempts`, migration 0016), off by default |
  | #44 | `b4229b2a5236fe2bd4121fd0eecb690eec466a98` | Docs only: release record for `11de28f` |
  | #40 | `06c322a0f4a2abf84d50dfd19ca9fbc090db282b` | Ground stored briefs on their own article IDs; `generated_at` reports `updated_at` |
  | #41 | `8c896c882b6c00d203572f263c6a8642ce09e221` | Remove brief-stage table existence checks in the orchestrator |

- Before deploy, backend served `ead53f80-98b5-416c-b397-d3c714ac59a2` and frontend served
  `d9c20ce6-5a3a-4c76-afe7-3b9440673fff`, each at 100%.
- `frontend/` is unchanged between `11de28f` and this commit, so the frontend was not
  redeployed.
- `workers/wrangler.toml` is unchanged since `11de28f`: the same 14 `[vars]`, no
  `GEMINI_TELEMETRY_ENABLED`, no `[env.*]`. `wrangler deploy --dry-run` listed only KV `CACHE`,
  D1 `DB` and those 14 vars. Required secret names were present (values not read).
- Migration 0016 creates only `gemini_attempts` and `idx_gemini_attempts_day` (both
  `IF NOT EXISTS`), identical to `d1/schema.sql`. Read-only pre-check: neither existed.
- Baseline: pipeline jobs `5853`–`5856` (08:00–11:00) all `completed` with no error.
- D1 recovery bookmark captured at 2026-12-11T11:05:22Z, before the migration:
  `00000b58-0000000a-0000513e-36d52c1971372faefcb7687c88ba3746` (not restored).

**Changes and deployment** (scheduled outside minutes 55–05, away from the hourly cron):

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Migration 0016 | 11:05:33 | table and index absent | `gemini_attempts` and `idx_gemini_attempts_day` present; `COUNT(*)` 0 |
| Backend deploy | 11:05:59 | `ead53f80-98b5-416c-b397-d3c714ac59a2` | `f911ec1b-1c4d-4169-8791-4efd1cd9e7b1` (100%) |
| Frontend deploy | — | `d9c20ce6-5a3a-4c76-afe7-3b9440673fff` | Not redeployed; frontend code unchanged |

Deployment used the top-level Worker configuration, with no `--env`. Rollback target is backend
`ead53f80-98b5-416c-b397-d3c714ac59a2` (see E). Migration 0016 is additive and stays in place
on rollback.

**Verification after deployment**:

- `wrangler deployments list`: `f911ec1b-1c4d-4169-8791-4efd1cd9e7b1` at 100%.
  `GET /api/v1/health` returned HTTP 200 / healthy.
- One frontend `/events/<hash>` page and the backend `/api/v1/events/<hash>` for the same event
  returned HTTP 200 with `brief`, `brief_metadata` and `latest_attempt`. `generated_at` now
  equals the brief row's `updated_at` (PR #40).
- The first scheduled run on the new backend was job `5857`. It ran from 12:00:07Z to 12:00:34Z
  with status `completed`, no `error_message`, and `failed_stage: null`. Sources: Ars Technica
  healthy (parsed 20, inserted 1), The Verge healthy (parsed 10, inserted 0), TechCrunch down
  (`Forbidden`, pre-existing). Processing: 1 attempted, 1 succeeded. Briefs: 5 events, 1
  generated, 0 failed, deferred or in progress. Stale jobs recovered: 0.
- `source_health`: 2 healthy, 1 down (TechCrunch, unchanged). `MAX(articles_raw.created_at)`
  advanced to 12:00:09Z.
- **Telemetry OFF confirmed:** `SELECT COUNT(*) FROM gemini_attempts` returned 0 after job
  `5857`, which made Gemini calls.

**Still pending**:

- Enabling Gemini telemetry: add `GEMINI_TELEMETRY_ENABLED = "true"` under `[vars]` in
  `workers/wrangler.toml` through a reviewed PR, then redeploy (see *Migration 0016* above).

**Observations**:

- Known pre-existing conditions, not caused by this release: TechCrunch fetches fail with
  `Forbidden`; a `completed` run status can mask failures inside individual stages.
- No D1 Time Travel restore or rollback was required.

### 2026-12-11 — release of `32794f39e19566650e21d272976997e71baea104` (release 3)

Released PRs #45 (numeric query-parameter validation) and #46 (HTML entity decoding of article
title and summary at ingest). Backend only: no migration, no frontend change. Workers CI and
Frontend CI passed on the exact commit (push to `main`; Workers: 54 files / 830 tests, ledger
4 files / 64 tests, every discovered test file executed). Deployed manually with Wrangler
3.114.17 from a clean, locked worktree pinned to the exact commit. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `32794f39e19566650e21d272976997e71baea104`. PRs merged to `main` since the previous
  release (`8c896c8`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #47 | `b6d54e2d4c12db28c34b3faf1818245ef0abe1a9` | Docs only: release record for release 2 |
  | #45 | `654c53f8c08ca7c5d75793591b4d2db5b62127ff` | Validate numeric query parameters (`limit`, `offset`, `source_id`, `min_articles`) on public routes; invalid values return JSON 400 before any cache access |
  | #46 | `32794f39e19566650e21d272976997e71baea104` | Decode HTML entities once in article title and summary at ingest (XML text and CDATA); dedupe also checks the hash of the previously parsed title |

- Before deploy, backend served `f911ec1b-1c4d-4169-8791-4efd1cd9e7b1` and frontend served
  `d9c20ce6-5a3a-4c76-afe7-3b9440673fff`, each at 100%.
- `frontend/` and `d1/` are unchanged since `8c896c8`, so the frontend was not redeployed and no
  migration was needed. `workers/wrangler.toml` is unchanged: the same 14 `[vars]`, no
  `GEMINI_TELEMETRY_ENABLED`, no `[env.*]`. `wrangler deploy --dry-run` listed only KV `CACHE`,
  D1 `DB` and those 14 vars.
- Baseline at 12:38: 2,866 `articles_raw` rows (max id 2866), 2,866 `dedup_hashes`, 0 duplicate
  `(source_id, url)` groups, 0 `gemini_attempts`; pipeline jobs `5855`–`5857` all `completed`.
- D1 recovery bookmark captured at 2026-12-11T12:44:33Z, before deployment:
  `00000b5a-00000038-0000513e-81b92423eb33959fd8ac77f722633369` (not restored).

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 12:44:56 | `f911ec1b-1c4d-4169-8791-4efd1cd9e7b1` | `37234753-ea17-4f19-9298-05651aeb588c` (100%) |
| Frontend deploy | — | `d9c20ce6-5a3a-4c76-afe7-3b9440673fff` | Not redeployed; frontend code unchanged |

Deployment used the top-level Worker configuration, with no `--env`. Rollback target is backend
`f911ec1b-1c4d-4169-8791-4efd1cd9e7b1` (see E).

**Verification after deployment**:

- `wrangler deployments list`: `37234753-ea17-4f19-9298-05651aeb588c` at 100%.
  `GET /api/v1/health` returned HTTP 200 / healthy. One frontend `/events/<hash>` page returned
  HTTP 200 with its content.
- Feed validation, through the frontend's signed `/api/feed` proxy (the backend
  `/api/v1/feed` requires HMAC headers and returns 401 to unsigned requests, as before this
  release): `limit=5` returned HTTP 200 with 5 items; `limit=-5` and `limit=abc` returned HTTP 400
  with the backend's `{"success":false,"error":"limit must be a positive integer"}`.
- The first scheduled run on the new backend was job `5858`. It ran from 13:00:08Z to 13:01:05Z
  with status `completed`, no `error_message`, and `failed_stage: null`. Sources: Ars Technica
  healthy (parsed 20, inserted 0), The Verge healthy (parsed 10, inserted 1), TechCrunch down
  (`Forbidden`, pre-existing). Processing: 1 attempted, 1 succeeded. Briefs: 5 events, 1
  generated.
- **No re-inserts:** The Verge's 10 re-parsed items, some with titles stored with numeric
  entities, produced only 1 new row. `articles_raw` and `dedup_hashes` each grew by 1 (to
  2,867), and duplicate `(source_id, url)` groups stayed at 0. The new row's title contains no
  raw entities (its feed title contained none). `gemini_attempts` stayed at 0 (telemetry OFF).

**Still pending**:

- Rows stored before this release keep their encoded titles and summaries (for example 78 The
  Verge titles with `&#8217;`, `&#8216;` or `&#038;`); #46 changes ingest only, with no backfill.
- Enabling Gemini telemetry (see *Migration 0016*).

**Observations**:

- The backend feed route `/api/v1/feed` requires HMAC headers; check it through the frontend's
  `/api/feed` proxy.
- Known pre-existing conditions, not caused by this release: TechCrunch fetches fail with
  `Forbidden`; a `completed` run status can mask failures inside individual stages.
- No D1 Time Travel restore or rollback was required.

### 2026-12-11 — release of `21d03d8f9c2b7fb4be1ee9116757091ae0f2ba2f` (release 5)

Released PRs #49 (HTML entity decoding of article title and summary when serving the API), #50
(strict community cursor validation) and #51 (Gemini attempt telemetry enabled). Backend only:
no migration, no frontend change. Release 4 (`0bc58c5`, PRs #49 and #50) was prepared but never
deployed on its own; its changes shipped here, so its checks are part of this release. Workers
CI and Frontend CI passed on the exact commit (push to `main`; Workers: 57 files / 847 tests,
ledger 4 files / 64 tests, every discovered test file executed). Deployed manually with Wrangler
3.114.17 from a clean, locked worktree pinned to the exact commit. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `21d03d8f9c2b7fb4be1ee9116757091ae0f2ba2f`. PRs merged to `main` since the previous
  release (`32794f3`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #48 | `6efdc5554b4f09ae165f291d45d375a2041c9d27` | Docs only: release record for release 3 |
  | #49 | `d00bebe2dc6472c02003781ed33af7a42ec967a7` | Decode HTML entities once in article `title` and `summary` when serving `/api/v1/feed`, `/api/v1/events/:hash` and `/api/v1/articles/:id`; stored D1 rows unchanged |
  | #50 | `0bc58c5923dc341cffb0acbfd62b018ae3048bfe` | Validate the community cursor (`<created_at>_<id>`); empty, repeated or malformed cursors return JSON 400 |
  | #51 | `21d03d8f9c2b7fb4be1ee9116757091ae0f2ba2f` | `GEMINI_TELEMETRY_ENABLED = "true"` under `[vars]` in `workers/wrangler.toml`; runbook enable and rollback notes |

- Before deploy, backend served `37234753-ea17-4f19-9298-05651aeb588c` and frontend served
  `d9c20ce6-5a3a-4c76-afe7-3b9440673fff`, each at 100%.
- `frontend/` and `d1/` are unchanged since `32794f3`, so the frontend was not redeployed and no
  migration was needed. `workers/wrangler.toml` now has 15 `[vars]`: the previous 14 plus
  `GEMINI_TELEMETRY_ENABLED = "true"`, no `[env.*]`. `wrangler deploy --dry-run` listed only KV
  `CACHE`, D1 `DB` and those 15 vars.
- Baseline at 15:49: 2,872 `articles_raw` rows, 2,872 `dedup_hashes`, 0 duplicate
  `(source_id, url)` groups, 0 `gemini_attempts`, 8,306 `ai_jobs` rows; pipeline jobs
  `5858`–`5860` all `completed` in 57 s, 136 s and 30 s. Job `5861` (16:00, still on the previous
  backend) completed in 93 s and inserted 4 articles (2,876).
- Before deploy, through the frontend proxy: article 2623 and its event returned the stored title
  with raw `&#8217;`; the community listing returned HTTP 200 for `?cursor=abc`.
- D1 recovery bookmark captured at 2026-12-11T16:05:25Z, before deployment:
  `00000b6c-00000000-0000513e-5fe697eb4a09092dc058e910b7b4073b` (not restored).

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 16:05:36 | `37234753-ea17-4f19-9298-05651aeb588c` | `1dc1368e-2b20-47ec-8d2d-87c3a6e4035f` (100%) |
| Frontend deploy | — | `d9c20ce6-5a3a-4c76-afe7-3b9440673fff` | Not redeployed; frontend code unchanged |

The owner's GO arrived at 15:59, inside the minute 55 to minute 05 window, so the deploy waited
until 16:05. Deployment used the top-level Worker configuration, with no `--env`. Rollback target
is backend `37234753-ea17-4f19-9298-05651aeb588c` (see E); rolling back also undoes #49 and #50.
To turn off only telemetry, remove the var in a reviewed PR and redeploy (see *Migration 0016*).

**Verification after deployment**:

- `wrangler deployments list`: `1dc1368e-2b20-47ec-8d2d-87c3a6e4035f` at 100%.
  `GET /api/v1/health` returned HTTP 200. The frontend `/events/<hash>` page returned HTTP 200.
- Feed, through the frontend's signed `/api/feed` proxy: `limit=5` returned HTTP 200 and
  `limit=-5` HTTP 400. The 20 newest feed items contained no raw entities.
- **Read-time decoding (#49):** article 2623 through `/api/articles/2623` and in the event's
  article list returned `Google Meet’s new ‘Capturing’ badge shows a call is being recorded`;
  the D1 row still stores `Google Meet&#8217;s new &#8216;Capturing&#8217; …` (unchanged).
- **Community cursor (#50):** the first page returned HTTP 200; `?cursor=abc` returned HTTP 400
  with `{"success":false,"error":"Invalid cursor format"}` (HTTP 200 before this release).
- The first scheduled run on the new backend was job `5862`. It ran from 17:00:07Z to 17:01:37Z
  (90 s, within the baseline range) with status `completed`, no `error_message`, and
  `failed_stage: null`. Sources: Ars Technica healthy (parsed 20, inserted 2), The Verge healthy
  (parsed 10, inserted 1), TechCrunch down (`Forbidden`, pre-existing). Processing: 3 attempted,
  3 succeeded. Briefs: 5 events, 2 generated, 0 failed.
- `articles_raw` and `dedup_hashes` each grew by 3 (to 2,879), matching the run's inserts;
  duplicate `(source_id, url)` groups stayed at 0.
- **Telemetry (#51):** job `5862` made Gemini calls (7 new `ai_jobs` rows, 3 articles processed,
  2 briefs generated), and `gemini_attempts` grew from 0 to 11 rows, all from that run
  (17:00:19Z–17:01:23Z, Pacific date `2026-12-11`):

  | Task | Model | Outcome | HTTP | Error class | Rows | Latency (ms) |
  |---|---|---|---|---|---|---|
  | `enrichment` | `gemini-3.5-flash-lite` | success | 200 | — | 3 | 1,120–15,235 |
  | `event_match` | `gemini-3.5-flash-lite` | success | 200 | — | 2 | 688–8,340 |
  | `event_brief` | `gemini-3.5-flash-lite` | success | 200 | — | 1 | 2,323 |
  | `event_brief` | `gemini-3.5-flash-lite` | retried | 503 | `server` | 2 | 162–973 |
  | `event_brief` | `gemini-3.1-flash-lite` | success | 200 | — | 1 | 1,166 |
  | `claim_comparison` | `gemini-3.5-flash-lite` | success | 200 | — | 2 | 9,045–10,483 |

  Every task, model, outcome and error class is in its closed set (0 rows outside it), no row
  is an escalation, every `correlation_id` is a 36-character UUID and every `pacific_date` is a
  `YYYY-MM-DD` date. Token counts are filled on all 9 HTTP 200 rows and null on the 2 HTTP 503
  rows (no usage in an error response). The table has no free-text columns. The second brief
  fell back to `gemini-3.1-flash-lite` after two 503s on `gemini-3.5-flash-lite`, which matches
  the 2 briefs generated.

**Still pending**:

- Gemini inputs are not entity-decoded: one stored brief (`event_briefs` id 2244, event 996)
  contains `[&#8230;]` copied from a raw summary into a `claim_context`, which the frontend shows
  literally.
- Rows stored before release 3 keep their encoded text in D1 (about 1,300 rows); #49 decodes
  them when they are served, so no backfill is needed for display.

**Observations**:

- Known pre-existing conditions, not caused by this release: TechCrunch fetches fail with
  `Forbidden`; a `completed` run status can mask failures inside individual stages.
- `ai_jobs.created_at` has no index; counting one run's `ai_jobs` rows reads the whole table
  (about 8k rows). Keep such checks occasional.
- No D1 Time Travel restore or rollback was required.

### 2026-12-12 — release of `6c578c333b65ed68a8da69428695fb72d7f06a42` (release 6)

Released PRs #53 (source circuit breaker and run-health reporting) and #54 (batched dedupe
lookups and a D1 query count per run). Backend only: no migration, no frontend change. Workers
CI and Frontend CI passed on the exact commit (push to `main`). Deployed manually with Wrangler
3.114.17 from a clean, locked worktree pinned to the exact commit. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `6c578c333b65ed68a8da69428695fb72d7f06a42`. PRs merged to `main` since the previous
  release (`21d03d8`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #52 | `876bc196b164b4ba1dcafb9b27d4e5c9634b62c6` | Docs only: release record for release 5 |
  | #53 | `bf0222116ca66c7c2276bbdc20255a3aa47ba110` | Per-source circuit breaker; run results carry `warnings[]` for skipped or failing sources; feed response times recorded in `source_health` |
  | #54 | `6c578c333b65ed68a8da69428695fb72d7f06a42` | Batch the per-item dedupe lookups (IN lists of at most 90); record `d1_queries` per run and log `pipeline_d1_queries` |

- Before deploy, backend served `1dc1368e-2b20-47ec-8d2d-87c3a6e4035f` and frontend served
  `d9c20ce6-5a3a-4c76-afe7-3b9440673fff`, each at 100%.
- `frontend/` and `d1/` are unchanged since `21d03d8`, so the frontend was not redeployed and no
  migration was needed.
- Baseline at 05:06: 2,901 `articles_raw` rows, 2,901 `dedup_hashes`, 0 duplicate groups by
  `external_id`, by hash and by `(source_id, url)`, 104 `gemini_attempts`. Pipeline jobs `5863`
  (18:00 on 2026-12-11) to `5874` (05:00) were all `completed`, in 14 s to 157 s. TechCrunch was
  `down` with 681 consecutive failures (pre-existing `Forbidden`).
- D1 recovery bookmark captured at 2026-12-12T06:06:10Z, before deployment:
  `00000b80-0000000a-0000513f-bc44db63177de534cb87c9b0113e87b1` (not restored).

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 06:06:16 | `1dc1368e-2b20-47ec-8d2d-87c3a6e4035f` | `3274b92b-1a59-4fc1-90d0-4faf5b818be6` (100%) |
| Frontend deploy | — | `d9c20ce6-5a3a-4c76-afe7-3b9440673fff` | Not redeployed; frontend code unchanged |

The first attempt at 05:58 stopped at the minute 55 to minute 05 window check. At 06:05 the
deploy script's live-version check read an empty result; the live version was confirmed by hand
(`1dc1368e…` at 100%) and the script was run once more, and it deployed. No `--env`. Rollback
target is backend `1dc1368e-2b20-47ec-8d2d-87c3a6e4035f` (see E).

**Verification after deployment**:

- `wrangler deployments list`: `3274b92b-1a59-4fc1-90d0-4faf5b818be6` at 100%.
  `GET /api/v1/health` returned HTTP 200. Through the frontend proxy, the feed returned HTTP 200
  and its 40 titles contained no raw entities.
- Job `5875` (06:00) ran on the previous backend and completed in 18 s.
- The first scheduled run on the new backend was job `5876`: 07:00:07Z to 07:00:18Z (11 s),
  status `completed`, `d1_queries` 46. Its `warnings` held one entry: TechCrunch,
  `reason: circuit_open`, 682 consecutive failures, next probe at 12:00:13Z.
- `source_health`: The Verge and Ars Technica `healthy` with `response_time_ms` 12 and 30;
  TechCrunch `down`, not fetched while the circuit is open.
- `articles_raw` and `dedup_hashes` stayed at 2,901 each (no new articles in the run); all three
  duplicate checks stayed at 0. `gemini_attempts` stayed at 104.

**Decisions** (owner): a run with warnings keeps status `completed`, with the details in
`warnings[]`; TechCrunch stays active so the breaker keeps probing it.

### 2026-12-12 — release of `4aea69a072f1132864dff8ee7637f44773dc87af` (release 7)

Released PRs #55 (dark theme tokens) and #57 (Event Intelligence page, `/intelligence`), plus the
docs in #56. Frontend only: nothing in `workers/`, `d1/`, either `wrangler.toml` or the package
files changed, so the backend was not redeployed and no migration was needed. Workers CI and
Frontend CI passed on the exact commit (push to `main`; Workers 59 files / 871 tests, ledger
4 files / 64 tests; frontend build guard 165 files / 14 font faces). Deployed manually with
Wrangler 3.114.17 from a clean, locked worktree pinned to the exact commit. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `4aea69a072f1132864dff8ee7637f44773dc87af`. PRs merged to `main` since the previous
  release (`6c578c3`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #55 | `3a67164aa57c329cf3e2a1e6eeabf389384e1ebc` | Dark theme: semantic colour tokens instead of palette classes, base styles and a visible focus outline |
  | #57 | `351f3b37d7dcf6902cfab39c9615b2282d0ed72d` | New `/intelligence` page: ranked events, multi- versus single-source labelling, at most 8 event-detail requests per load, cached for 5 minutes; "Event Intelligence" nav link |
  | #56 | `4aea69a072f1132864dff8ee7637f44773dc87af` | Docs only: README, `docs/architecture.md`, `docs/demo-guide.md` |

- Before deploy, frontend served `d9c20ce6-5a3a-4c76-afe7-3b9440673fff` and backend served
  `3274b92b-1a59-4fc1-90d0-4faf5b818be6`, each at 100%.
- Local validation of the commit in `frontend/`: lint 0 errors (1 existing warning), typecheck
  clean, `npm test` 8 files / 87 tests, `npm run test:ui` 12 files / 111 tests, build guard
  165 files / 14 font faces. `wrangler deploy --dry-run` listed only the `BACKEND_API` service
  binding to `ai-news-intelligence`.
- Baseline at 07:47, GETs only: `/`, `/events`, an event page, an article page, `/topics`, a topic
  page, `/foryou`, `/saved` and `/settings` returned HTTP 200; `/intelligence` returned 404. The
  `/api/feed`, `/api/events`, `/api/events/<hash>`, `/api/sources` and `/api/topics` proxy routes
  returned `success: true`.
- D1 recovery bookmark captured at 2026-12-12T07:53:25Z, before deployment:
  `00000b8c-000000f6-0000513f-dc30060598a48a5226068e63cf2e5de7` (not restored; this release
  writes nothing to D1).

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | — | `3274b92b-1a59-4fc1-90d0-4faf5b818be6` | Not redeployed; backend code unchanged |
| Frontend deploy | 07:53:38 | `d9c20ce6-5a3a-4c76-afe7-3b9440673fff` | `b80f0415-bd9b-460b-9601-6df546988405` (100%) |

`npm run build` passed the build guard immediately before `npx wrangler deploy` in `frontend/`
(no `--env`). Rollback target is frontend `d9c20ce6-5a3a-4c76-afe7-3b9440673fff` (see E).

**Verification after deployment** (GETs only):

- `wrangler deployments list`: frontend `b80f0415-bd9b-460b-9601-6df546988405` and backend
  `3274b92b-1a59-4fc1-90d0-4faf5b818be6`, each at 100%.
- `GET /api/v1/health` returned HTTP 200. All ten routes above, now including `/intelligence`,
  returned HTTP 200, and the five proxy routes returned `success: true`. Feed titles contained
  no raw entities.
- Playwright, light and dark at 1280 px and 390 px, on `/`, `/intelligence`, `/events` and one
  event page, with any non-GET `/api/*` request blocked: every page HTTP 200, no horizontal
  overflow, no error state, 0 console errors. The page background was `rgb(249, 249, 248)` in
  light and `rgb(15, 15, 16)` in dark. `/intelligence` rendered 50 live events, 1 of them
  multi-source; the others are labelled single-source.

**Observations**:

- A cold visit to `/intelligence` makes up to 9 proxied GETs (the list and 8 event details). The
  backend's event-detail handler queries D1 for the article list on every call even when its KV
  entry is warm. Watch D1 rows read per day on the free tier.
- Review follow-ups (backlog): the nav has both "Intelligence" and "Event Intelligence"; the
  `/intelligence` stat tiles mix the global summary with counts over the 50 listed events; the
  `/foryou` and `/saved` pages have no `<h1>`; source favicons are loaded from `www.google.com`.
- No D1 Time Travel restore or rollback was required.

### 2026-12-12 — release of `e8dd950d758fb75a232d2cd4c643aaec68f52bf3` (release 8)

Released PRs #60 (three new sources, per-source cap and per-run subrequest budget), #61 (event
matching candidates) and #62 (single-source severity cap, categories, relevance filter), plus
migration 0017. Backend only: no frontend change. Workers CI (62/62 test files, 962 tests;
ledger 4/64) and Frontend CI passed on the exact commit (push to `main`). Deployed manually with
Wrangler 3.114.17 from a clean, locked worktree pinned to the exact commit. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `e8dd950d758fb75a232d2cd4c643aaec68f52bf3`. PRs merged to `main` since the previous
  backend release (`6c578c3`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #55, #57, #56 | — | Released as release 7 (frontend and docs) |
  | #59 | `cd876d530af9195f512ace583628f0abb25fecf1` | Docs only: records for releases 6 and 7 |
  | #58 | `48ae77441544dc4c87d6da687e29748f84746c76` | Docs only: README screenshots |
  | #60 | `227df9e96bffd90d6ebc22188d8ed5dd0a557886` | Migration 0017 seeds The Next Web, SiliconANGLE and The Decoder; at most 15 new articles per source per run (`held_back`); per-run budget of 40 external and 600 internal subrequests; no article starts after 420 s and no brief event after 600 s; `subrequests` in the run result |
  | #61 | `d3fc5e72272e8d9edee3b859496367b3086a6ce7` | Match candidates: active events with an article in the 72 h before the new article, narrowed by word overlap to at most 8; no `event_match` request when none passes |
  | #62 | `e8dd950d758fb75a232d2cd4c643aaec68f52bf3` | Single-source events served at most `medium` and ranked after corroborated ones; `FeedItem.category` from one topic mapping; clearly off-topic items marked `filtered` before Gemini, counted in `relevance_filtered` |

- Before deploy, backend served `3274b92b-1a59-4fc1-90d0-4faf5b818be6` at 100%. The frontend
  (`b80f0415-bd9b-460b-9601-6df546988405`) was not redeployed: no API field was added or removed.
- Baseline at 10:55: jobs `5876` to `5879` `completed` (9–11 s, `d1_queries` 46, one TechCrunch
  warning each); 2,901 `articles_raw`, 0 pending, 104 `gemini_attempts`; 165 of 2,338 active
  events (7.06%) multi-source, 360 single-source events stored above `medium`. No articles had
  arrived since 05:06 because both healthy feeds' newest items were from 2026-12-11 23:13.
- D1 recovery bookmark captured at 2026-12-12T11:24:16Z, before deployment:
  `00000b9f-00000186-0000513f-10509c1b8151a88bccbc994907268753` (not restored).

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 11:24:19 | `3274b92b-1a59-4fc1-90d0-4faf5b818be6` | `518198d1-0a36-4865-9c73-44806a6e686b` (100%) |
| Migration 0017 | 11:24:47 | 3 sources | 6 sources: ids 7, 8, 9 (`The Next Web`, `SiliconANGLE`, `The Decoder`), `active = 1`; 3 changes |
| Frontend deploy | — | `b80f0415-bd9b-460b-9601-6df546988405` | Not redeployed |

Backend first, then 0017, so the per-source cap and the budget were live before the first run saw
the new feeds' backlogs. File SHA-256 of 0017:
`90f1282383d0ee498eb62063ff6b28f11e13d28f8e4474af3d262091ce1fd85a`. No `--env`. Rollback
targets: backend `3274b92b-1a59-4fc1-90d0-4faf5b818be6` (see E); for the sources,
`UPDATE sources SET active = 0 WHERE name IN ('The Next Web', 'SiliconANGLE', 'The Decoder');`
(never delete rows).

**Verification after deployment**:

- `GET /api/v1/health` HTTP 200. Through the frontend proxy, `/api/events` and `/api/feed`
  returned HTTP 200; no single-source event in `/api/events` was above `medium`, the corroborated
  event was listed first, and feed items carried categories.
- Job `5880` (11:00) ran on the previous backend. First two runs on the new backend:

  | Job | Run (UTC) | Status | External (budget 40 / limit 50) | D1 + KV (budget 600 / limit 1,000) | Processed | Briefs | `gemini_attempts` |
  |---|---|---|---|---|---|---|---|
  | `5881` | 12:00:07–12:01:59 (112 s) | `completed` | 30, stopped at budget | 395 + 24 | 11 | 5 | 24 |
  | `5882` | 13:00:08–13:02:19 (131 s) | `completed` | 31, stopped at budget | 379 + 21 | 12 | 4 | 26 |

- Job `5881` stored 10 + 15 + 10 articles from the new sources, with 15 SiliconANGLE items held
  back; job `5882` stored the 15 held-back items and 6 new ones. After `5882`: 56 new-source
  articles, 36 pending (draining at about 11–12 per run); 2,960 `articles_raw` and 2,960
  `dedup_hashes`; 0 duplicate groups by `external_id`, hash and `(source_id, url)`;
  `relevance_filtered` 0 in both runs; no failed runs.
- Warnings held only TechCrunch: its 12:00:13 probe still answered `Forbidden` (683 consecutive
  failures); next probe 18:00:17.
- Multi-source share of active events: 7.06% before, 7.08% after (167 of 2,358); 1 of the 20
  events created since the deploy is multi-source. Most new-source articles so far are older
  backlog items; the share needs a few days of new articles to judge.
- `gemini_attempts` per run were 24 and 26 (previous hourly peak 24): more articles are processed
  per run while the backlog lasts, bounded by the 40-request budget.
- No D1 Time Travel restore or rollback was required.

### 2026-12-12 — release of `74f51bacd446d5b73048fc0f481b30b0fe7d78ce` (release 9)

Released PRs #64 (health endpoint), #66 (backend security headers and CORS), #65 (frontend
security headers), #67 (About, Sources, Privacy and Terms pages) and #68 (sharing metadata,
robots.txt and sitemap). Backend and frontend; no migration (`d1/` unchanged since release 8).
Workers CI (64/64 test files, 983 tests; ledger 4/64) and Frontend CI (build guard: 176 files)
passed on the exact commit (push to `main`). Deployed manually with Wrangler 3.114.17 from a
clean, locked worktree pinned to the exact commit. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `74f51bacd446d5b73048fc0f481b30b0fe7d78ce`. PRs merged to `main` since release 8
  (`e8dd950`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #63 | `72fbdcd20b5d51ba35c79e85a732fd69dda12714` | Docs only: record of release 8; README |
  | #64 | `072bf7b843c478298f3e393fdc1d40d98c41607a` | `/api/v1/health` reports the deployed version, the last successful pipeline run and active/healthy/breaker-open source counts; HTTP 503 `degraded` when that run is older than 3 hours, every active source's breaker is open, or D1 is unavailable; `[version_metadata]` binding |
  | #66 | `651b4f6c50c9b8a976644b684c2a15279a895d0c` | Security headers on every backend response (CSP report-only); CORS headers only for GET to the public, unsigned routes |
  | #65 | `b4015bbfe8633a84e9632d03726d83b3bd4cdc71` | Security headers on frontend pages (`next.config.ts`) and static files (`public/_headers`, which also keeps the immutable cache rule for `/_next/static/*`); CSP report-only |
  | #67 | `af45f1e878f6a06a054153614491c50d0a6b3f82` | `/about`, `/sources`, `/privacy`, `/terms`; footer links, including "Contact and takedown" to GitHub issues; event cards link to the event's source list |
  | #68 | `74f51bacd446d5b73048fc0f481b30b0fe7d78ce` | Open Graph and Twitter tags for home, `/intelligence` and event pages; `/robots.txt` and `/sitemap.xml` |

- Before deploy, backend served `518198d1-0a36-4865-9c73-44806a6e686b` and frontend
  `b80f0415-bd9b-460b-9601-6df546988405`, each at 100%. Jobs `5882` to `5885` `completed`, one
  TechCrunch warning each.
- Public endpoints were already slow from the operator's network before deploying: health 2–12 s,
  `/api/v1/sources` 2–16 s with one request timing out at 60 s, the frontend's `/api/events`
  2–8 s. Unrelated Cloudflare and GitHub endpoints answered in under 1 s, and D1 statements took
  under 1 ms. Diagnosed after the release: from the operator's location (India), `*.workers.dev`
  was served from the Paris colo (`colo=CDG`), while `www.cloudflare.com` was served from Delhi.
  Cloudflare's own `/cdn-cgi/trace` on the workers.dev hostnames, which runs no Worker code, took
  0.7–13.6 s, and responses that touch no D1 (a 404, a CORS preflight) were as slow as health. The
  delay is in the network path to the workers.dev edge, not in the Workers or D1.
- D1 recovery bookmark captured at 2026-12-12T16:27:12Z, before deployment:
  `00000bb0-00000028-0000513f-e4adc47fec4e03b21f0d641e188299e3` (not restored).

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 16:27:15 | `518198d1-0a36-4865-9c73-44806a6e686b` | `9a76c716-2c5c-4724-989b-d133914cb175` (100%) |
| Frontend build and deploy | 16:28:57 / 16:29:15 | `b80f0415-bd9b-460b-9601-6df546988405` | `f0ca5839-db7b-4a4e-a848-aab76535f0df` (100%) |

Backend first, checked, then frontend. No `--env`. Rollback targets: backend
`518198d1-0a36-4865-9c73-44806a6e686b`, frontend `b80f0415-bd9b-460b-9601-6df546988405` (see E).

**Verification after deployment**:

- `GET /api/v1/health` HTTP 200 `healthy`, `Cache-Control: no-store`: version
  `9a76c716-…`, last successful run 16:01:47, sources 6 active, 5 healthy, 1 breaker open
  (TechCrunch). Only counts and timestamps are returned.
- Backend security headers (HSTS, `nosniff`, `Referrer-Policy`, `Permissions-Policy`,
  `X-Frame-Options`, CSP report-only) present. CORS: public `GET /api/v1/topics` from another
  origin got `Access-Control-Allow-Origin: *` and methods `GET, OPTIONS`; a preflight for
  `POST /api/v1/saved` got 204 with no CORS headers; unsigned `GET /api/v1/feed` got 401 with no
  CORS headers.
- Frontend: `/`, `/intelligence`, `/events`, `/topics`, `/about`, `/sources`, `/privacy`,
  `/terms`, `/robots.txt` and `/sitemap.xml` HTTP 200. The six headers are on pages and on a
  `/_next/static/` file, which kept `Cache-Control: public, max-age=31536000, immutable`. The
  footer has all five links. Open Graph `og:title` and `og:url` on home and `/intelligence`; an
  event page had its title, a coverage description ("2 articles across 2 sources") and
  `twitter:card` `summary`. The sitemap listed 58 URLs; robots.txt disallows `/api/`, `/article/`,
  `/foryou`, `/saved` and `/settings`.
- Browser check (Chromium, light and dark) of `/`, `/intelligence`, one event page, `/about`,
  `/sources`, `/privacy` and `/terms`: 14 of 14 loads HTTP 200 with no console errors, warnings or
  CSP report-only messages. `/sources` listed all 6 active sources with last fetch times.
- Latency after deploying was in the same range as before (health 3–12 s, `/api/v1/sources`
  2–21 s), so it was not caused by this release (see the diagnosis above).
- First runs on the new backend:

  | Job | Run (UTC) | Status | External (budget 40) | D1 + KV | Processed | Briefs |
  |---|---|---|---|---|---|---|
  | `5886` | 17:00:07–17:01:21 (74 s) | `completed` | 20 | 245 + 15 | 10 of 10 | 5 events checked, 0 regenerated |
  | `5887` | 18:00:08–18:00:41 (33 s) | `completed` | 18 | 157 + 10 | 3 of 3 | 5 events checked, 3 regenerated |

- After `5886`: health's `last_success_at` matched the run's completion; 2,964 `articles_raw`,
  0 pending (the release 8 backlog has drained).
  Warnings held only TechCrunch: its 18:00 probe still answered `Forbidden` (684 consecutive
  failures), so the breaker stays open and probes every 6 hours.
- No D1 Time Travel restore or rollback was required.

### 2026-12-12 — release of `44c5b7c54ecb03c537ea5ca3b51a40a81c5dae5c` (release 10)

Released PRs #71 (light and dark themes, shared story cards, new image hosts, narrower CSP
`img-src`, Digest Frequency hidden) and #72 (strip HTML tags from article titles and summaries at
ingest and on read). #69 and #70 were docs only. Backend and frontend; no migration (`d1/`,
both `wrangler.toml` files and both lockfiles unchanged since release 9). Workers CI and
Frontend CI passed on the exact commit (push to `main`; build guard: 176 files). Deployed
manually with Wrangler 3.114.17 from a clean, locked worktree pinned to the exact commit, with
`npm ci` in `workers/` and `frontend/`. No full local suites were run in that worktree; the CI
runs on the commit stood in for them. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `44c5b7c54ecb03c537ea5ca3b51a40a81c5dae5c`. PRs merged to `main` since release 9
  (`74f51ba`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #70 | `65f8409a29ffe2dde4ff3f93d49e1e4317a85870` | Docs only: record of release 9; README |
  | #69 | `055b1e5061d2a12f273b4649ce2a4c7ebdac9fa7` | Docs only: agent working rules in `CLAUDE.md` |
  | #71 | `0e2d6eb25dcbfb3efa452e4be5c3af4ad0806d9a` | Frontend: light token set and an Auto/Light/Dark header toggle (stored in `localStorage`, applied before first paint); one `StoryCard` for article and event cards (image or category-tinted placeholder, headline, 2-3 line summary, source and relative time, link to the original); images only from the API's `image_url` with its credit; Digest Frequency hidden in Settings. Backend data only: exact image hosts for The Next Web (`media.thenextweb.com`), SiliconANGLE (`images.siliconangle.com`) and The Decoder (`the-decoder.com`) in `workers/src/utils/image-hosts.ts`. CSP report-only `img-src` narrowed from `https:` to those hosts, `platform.theverge.com` and the Google favicon service |
  | #72 | `44c5b7c54ecb03c537ea5ca3b51a40a81c5dae5c` | Backend: `stripHtmlTags` and `stripHtml`; RSS ingest strips tags from `title` and `summary` (so new rows are stored without tags) and the feed, event and article responses strip them on read; no D1 write, no backfill |

- Before deploy, backend served `9a76c716-2c5c-4724-989b-d133914cb175` and frontend
  `f0ca5839-db7b-4a4e-a848-aab76535f0df`, each at 100%. Secrets by name: `GEMINI_API_KEY` and
  `HMAC_SECRET` (backend), `HMAC_SECRET` (frontend).
- D1 recovery bookmark captured at 2026-12-12T20:07:39Z, before deployment:
  `00000bde-00000066-0000513f-416611a2698e70940416135c5229dc44` (not restored).

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 20:07:45 to 20:08:00 (`deployed_at` 20:07:54) | `9a76c716-2c5c-4724-989b-d133914cb175` | `fd23d524-3538-40f5-be1a-cff0a6914c94` (100%) |
| Frontend build and deploy | 20:08:45 / 20:09:43 | `f0ca5839-db7b-4a4e-a848-aab76535f0df` | `be8ffd5f-3b9b-4b74-8e8e-36f0ed87bced` (100%) |

Backend first, checked, then frontend. No `--env`. Rollback targets: backend
`9a76c716-2c5c-4724-989b-d133914cb175`, frontend `f0ca5839-db7b-4a4e-a848-aab76535f0df` (see E).

**Verification after deployment**:

- `GET /api/v1/health` HTTP 200 `healthy`, `Cache-Control: no-store`: version `fd23d524-…`,
  sources 6 active, 5 healthy, 1 breaker open (TechCrunch). The six security headers were present.
- No raw tags in text (checked for `<` followed by a letter, `/` or `!` in `title` and `summary`;
  the endpoints need signed requests, so they were read through the frontend's own `/api/*`
  routes, which call the new backend): `/api/feed?limit=20` 20 items, `/api/events` 50 events,
  one event's 2 articles and one article, 0 with tags.
- Frontend: `/`, `/intelligence`, `/events`, `/topics`, `/about`, `/sources`, `/privacy`,
  `/terms`, `/robots.txt` and `/sitemap.xml` HTTP 200; the live CSP report-only header lists the
  approved image hosts.
- Browser check (Chromium; GET only, any other method blocked and none attempted) of `/`,
  `/intelligence`, `/events`, one event page and `/sources` in light and dark at 390 and 1280 px,
  plus `/topics`, `/about`, `/privacy` and `/terms` once each: 24 of 24 loads HTTP 200 with no
  console errors, page errors, CSP report-only messages, failed requests or horizontal overflow, and
  no raw HTML or entity text in cards. Home showed 8 story-card images, all from
  `platform.theverge.com`, and 12 placeholder tiles; event cards always show the placeholder (the
  API has no event category or image). Theme toggle on `/about`: Dark applied and stored, still
  applied before hydration after a reload, Light stored as `light`, Auto cleared the stored value
  and followed the device. Screenshots were kept on the operator's machine, not in Git.
- First run on the new backend, job `5890` (21:00:07 to 21:00:35, 28 s): `completed`, no failed
  stage, 9 external subrequests (budget 40), 88 D1 queries, 4 KV; 1 article inserted (SiliconANGLE),
  processed 1 of 1, 5 events checked, 1 brief generated. That article has `image_url` on
  `images.siliconangle.com`, and no `<` in its title or summary. The Next Web and The Decoder
  inserted nothing in this run, so their image hosts have not yet been seen in production. Articles
  stored before this release have no `image_url` for the three newer sources; nothing was
  backfilled. The only warning is TechCrunch (`circuit_open`, `Forbidden`, 684 consecutive
  failures, next probe 00:00:10 on 2026-12-13). Job `5889` (20:00:07, the old backend) was the last
  run before the deploy.
- No D1 Time Travel restore or rollback was required.

### 2026-12-13 — release of `21c864ceb533fc0284d16dee577b242774a3d6bc` (release 11)

Released PRs #75 (event `category` on the events API; suggestion box endpoint
`POST /api/v1/suggestions`, migration 0018) and #76 (calm redesign part 2: one `Events` nav entry,
category chips, capped Daily Briefing, copy-link, detail cleanup). #74 and #73 were docs only.
Backend, frontend and one migration. Workers CI and Frontend CI passed on the exact commit (push
to `main`; build guard: 180 files). Deployed manually with Wrangler 3.114.17 from a clean, locked
worktree pinned to the exact commit, with `npm ci` in `workers/` and `frontend/`. No full local
suites were run; the CI runs on the commit stood in for them. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `21c864ceb533fc0284d16dee577b242774a3d6bc`. PRs merged to `main` since release 10
  (`44c5b7c`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #73 | `9004e92f7f4fc11f75b3e2388af76971648de879` | Docs only: record of release 10 |
  | #74 | `54e1e04f8041b01b1d3b1fd6fbbed6ea351301b8` | Docs only: remove a local path from the release 10 record |
  | #75 | `f4bf1c31cadb345e3f0addf2401e5a17e880b8e9` | Backend: `category` on `GET /api/v1/events` and `/events/:hash` (reuses `categoryForTopics`, `null` when unmatched, no extra queries); `POST /api/v1/suggestions` (HMAC auth, 3 per hour per client, tags stripped, 5 to 500 characters, kind `idea`, `bug` or `other`, `201 {received: true}`); migration `0018_suggestions.sql` |
  | #76 | `21c864ceb533fc0284d16dee577b242774a3d6bc` | Frontend: `Intelligence`, `Event Intelligence` and `Events` merged into one `Events` link (`/` and `/intelligence` still work); 8 category chips on the feed (client-side filter of loaded articles, no extra `/api/feed` calls) and on `/topics`; briefing capped at 5 stories on the shared `StoryCard`; "You're all caught up" end markers; `Copy link` on article and event pages; `Version N` badge and `articles/day` line removed; event `category` read when present |

- #76 was updated with `main` after #75 merged (a clean merge commit bringing only #75's 10 files),
  CI re-ran green on that head, and it was merged pinned with `--match-head-commit`.
- Both `wrangler.toml` files and both lockfiles are unchanged since release 10. Targets checked:
  Worker `ai-news-intelligence`, D1 `f174571c-041a-47aa-b59b-78e67b8fe176`, no `[env.*]`,
  `BACKEND_API` targets `ai-news-intelligence`. Secrets by name: `GEMINI_API_KEY` and
  `HMAC_SECRET` (backend), `HMAC_SECRET` (frontend).
- Before deploy, backend served `fd23d524-3538-40f5-be1a-cff0a6914c94` and frontend
  `be8ffd5f-3b9b-4b74-8e8e-36f0ed87bced`, each at 100%.
- Migration 0018 creates only `suggestions` (`id`, `created_at`, `message`, `kind`; no IP address,
  email, user id or token), identical to `d1/schema.sql`, `IF NOT EXISTS`. Read-only pre-check:
  no object with `suggestion` in its name existed.
- D1 recovery bookmark captured at 2026-12-13T08:25:22Z, before the migration:
  `00000bf0-00000062-00005140-0e138107d1357f96ced659652e712f3b` (not restored).

**Changes and deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Migration 0018 | 08:25:29 | table absent | `suggestions` present, `COUNT(*)` 0 |
| Backend deploy | 08:25:40 to 08:25:53 (`deployed_at` 08:25:46) | `fd23d524-3538-40f5-be1a-cff0a6914c94` | `513de21f-33b7-41df-a02f-16b1955b889b` (100%) |
| Frontend build and deploy | 08:26:35 / 08:27:14 | `be8ffd5f-3b9b-4b74-8e8e-36f0ed87bced` | `59ba63ea-4c6d-427a-a337-0d3dfc7b91bb` (100%) |

Migration first, then the backend, checked, then the frontend. No `--env`. Rollback targets:
backend `fd23d524-3538-40f5-be1a-cff0a6914c94`, frontend `be8ffd5f-3b9b-4b74-8e8e-36f0ed87bced`
(see E). Migration 0018 is additive and stays on rollback.

**Verification after deployment**:

- `GET /api/v1/health` HTTP 200 `healthy`: version `513de21f-…`, sources 6 active, 5 healthy,
  1 breaker open (TechCrunch). The six security headers were present.
- Events, read through the frontend's own `/api/*` routes (the backend endpoints need signed
  requests): `/api/events?limit=20` returned 50 items, all with a `category` key (ai 18, science 3,
  security 5, business 1, policy 1, entertainment 1, `null` 21); one event's detail has
  `category: "ai"`; 0 items with raw tags.
- `POST /api/v1/suggestions` was not exercised with a signed request: the route authenticates
  before it validates, and the HMAC secret is not available to the operator. One unsigned POST
  with invalid input returned HTTP 401 `Missing HMAC headers`, and `suggestions` still had 0 rows.
  The 400 validation paths are covered only by `workers/tests/suggestions.test.ts` (CI). No
  frontend code calls the endpoint yet.
- Frontend: `/`, `/events`, one event page, one article page, `/topics`, one topic page,
  `/foryou`, `/settings`, `/saved`, `/intelligence`, `/robots.txt` and `/sitemap.xml` HTTP 200;
  the nav has one `Events` entry and no `Event Intelligence`.
- Browser check (Chromium; every non-GET `/api/*` request blocked) of `/`, `/events`, one event
  page, one article page and `/topics` in light, dark and auto at 390 and 1280 px: 6 of 6
  combinations with no console errors, page errors or failed requests and no horizontal overflow.
  Home showed 5 briefing cards, the "You're all caught up" marker, 9 category buttons (`All` and 8);
  `/topics` showed 8 category links and its search narrowed the list; clicking the `AI` chip set
  `?category=ai` with 0 additional `/api/feed` requests. Event and article pages each had one
  `Copy link` button and no `Version N` or `articles/day` text.
- First run on the new backend, job `5902` (09:00:07 to 09:00:22, 15 s): `completed`, no failed
  stage, 5 external subrequests (budget 40), 55 D1 queries. Sources: Ars Technica, SiliconANGLE,
  The Decoder, The Next Web and The Verge healthy with 0 inserted; TechCrunch down (`circuit_open`,
  `Forbidden`, 686 consecutive failures, next probe 1797163209), the only warning. No articles were
  inserted, so processing and briefs (5 events, 0 generated) had nothing to do. `GET /api/v1/health`
  at 09:02 returned 200 `healthy`.
- **Not yet confirmed:** images from The Next Web and The Decoder. Neither inserted anything in
  job `5902`; their 13 and 15 stored articles all have no `image_url` (stored before the host
  allow-list in release 10, no backfill). Check again after a run that inserts from either source.
- No D1 Time Travel restore or rollback was required.

**Merged to `main` after this release**:

- PR #77 (`529e1bc`: KV-cache the default events list for 10 minutes; prune `rate_limit_logs`
  hourly) was merged after `21c864c`. It is not part of this release and is not deployed.

**Backlog from this release** (none blocks it):

- `/topics` reads `?q=` from `window.location` inside the fetch callback (outside the scope of #76).
- The category filter covers only the articles already loaded; it does not query the backend.
- Event categories: 21 of 50 events have `category: null`, and some look off (for example a
  merger and an acquisition story tagged `science`). Not changed here.
- Signed validation checks for `POST /api/v1/suggestions` (400 cases) against production, and a
  frontend form that calls it.

### 2026-12-13 — release of `28d4b56a77e5bfb8c30e2b608fe47970e45105e8` (release 12)

Released PR #77 (KV-cached default events list, hourly `rate_limit_logs` prune), PR #78 (suggestion
box page, proxy route, footer link, privacy note) and PR #79 (docs only: record of release 11).
Backend and frontend, no migration (no `d1/` change since release 11). Workers CI and Frontend CI
passed on the exact commit (push to `main`; build guard: 187 files). Deployed manually with
Wrangler 3.114.17 from a clean, locked worktree pinned to the exact commit, with `npm ci` in
`workers/` and `frontend/`. No full local suites were run; the CI runs on the commit stood in for
them. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `28d4b56a77e5bfb8c30e2b608fe47970e45105e8`. PRs merged to `main` since release 11
  (`21c864c`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #77 | `529e1bc689ab31ee2539f95c2db789df0473a0b9` | Backend: the default events list (no filters; `sort=priority` counts as default) is cached in KV key `active_events:` for 600 s, and a KV read or write error falls back to D1; other query shapes are no longer cached; each hourly run deletes up to 2,000 `rate_limit_logs` rows older than max(longest window, 24 h) as one counted D1 statement, never failing the run |
  | #79 | `b39ad9c5bf167e1200d6fd4b302d02632462923e` | Docs only: record of release 11 |
  | #78 | `28d4b56a77e5bfb8c30e2b608fe47970e45105e8` | Frontend: `/suggest` page, `POST /api/suggestions` proxy route (HMAC-signed; backend 400 and 429 pass through with fixed messages, every other backend status or failure becomes a generic 502; message text never logged), footer link, privacy note |

- #78 first got a changes-requested review (it passed any backend status through, and the privacy
  page said "no automatic deletion", untrue once #77 is deployed). The fixed head `591a60d` was
  approved, updated with `main` (a clean merge commit bringing only #77 and #79), re-ran green, and
  was merged pinned with `--match-head-commit`. #79 was merged pinned to its approved head.
- Both `wrangler.toml` files and both lockfiles are unchanged since release 11. Targets checked:
  Worker `ai-news-intelligence`, D1 `f174571c-041a-47aa-b59b-78e67b8fe176`, no `[env.*]`,
  `BACKEND_API` targets `ai-news-intelligence`. Secrets by name: `GEMINI_API_KEY` and
  `HMAC_SECRET` (backend), `HMAC_SECRET` (frontend).
- Before deploy, backend served `513de21f-33b7-41df-a02f-16b1955b889b` and frontend
  `59ba63ea-4c6d-427a-a337-0d3dfc7b91bb`, each at 100%. These are the rollback targets.
- Go/no-go for the prune, read-only before deploying: job `5902` (09:00, after release 11)
  `completed`. `rate_limit_logs` held 2,116 rows (oldest: `/api/v1/health`, 2026-08-30 04:39 UTC;
  ids 1 to 14,860). D1 rows written in the last 24 h: 10,955 (from `wrangler d1 insights`).
  Drain writes at most 2,116 x 3 = 6,348. Total 17,303, under the 70,000 limit; the backlog was
  under 20,000, so the cap stays 2,000.
- D1 recovery bookmark captured at 2026-12-13T09:29:24Z, before the deploy:
  `00000bf4-000000c0-00005140-beb7a1911388586e938d1663decfc69c` (not restored).

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 09:29:38 to 09:29:49 (`deployed_at` 09:29:43) | `513de21f-33b7-41df-a02f-16b1955b889b` | `9dc87957-a988-46e5-a1ec-dbcb6567dc00` (100%) |
| Frontend build and deploy | 09:30:06 / 09:30:43 | `59ba63ea-4c6d-427a-a337-0d3dfc7b91bb` | `d61e742f-1c7a-4838-851b-a5a7919f494e` (100%) |

Backend, checked, then frontend. No `--env`, no migration.

**Verification after deployment**:

- `GET /api/v1/health` HTTP 200 `healthy` on the new version `9dc87957-…` (6 active sources, 5
  healthy, 1 breaker open).
- Events list through the frontend's `/api/events` (backend endpoints need signed requests): three
  calls returned HTTP 200; the first two bodies were identical (50 items, each with a `category`
  key). KV key `active_events:` (read-only `wrangler kv key list`) appeared with expiration 596 s
  ahead, so written with the 600 s TTL, and the expiration did not change after the second and third
  calls. A miss would have rewritten it, so those two were KV hits.
- Browser check (Chromium; non-GET `/api/*` requests blocked): from `/`, the footer link
  `Suggest an idea` (one per page, `href="/suggest"`) opens `/suggest` (heading, one text area), in
  light and dark at 390 and 1280 px: 4 of 4 combinations with no console errors, page errors, failed
  requests or HTTP errors, and no horizontal overflow. Background `rgb(246, 245, 241)` light,
  `rgb(19, 19, 21)` dark.
- Invalid input only (no valid POST was made): two POSTs to the frontend `/api/suggestions`
  (message `abc`, kind `idea`; then kind `nope`) each returned HTTP 400
  `Please check your suggestion and try again.` `suggestions` had 0 rows before and after.
- First run on the new backend, job `5903` (10:00:07 to 10:00:21): `completed`, no failed stage, 5
  external subrequests, 56 D1 queries (55 in job 5902; the extra one is the prune statement).
  TechCrunch remained `circuit_open` (`Forbidden`), the only warning. No source inserted an
  article. `rate_limit_logs`: 2,149 rows at 09:35 (1,677 older than 24 h) before; 489 rows, none
  older than 24 h, after (ids 12,080 to 15,108). The 1,677 expired rows were under the cap of 2,000,
  so one run cleared them. Health 200 afterwards.
- **Not yet confirmed:** images from The Next Web and The Decoder. Neither inserted anything in job
  `5903` either (13 and 15 stored articles, none with `image_url`).
- No D1 Time Travel restore or rollback was required.

**Backlog from this release** (none blocks it):

- Event category is `null` or wrong on many events. In the live default list, 21 of 50 events had
  `category: null` (ai 18, security 5, science 3, policy 1, entertainment 1, business 1), and some
  of those tagged `science` are not science ("SpaceX-Tesla Merger Called Off", "Oura Acquires
  Counsel Health", "Ukraine Drone Attack Verified by Commercial Satellites"). Not changed here.
- The default list's summary reports 2,398 active events, 2,328 of them stale, while the list shows
  50. Both queries run the full stats CTE (about 12k rows per miss). Cheaper SQL, or closing old
  events, would cut D1 reads more than the cache TTL does.
- Filtered `/api/events` shapes are now uncached (each costs one full query).
- A valid `POST /api/suggestions` has not been exercised on production (by design here); the first
  real submission should be watched once.
- Release 11's backlog items still stand (the `/topics` `?q=` read; the category filter covers
  only loaded articles).

### 2026-12-13 — release of `2bc7fa91edcd89a37dae0d409bb6d1bb1ec6638a` (release 13)

Released PR #81 (event title category fallback narrowed) and PR #82 (public events views
precomputed into KV hourly). Backend and frontend, no migration (no `d1/`, `wrangler.toml` or
lockfile change since release 12). Workers CI and Frontend CI passed on the exact commit (push to
`main`; build guard: 187 files). Deployed manually with Wrangler 3.114.17 from a clean, locked
worktree pinned to the exact commit, with `npm ci` in `workers/` and `frontend/`. No full local
suites were run for the release; the CI runs on the commit stood in for them. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `2bc7fa91edcd89a37dae0d409bb6d1bb1ec6638a`. PRs merged to `main` since release 12
  (`28d4b56`, record #80 at `f919b45`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #81 | `0efb84c` | Backend: the event title category fallback is narrower and no longer maps some non-science titles to `science` |
  | #82 | `2bc7fa91edcd89a37dae0d409bb6d1bb1ec6638a` | Backend: `GET /api/v1/events` is served from KV. Each hourly run reads every active event once (one D1 statement) and writes the list and summary of 18 shapes (the default; each freshness; each severity; sort `recent` and `coverage`; each freshness with each of those two sorts) with a 24 h TTL and a `generated_at` field. A stored value is served however old it is. Any other valid shape (for example `min_articles` above 0, freshness with severity, severity with sort), or a precomputed shape missing from KV, is answered with 200 by filtering and ordering the default shape's items in memory, with the default summary and no D1 read. The default shape falls back to D1 on a KV miss and writes KV. Invalid parameter values still return 400. The precompute runs at the end of the run inside a try/catch, counts 1 D1 statement and 18 KV puts against the internal budget (skipped past 555 of 600), and is recorded as `events_cache` in the run summary |

- #82 first failed Workers CI (two tests: the index-migration test sliced the stats SQL by a
  marker the change had moved, and a data-quality test asked for a filtered shape before KV was
  filled) and got a changes-requested review. After that fix, AGY still asked for changes because
  the `/events` filters would have returned 400 or 503 for shapes outside the 18. The fixed head
  `009a1d9` (24 h TTL, in-memory filtering, never 400 or 503 for a valid value) was approved with
  both CIs green and merged pinned to that head with the merge API (`sha` check).
- Targets checked: Worker `ai-news-intelligence`, D1 `f174571c-041a-47aa-b59b-78e67b8fe176`, no
  `[env.*]`, `BACKEND_API` targets `ai-news-intelligence`. Secrets by name: `GEMINI_API_KEY` and
  `HMAC_SECRET` (backend), `HMAC_SECRET` (frontend).
- Before deploy, backend served `9dc87957-a988-46e5-a1ec-dbcb6567dc00` and frontend
  `d61e742f-1c7a-4838-851b-a5a7919f494e`, each at 100%. These are the rollback targets.
- D1 recovery bookmark captured at 2026-12-13T11:40:49Z, before the deploy:
  `00000bff-0000003e-00005140-a2611e52fbad904e4482e072aaa8c0fd` (not restored).
- Timing: deployed at minutes 41 to 42, so the minute-00 cron followed within 20 minutes.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 11:41:01 to 11:41:11 | `9dc87957-a988-46e5-a1ec-dbcb6567dc00` | `ff856de6-8a96-4902-80e3-b908df888379` |
| Frontend build and deploy | 11:41:45 / 11:42:35 | `d61e742f-1c7a-4838-851b-a5a7919f494e` | `a10266f9-fa8d-4fbd-ba6b-e4713e879a64` |

Backend, checked, then frontend. No `--env`, no migration.

**Verification after deployment**:

- Cold start, right after the backend deploy (KV had no `generated_at` values yet): `GET
  /api/v1/health` HTTP 200 `healthy`. Through the frontend's `/api/events`, the default shape,
  `?severity=high`, `?freshness=active&sort=recent`, `?min_articles=2` and
  `?freshness=stale&severity=low` all returned HTTP 200 (the default from the D1 fallback, written
  to KV; the others filtered from it). No 503 at any point. `/events` returned 200. As expected
  for the in-memory path, shapes that look past the default top 50 returned few items (for example
  `?severity=high`: 0).
- After the 12:00 cron: job `5905` (12:00:07 to 12:00:43) `completed`, no failed stage, 126 D1
  queries (job 5904: 91; this run processed more articles, and the precompute adds one statement),
  24 KV operations (18 of them the precompute puts). Its `events_cache`: 18 shapes, 18 written, 0
  failed, not skipped. KV (`wrangler kv key list`, prefix `active_events`): 18 keys, every one
  with about 86,270 s left, so written with the 24 h TTL. All 18 shapes returned HTTP 200 through
  `/api/events` with the same `generated_at` (`1797163242`); the filtered ones were exact (for
  example `?severity=critical`: 8 items, `?freshness=developing`: 1, `?severity=warning` and
  `?severity=info`: 0). Health HTTP 200 `healthy` afterwards, last success 12:00:43.
- Browser check (Chromium; non-GET `/api/*` requests blocked): `/`, `/events` and `/topics` in
  light and dark at 390 and 1280 px: 12 of 12 combinations HTTP 200 with no console errors, page
  errors, failed requests or HTTP errors, and no horizontal overflow. Background `rgb(246, 245,
  241)` light, `rgb(19, 19, 21)` dark. (The first two attempts failed on a name-resolution error
  and a timeout in the browser while `curl` to the same host worked; a retry with navigation
  retries passed.)
- Categories on the live default list after the cron: 13 of 50 events had `category: null` (21 of
  50 in release 12). First five: business ("IBM Quantum Day 2026 Financial Forecast"), ai ("OpenAI
  Misses November Targets"), null ("Chamberlain Revises MyQ Terms of Service"), ai ("Rollout of
  GPT-6.3 Astra"), ai ("OpenAI Releases 12 New Math Manuscripts ...").
- No D1 Time Travel restore or rollback was required.

**Backlog from this release** (none blocks it):

- Shapes outside the 18 are answered from the default shape's top 50 items with the global summary,
  so they can omit matching events ranked below 50 (the `/events` `min_articles` input and the
  freshness-with-severity or severity-with-sort combinations). Narrowing the filter UI to the 18
  shapes, or caching a larger superset, would make them exact.
- The public rate limiter still writes and reads `rate_limit_logs` in D1 on every public request,
  events included, so a public events request is not yet free of D1.
- The summary still reports about 2,400 active events, about 2,330 of them stale, while the list
  shows 50. The stats scan now runs once an hour instead of per cache miss; stale events cannot be
  left out of it without changing the summary the frontend shows.
- A cached list can be older than an hour when runs fail; `generated_at` says how old it is.

### 2026-12-13 — release of `7a1791f8d26ccdf3adfab5b5f2c5040440e4d7c4` (release 14)

Released PR #85 (in-memory rate limiter for public cacheable GETs) and PR #86 (community user row
created before writes; no `Set-Cookie` from the community proxy on public GETs). Backend and
frontend, no migration (no `d1/`, `wrangler.toml` or lockfile change since release 13). Workers CI
and Frontend CI passed on the exact commit (push to `main`; build guard: 187 files). Deployed
manually with Wrangler 3.114.17 from a clean, locked worktree pinned to the exact commit, with
`npm ci` in `workers/` and `frontend/`. No full local suites were run; the CI runs on the commit
stood in for them. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `7a1791f8d26ccdf3adfab5b5f2c5040440e4d7c4`. Merged to `main` since release 13
  (`2bc7fa9`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #83 | `8e83f81` | Docs: release 13 record |
  | #84 | `7c8329a` | Docs: community discussion audit and reactions design |
  | #85 | `eff72c1` | Backend: health, feed, events, event detail, article detail, topics and sources no longer read and write D1 for rate limiting. The limiter is a best-effort sliding window kept per isolate (at most 5,000 keys), with the same client key (IP plus endpoint) and the same limits; so the limit is per isolate, not global. Every write route and every per-user route keeps the D1-backed limiter |
  | #86 | `7a1791f` | Backend: the community create-post, reply, vote and report handlers call `getOrCreateUser` right before their insert, so a new visitor no longer fails the `users(id)` foreign key. Frontend: `proxyCommunityApi` reads the `ai_news_user_id` cookie on public cacheable GETs and never mints one; state-changing requests and private `no-store` reads (`/me/interactions`, `/profile`) still mint it |

- Targets checked: Worker `ai-news-intelligence`, D1 `f174571c-041a-47aa-b59b-78e67b8fe176`, no
  `[env.*]`, `BACKEND_API` targets `ai-news-intelligence`. Secrets by name: `GEMINI_API_KEY` and
  `HMAC_SECRET` (backend), `HMAC_SECRET` (frontend).
- Before deploy, backend served `ff856de6-8a96-4902-80e3-b908df888379` and frontend
  `a10266f9-fa8d-4fbd-ba6b-e4713e879a64`, each at 100%. These are the rollback targets.
- D1 recovery bookmark captured at 2026-12-13T14:38:20Z, before the deploy:
  `00000c09-0000012c-00005140-d21940cef69b2707e7c18f1ced9979db` (not restored). Baseline
  `rate_limit_logs`: 584 rows, newest `created_at` 14:09:10.
- Timing: backend deployed at minute 40, frontend at minute 41 to 42, so the minute-00 cron
  followed within 20 minutes.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 14:40:04 to 14:40:14 | `ff856de6-8a96-4902-80e3-b908df888379` | `386dd533-f82c-4020-8b12-0442837f1f64` |
| Frontend build and deploy | 14:40:48 / 14:41:21 to 14:41:53 | `a10266f9-fa8d-4fbd-ba6b-e4713e879a64` | `168bab6a-832e-4b2a-ada2-8b229765997c` |

Backend, checked, then frontend. No `--env`, no migration.

**Verification after deployment** (GETs only; no valid POST was sent to production):

- Backend right after its deploy: `GET /api/v1/health` HTTP 200 `healthy`, `deployment.version_id`
  `386dd533`. `/api/v1/events` (50 items), `?severity=critical` (8) and
  `?freshness=active&sort=recent` (50) all HTTP 200 from KV with the same `generated_at`
  (`1797170432`), no `Set-Cookie`.
- Frontend: the same three events shapes through `/api/events`, `/api/topics`, `/api/sources`,
  `/api/feed`, `/api/v1/community/me/interactions`, `/api/v1/community/profile`, `/`, `/events`,
  `/events/<hash>` and `/topics`: HTTP 200. A burst of 10 GETs to `/api/events`: ten 200, no 429.
  A community GET with a valid event hash (`/api/v1/events/<hash>/community`) returned 200 with no
  `Set-Cookie`. The event `hash` is 64 hex characters; an early community check used a hash cut to
  40 characters and got 404 "Event not found", which was a test input error and not a defect.
- **`Set-Cookie` check: partly failed.** `ai_news_user_id` is still set on `/api/events` (every
  shape), `/api/topics`, `/api/sources` and `/api/feed`, and `/api/events/[hash]` and
  `/api/articles/[id]` call the same helper (`getOrCreateUserId`). #86 changed only the community
  proxy, so the other public GET routes still mint the cookie. The page routes (`/`, `/events`,
  event page, `/topics`) and the public community GETs set none. `/me/interactions` and `/profile`
  mint by design.
- **D1 write relief** (`rate_limit_logs` keeps one row per client, endpoint and minute, so rows are
  not requests):

  | Time | Rows | Newest row | Note |
  |---|---|---|---|
  | 14:38 | 584 | 14:09:10 | before the deploy |
  | 14:47 | 593 | 14:46:03 | after my smoke GETs (community and profile among them; not grouped by endpoint) |
  | 15:13 | 584 | 14:46:03 | after the 15:00 prune; oldest row 15:55 on 12 Dec, none older than 24 h |
  | 15:23 | 584 | 14:46:03 | ten minutes with none of my requests: no row written (site traffic not measured) |
  | 15:28 | 591 | 15:27:12 | after my first browser pass (about 16 page loads): 7 new rows, all per-user GETs: `/api/v1/follows` 4 rows (16 requests) and `/api/v1/preferences` 3 rows (4 requests). No row for events, feed, topics, sources, articles or health |

  So the public cacheable routes no longer write. The per-user GETs write, and by code (`router.ts`)
  the community GETs and `/api/v1/community/profile` still use the D1 limiter too.
- After the 15:00 cron: job `5908` (15:00:07 to 15:00:52) `completed`, `failed_stage` null, 141 D1
  queries, 25 KV operations, `events_cache` 18 shapes, 18 written, 0 failed. KV (`wrangler kv key
  list`, prefix `active_events`): 18 keys, each with about 85,600 s left. The run summary has no
  prune field; the prune shows in the table above (593 to 584 rows). TechCrunch was `down`
  (`Forbidden`, circuit open, 687 consecutive failures); the other five sources were healthy.
- Browser check (Chromium; non-GET `/api/*` requests blocked): `/`, `/events`, an event page with
  its Community Discussion and `/topics`, light and dark at 390 and 1280 px: 16 of 16 combinations
  HTTP 200 with no console errors, page errors, HTTP errors or horizontal overflow. Background
  `rgb(246, 245, 241)` light, `rgb(19, 19, 21)` dark. It took three runs: the first used the
  truncated hash for the event page (an input error, fixed); the second passed 11 of 16 and
  stopped on a script race; for the last five the script ignored `net::ERR_ABORTED` (a request
  cancelled by the next navigation, not a failure) and loaded `about:blank` between pages.
- No D1 Time Travel restore or rollback was required.

### 2026-12-13 — release of `535d09a2d79d922af364d43d8521534999202ee3` (release 15)

Released PR #87 (per-client hourly limits for community writes; distinct reporters only for
auto-flagging). **Backend only**: `git diff 7a1791f..535d09a -- frontend/` is empty, so the
frontend stays on release 14's version. No migration (no `d1/`, `wrangler.toml` or lockfile
change). Workers CI and Frontend CI passed on the exact commit. Deployed manually with Wrangler
3.114.17 from a clean, locked worktree pinned to the exact commit, with `npm ci` in `workers/`.
Times are UTC.

**Source and pre-release state** (read-only):

- Commit `535d09a2d79d922af364d43d8521534999202ee3`. Merged to `main` since release 14: only #87
  (`535d09a`), which changes `workers/src/community.ts`, `workers/src/router.ts`,
  `workers/src/utils/errors.ts` and adds `workers/tests/community-write-limits.test.ts`:
  - Community writes use a D1-backed per-client (IP) limit per hour in place of the shared 100 per
    minute public limit: post 5, reply 10, vote 60 (vote PUT and DELETE share one counter), report
    10. A request over the limit gets 429 with `Retry-After`.
  - A report is stored once per (post, user) (`INSERT OR IGNORE`); a repeat from the same user
    changes nothing, and the auto-flag at 5 reports counts distinct reporters.
- Before deploy, backend served `386dd533-f82c-4020-8b12-0442837f1f64` and frontend
  `168bab6a-832e-4b2a-ada2-8b229765997c`, each at 100%. These are the rollback targets.
- D1 recovery bookmark captured at 2026-12-13T15:39:01Z, before the deploy:
  `00000c11-00000014-00005140-60363eb35e340c7883ea309187f302ff` (not restored). Baseline
  `rate_limit_logs`: 612 rows, newest 15:38:08.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy | 15:40:00 to 15:40:17 | `386dd533-f82c-4020-8b12-0442837f1f64` | `a80f4e30-81da-4809-857a-08951d62bbc2` |
| Frontend | not deployed | `168bab6a-832e-4b2a-ada2-8b229765997c` | unchanged |

No `--env`, no migration.

**Verification after deployment** (GETs only; no valid POST was sent to production, so the new
429 limits are covered by the CI tests only):

- `GET /api/v1/health` HTTP 200 `healthy`, `deployment.version_id` `a80f4e30`. Through the
  frontend: `/api/events` (default, `?severity=critical`, `?freshness=active&sort=recent`),
  `/api/topics`, `/api/sources`, `/api/feed`, `/api/v1/events/<hash>/community`,
  `/api/events/<hash>` and the event page: HTTP 200. A burst of 10 GETs to `/api/events`: ten 200,
  no 429.
- After the 16:00 cron: job `5909` (16:00:07 to 16:01:02) `completed`, `failed_stage` null, 177 D1
  queries, 28 KV operations, `events_cache` 18 shapes, 18 written, 0 failed, 4 of 4 articles
  processed. KV: 18 `active_events` keys, each with about 86,350 s left. `rate_limit_logs` 612 to
  601 rows (pruned), oldest row 16:11 on 12 Dec. Health HTTP 200 `healthy`, last success 16:01:02.
- No D1 Time Travel restore or rollback was required.

**Backlog from these releases** (none blocks them):

- The frontend's public GET routes (`/api/events`, `/api/events/[hash]`, `/api/topics`,
  `/api/sources`, `/api/feed`, `/api/articles/[id]`) still call `getOrCreateUserId` and set
  `ai_news_user_id` on every anonymous read. Reading the cookie without minting it, as
  `proxyCommunityApi` now does for public community GETs, would remove the header and let those
  responses be cached.
- The per-user GETs (`/api/v1/follows`, `/api/v1/preferences`), the community GETs and
  `/api/v1/community/profile` still write `rate_limit_logs` in D1, so page loads still cost a few
  D1 writes (7 rows for a 16-page-load browser pass).
- The in-memory limiter counts per isolate, so the effective limit on those routes is looser than
  100 per minute when several isolates serve one client.
- TechCrunch's feed returns `Forbidden`; its circuit has been open for 687 consecutive failures.

### 2026-12-13 — release of `fc2a4e595938af4cdb83912cd215662ec0f4314d` (release 16)

Released story and post reactions: migration 0019 (new table `reactions`), the backend that serves
them (#89), the frontend reaction row and its signed proxy routes (#90), and the six public GET
routes that no longer mint the visitor cookie (#91). Migration, backend and frontend. Workers CI
and Frontend CI passed on the exact commit (push to `main`; build guard: 195 files). Deployed
manually with Wrangler 3.114.17 from a clean, locked worktree pinned to the exact commit, with
`npm ci` in `workers/` and `frontend/`. No full local suites were run; the CI runs on the commit
stood in for them. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `fc2a4e595938af4cdb83912cd215662ec0f4314d`. Merged to `main` since release 15
  (`535d09a`), in order; nothing else changed (no `wrangler.toml` or lockfile change, and the only
  `d1/` files are the migration and `schema.sql`):

  | PR | Merge commit | Change |
  |---|---|---|
  | #89 | `2b16f0b` | Backend: reactions. `PUT` and `DELETE /api/v1/reactions` and `GET /api/v1/reactions/mine` (signed, private), `GET /api/v1/reactions/counts` (public, KV only, in-memory limiter). Stories take `insightful`, `important`, `watching`, `skeptical`; posts take `like`, `dislike`; one reaction per visitor and target. Counts are precomputed at the end of each hourly run into one KV key, `reaction_counts:v1` (1 D1 statement and 1 KV put, counted against the internal budget). Writes share one limit of 60 an hour per client. Contract: section 6 of `docs/discussion-audit.md` |
  | #88 | `8886209` | Docs: release 14 and 15 record |
  | #91 | `a0bc2d9` | Frontend: `/api/events`, `/api/events/[hash]`, `/api/articles/[id]`, `/api/feed`, `/api/sources` and `/api/topics` read the visitor cookie with `readUserId()` and never mint it. The per-user routes (`/follows`, `/preferences`, `/hide`, `/saved`, the `feed/*` per-user routes, `/me/interactions`, `/profile`) still mint |
  | #90 | `fc2a4e5` | Frontend: a reaction row on the event page (four story reactions) and on every post and reply (like, dislike), and the proxy routes `PUT` and `DELETE /api/reactions`, `GET /api/reactions/counts` and `GET /api/reactions/mine`. The proxy passes only 400 and 429 through, each with a fixed message; every other backend status or failure is 502 with a fixed message; no backend text is echoed and no body is logged. The two `GET` proxies read the cookie and never mint it; `PUT` and `DELETE` mint it. The click updates the count locally and reverts on an error |

- Reviews of this session (read-only, `CC REVIEW` comments on the exact heads): #91 at `37b4a08`
  and #90 at `3d61270`, both approve with no blocking finding
  ([#91](https://github.com/Digvijay-Bhota/ai-news-intelligence/pull/91#issuecomment-7677263360),
  [#90](https://github.com/Digvijay-Bhota/ai-news-intelligence/pull/90#issuecomment-7677263625)).
  #91 was merged first, pinned to its head. #90 was behind `main`, so its branch was updated
  (head `1a086a0`); its 11 files were byte-identical to the reviewed head, both CIs passed, and it
  was merged pinned to `1a086a0`.
- **Migration 0019** (`d1/migrations/0019_reactions.sql`), read before applying: one `CREATE TABLE IF NOT EXISTS reactions`
  (`target_type`, `target_id`, `user_id` referencing `users(id)` with `ON DELETE CASCADE`,
  `reaction`, timestamps; primary key `(target_type, target_id, user_id)`; a `CHECK` on the closed
  sets; `WITHOUT ROWID`; no other index). It creates one new object and changes no existing table.
  `d1/schema.sql` carries the same definition. Read-only check before and after:
  `SELECT type, name FROM sqlite_master WHERE name LIKE '%reaction%' OR sql LIKE '%reactions%';`
  returned no row before (113 rows read).
- Targets checked: Worker `ai-news-intelligence`, D1 `f174571c-041a-47aa-b59b-78e67b8fe176`, no
  `[env.*]`, `BACKEND_API` targets `ai-news-intelligence`. Secrets by name: `GEMINI_API_KEY` and
  `HMAC_SECRET` (backend), `HMAC_SECRET` (frontend).
- Before deploy, backend served `a80f4e30-81da-4809-857a-08951d62bbc2` and frontend
  `168bab6a-832e-4b2a-ada2-8b229765997c`, each at 100%. These are the rollback targets.
- D1 recovery bookmark captured at 2026-12-13T18:38:31Z, before the migration:
  `00000c17-0000002e-00005140-0266cc1b55df4b1c920646a7a705e474` (not restored). Baseline
  `rate_limit_logs`: 556 rows, newest 18:37:10.
- Timing: migration, backend and frontend all inside the minute 40 to 50 window, so the minute-00
  cron followed within 20 minutes.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Migration 0019 (`wrangler d1 execute --remote --file`, no `--env`) | 18:40:00 to 18:40:07 | no `reactions` table | table present, 0 rows |
| Backend deploy | 18:40:18 to 18:40:33 | `a80f4e30-81da-4809-857a-08951d62bbc2` | `22d3d6cb-499e-4bf3-a1e9-eb7fdc49acfa` |
| Frontend build and deploy | 18:40:59 / 18:41:50 to 18:42:15 | `168bab6a-832e-4b2a-ada2-8b229765997c` | `4d340025-7209-4f5c-b8eb-f6499db2f94e` |

Migration, backend, checked, then frontend. No `--env`.

**Verification after deployment**:

- Backend right after its deploy: `GET /api/v1/health` HTTP 200 `healthy`, `deployment.version_id`
  `22d3d6cb`. `/api/v1/events` (50 items), `?severity=critical` and `?freshness=active&sort=recent`
  HTTP 200. `GET /api/v1/reactions/counts?targets=story:<hash>` HTTP 200, all four counts 0,
  `generated_at` null (no KV value yet), `Cache-Control: public, s-maxage=60`, no `Set-Cookie`.
- Frontend, GETs only. The six public routes (`/api/events`, `/api/events/<hash>`,
  `/api/articles/<id>`, `/api/feed`, `/api/sources`, `/api/topics`), two more events shapes and the
  pages `/`, `/events`, `/events/<hash>` and `/topics`: HTTP 200 and **no `Set-Cookie`** (`curl
  -D`), which closes the first backlog item of releases 14 and 15. `/api/reactions/counts`: 200,
  zeros, `public, s-maxage=60`; `/api/reactions/mine` without a cookie: 200 `{"reactions":{}}`,
  `private, no-store`; `/api/reactions/counts` without `targets`: 400 with the fixed message. None
  of them set a cookie.
- One controlled write test on one existing event (id 2371), approved for this release, through the
  frontend proxy with a cookie jar: `PUT /api/reactions` (`watching`) HTTP 200, `private,
  no-store`, `x-ratelimit-limit: 60`, and a minted cookie; `GET mine` returned
  `{"story:<hash>":"watching"}`; `GET counts` still returned zeros (the count is KV and is refreshed
  hourly); `DELETE /api/reactions` HTTP 200 with `reaction: null`; `mine` returned `{}`. Then
  `SELECT count(*) FROM reactions` returned **0**. One anonymous `users` row remains. No other
  write was sent to production.
- D1 write relief: all of the smoke above (about 30 GETs, among them the six public routes,
  `counts`, `mine` and the pages) added exactly one `rate_limit_logs` row, `community:write:reaction`
  with 2 requests (the `PUT` and `DELETE`). The reaction GETs and the page loads write nothing to
  D1 for rate limiting. 556 rows at 18:38, 557 at 18:45.
- Two bursts of 10 `GET /api/events`: 9 of 10 HTTP 200 each time, no 429. The tenth stalled in the
  network (a read stall at 30 s, then a connect timeout at 40 s). A timed probe afterwards: ten
  200s with time to first byte 1.0 to 7.1 s, and `/cdn-cgi/trace`, which runs no Worker code, took up
  to 12 s, so the delay is in the network path from the operator's location (as in release 9), not
  in the Workers.
- Browser check (Chromium; non-GET `/api/*` requests blocked): `/`, `/events`, an event page and
  `/topics` in light and dark at 390 and 1280 px: 16 of 16 combinations HTTP 200 with no console
  errors, page errors, failed requests or HTTP errors, and no horizontal overflow. On the event
  page every combination showed the Community Discussion and the story reaction row with its 4
  buttons (`aria-pressed`). Background `rgb(246, 245, 241)` light, `rgb(19, 19, 21)` dark. The first
  run passed 12 of 16: my script applied the event-page assertion to `/events` too (a script bug);
  those four passed after the fix. `net::ERR_ABORTED` (a request cancelled by navigation) is not
  counted as a failure.
- After the 19:00 cron: job `5912` (19:00:07 to 19:00:20) `completed`, `failed_stage` null, 57 D1
  queries, 19 KV operations, `events_cache` 18 shapes, 18 written, 0 failed, and `reaction_counts`
  `{"stories":0,"posts":0,"written":true,"truncated":false,"skipped":null}`. KV (`wrangler kv key
  list`): 18 `active_events` keys (each about 86,310 s left) and the new `reaction_counts:v1` (about
  86,309 s left). Prune: `rate_limit_logs` holds no row older than 24 h (oldest 19:14:47 on 12 Dec;
  the cutoff was 19:00:20); 575 rows after my browser passes. The number of rows deleted was not
  measured. `reactions` still 0 rows. Health HTTP 200 `healthy`, version `22d3d6cb`, last success
  19:00:20.
- No D1 Time Travel restore or rollback was required.

**Rollback** (not needed): roll back the frontend first, then the backend (E), to the targets
above. `reactions` is additive and stays; the previous backend ignores it and the previous
frontend never calls the reaction routes. Dropping the table would be a separate, explicitly
approved write.

**Backlog from this release** (none blocks it):

- Follow-ups from the #90 review: the reaction-load effect in `CommunityDiscussion.tsx` marks
  targets as loaded before the batch resolves, so a change to `posts` or `replies` while it is in
  flight drops those counts until reload; the same batch result overwrites the counts of a post that
  was clicked meanwhile; missing bindings answer 500, not 502; the BFF reads the whole body before
  validating it.
- Posts now show the existing Like and Dislike vote buttons and the new reaction row, with separate
  counts. Product should decide whether one of them goes.
- Counts shown to a visitor are the hourly KV value plus the visitor's own click, so other
  visitors' reactions appear up to an hour late (`generated_at` says how old the value is).
- The per-user GETs (`/api/v1/follows`, `/api/v1/preferences`), the community GETs and
  `/api/v1/community/profile` still use the D1 rate limiter (backlog of releases 14 and 15).
- Slow time to first byte and occasional stalls on `*.workers.dev` from the operator's location.

### 2026-12-13 — release of `9b63b723d91356e9238ef1071ff9bb5c951c558e` (release 17)

Released the mobile polish, event imagery and source-perspective fixes from PR #92, together with
the release 16 record (#93). Frontend only: no migration, no backend change, no D1 change. Workers
CI and Frontend CI passed on the exact commit (push to `main`; build guard: 199 files). Deployed
manually with Wrangler 3.114.17 from a clean, locked worktree pinned to the exact commit, with
`npm ci` and `npm run build` in `frontend/`. Times are UTC.

**Source and pre-release state** (read-only):

- Commit `9b63b723d91356e9238ef1071ff9bb5c951c558e`. Merged to `main` since release 16
  (`fc2a4e5`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #92 | `371255c` | Frontend only (30 files under `frontend/`): the event page shows the first article image as a hero, and Daily Briefing cards show it too. Only an `https:` URL is used (the API already limits `image_url` to the approved hosts), with an `Image: <credit>` line when `image_credit` is set and an "Original: <publisher> ↗" link to the article; otherwise the category tile, in the same 16:9 frame. The "Community insights and discussion threads will appear here." box is gone. Source Perspectives show the publisher name instead of `SOURCE #<id>` (from the loaded articles and coverage, no new request) and "Consensus" only when 2 or more sources back the event, "Single-source" otherwise. One `plural` helper for counts. The Follow button is named `Follow <event title>`. Inputs are 16px on mobile. Compact links, the header and the footer have 44px touch targets |
  | #93 | `9b63b72` | Docs only: release 16 record |

- Reviews of this session (read-only, `CC REVIEW` comments on the exact heads): #92 at `d80dd4b`
  and #93 at `f4d52fc`, both approve with no blocking finding
  ([#92](https://github.com/Digvijay-Bhota/ai-news-intelligence/pull/92#issuecomment-7678946034),
  [#93](https://github.com/Digvijay-Bhota/ai-news-intelligence/pull/93#issuecomment-7678947115)).
  #92 was merged first, pinned to `d80dd4b`. #93 was then behind `main`, so its branch was updated
  (head `b37be47`; its diff against the reviewed head was empty), both CIs passed, and it was
  merged pinned to `b37be47`.
- Local validation at the #92 head: UI tests 5 files / 44 tests, unit tests 3 files / 36 tests,
  typecheck, lint (0 errors, 1 existing `<img>` warning in `SourceChip.tsx`) and build (guard: 199
  files, 0 leaks). The full suites were not run; CI on the commit stood in for them. A browser
  pass before the merge was not possible: `vinext dev` in the review worktree answered HTTP 500 on
  every page (cause not investigated), so layout was measured after the deploy.
- `frontend/` at the release commit is identical to the reviewed #92 head (empty diff), and
  `workers/` and `d1/` are unchanged since release 16.
- Targets checked: `frontend/wrangler.toml` names Worker `frontend` with `BACKEND_API` →
  `ai-news-intelligence`; `workers/wrangler.toml` has D1 `f174571c-041a-47aa-b59b-78e67b8fe176`
  and no `[env.*]`. Secrets by name: `HMAC_SECRET` (frontend), `GEMINI_API_KEY` and `HMAC_SECRET`
  (backend).
- Before deploy, backend served `22d3d6cb-499e-4bf3-a1e9-eb7fdc49acfa` and frontend
  `4d340025-7209-4f5c-b8eb-f6499db2f94e`, each at 100%. These are the rollback targets.
- D1 recovery bookmark captured at 2026-12-13T19:41:41Z, before the deploy (no D1 change was
  planned): `00000c1a-0000000e-00005140-718003187728493e57965c5eb4eb50af` (not restored).
- Timing: the deploy ran inside the minute 40 to 50 window.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Frontend deploy (`wrangler deploy`, no `--env`) | 19:41:59 to 19:42:15 | `4d340025-7209-4f5c-b8eb-f6499db2f94e` | `62c335eb-2456-4e8e-9af0-d831ff7341b9` (100%) |
| Backend deploy | — | `22d3d6cb-499e-4bf3-a1e9-eb7fdc49acfa` | Not deployed; backend code unchanged |

**Verification after deployment** (GET requests only; the browser run blocked every non-GET
`/api/*` request and none was sent):

- `wrangler deployments list --name frontend`: `62c335eb-2456-4e8e-9af0-d831ff7341b9` at 100%.
- The six public routes (`/api/events`, `/api/events/<hash>`, `/api/articles/<id>`, `/api/feed`,
  `/api/sources`, `/api/topics`) and the pages `/`, `/events`, `/topics`, `/suggest` and
  `/events/<hash>`: HTTP 200 and **no `Set-Cookie`** (`curl -D`).
- Browser check (Chromium, light and dark at 390 and 1280 px) of `/`, `/events`, `/topics`,
  `/suggest` and the event page `ca8e293b…` ("Mustafa Suleyman Responds to Dario Amodei": one
  article, from The Next Web, with an `image_url`): **20 of 20** with no console errors, page
  errors, failed requests or HTTP errors, and no horizontal overflow. Background `rgb(246, 245,
  241)` light, `rgb(19, 19, 21)` dark. The first run passed 16 of 20. The four failures were the
  four event-page combinations, from three causes: two bugs in my script (a case-sensitive match
  on "Single-source", which `innerText` returns upper-cased by CSS, and the community section
  checked before it had loaded in one combination) and one finding about the data (no
  `image_credit`; see the backlog below). The script was corrected, the credit line made optional
  and the original-article link required, and the run repeated.
- Event page: the image is visible and loaded from the allow-listed host `media.thenextweb.com`
  (356 x 199 px at 390, 894 x 418 at 1280, inside the viewport); layout shift 0.017 at 390 and
  0.01 at 1280. The attribution is the "Original: The Next Web ↗" link to the article (44px tall,
  `target="_blank"`, `rel="noopener noreferrer"`). No "Community insights" text on any page. Source
  Perspectives shows "The Next Web" and the "Single-source" badge where the API sends "Source #7"
  and an `unconfirmed` status. The counts read "1 article" and "1 source"; no page contains "1
  articles", "1 sources" or "1 citations". The Follow button is named `Follow Mustafa Suleyman
  Responds to Dario Amodei`. The story reaction row has its 4 buttons and the Community Discussion
  loads.
- Measured sizes: the `/suggest` textarea and inputs are 16px at 390 (14px at 1280, by design
  with `sm:text-sm`). On `/`, the 5 "N citations" links and the 5 "Read the full story" links are
  all at least 44px tall at both widths. Header and footer links are at least 44px tall on all
  five pages; the footer is 217px tall at 390 (its links wrap) and 141px at 1280.
- The backend was not changed, so no cron wait was needed. No D1 query was run.
- No D1 Time Travel restore or rollback was required.

**Rollback** (not needed): `npx wrangler rollback 4d340025-7209-4f5c-b8eb-f6499db2f94e --name
frontend -m "<reason>"` (E). The backend is untouched and no migration was applied.

**Backlog from this release** (none blocks it):

- `image_credit` is null for all 21 image-bearing articles among the 30 newest feed items (checked
  2026-12-13), so no "Image: <credit>" line renders; the only attribution is the "Original:
  <publisher> ↗" link. Consider using the publisher name as the credit when `image_credit` is null.
- Images carry `alt=""` and rely on the site-wide `Referrer-Policy:
  strict-origin-when-cross-origin`; a descriptive `alt` (the event title) and a per-image
  `referrerPolicy` could follow.
- `ClaimComparisonCard.tsx` is imported by no page, so the edits to it in #92 have no effect; it is
  a candidate for removal.

### 2026-12-13 — release of `48f996f4bca802328cf10375b0dc02edca1c1acc` (release 18)

Released lead images on the events list: the backend change from PR #94 and the frontend change
from PR #96, together with the release 17 record (#95). No migration, no D1 schema change. Workers
CI and Frontend CI passed on the exact commit (push to `main`; build guard: 199 files). Deployed
manually with Wrangler 3.114.17 from a clean, locked worktree pinned to the exact commit, with
`npm ci` in `workers/` and `frontend/` and `npm run build` in `frontend/`. Times are UTC.

**Source and pre-release state** (read-only unless noted):

- Commit `48f996f4bca802328cf10375b0dc02edca1c1acc`. Merged to `main` since release 17
  (`9b63b72`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #95 | `e47c872` | Docs only: release 17 record |
  | #94 | `28dc40c` | Backend only: each `/api/v1/events` item and each of the 18 precomputed shapes carries `image_url`, `image_credit` and `image_link` (the article URL): the event's best article that stored an image, re-checked against the approved hosts, or `null`. The precompute now uses 2 D1 statements (was 1); an error in the image statement leaves the images `null` and logs `events_lead_images_failed`. The fields are optional, so values cached before the change still serve |
  | #96 | `48f996f` | Frontend only (12 files under `frontend/`): event cards and the Daily Briefing use the list item's image in the 16:9 frame (only an `https:` URL; otherwise, or when the image fails to load, the category tile). The lead card loads its image eagerly and shows `Image: <credit>` (when stored) and an "Original: <host> ↗" link; other cards are image only and lazy. The event page hero gets the event title as `alt` and shows `Image: <publisher>` when `image_credit` is null. `ClaimComparisonCard.tsx` (imported nowhere) is removed |

- Merging: #95 was not behind `main` and was merged pinned to its approved head `0e4dfe9`. #94
  was approved by AGY at `52be5e3`, but `main` requires an up-to-date branch and the merge was
  refused. With the owner's approval its branch was updated through the API with
  `expected_head_sha` (new head `dbfc867`, a merge of `main` at `e47c872`); the pull request's own
  diff was identical to the one at `52be5e3` (667 lines, `index` lines ignored), both CIs passed
  on `dbfc867`, and it was merged pinned to it. #96 was reviewed on its exact head `d59d5fd`
  (`CC REVIEW`: approve, no blocking finding,
  [comment](https://github.com/Digvijay-Bhota/ai-news-intelligence/pull/96#issuecomment-7680026425)),
  was not behind, and was merged pinned to it. The squash commits have an empty body and no
  `Co-Authored-By` trailer.
- Review checks on #96 (all met): frontend only; image URLs go through `httpsImageUrl` (https
  only); null, missing and omitted fields are handled; the frame stays `aspect-[16/9]`; `loading`
  is eager only for the lead card and the hero; `onError` falls back to the tile; credit is shown
  only when stored, except the hero's publisher fallback, which is the release 17 backlog item;
  the original link has `rel="noopener noreferrer"`; `ClaimComparisonCard` has no importer.
- Local validation at the #96 head: lint (0 errors, 1 existing `<img>` warning in
  `SourceChip.tsx`), typecheck, unit tests 3 files / 36 tests, UI tests 4 files / 53 tests. The full
  suites were not run; CI on the head and on the release commit stood in for them. The build ran on
  the release commit (guard: 199 files, 0 leaks).
- `frontend/` at the release commit is identical to the reviewed #96 head (empty diff). Since
  `9b63b72`, `d1/`, every `wrangler.toml`, `package.json` and lockfile are unchanged, and only #94,
  #95 and #96 touched `main`.
- Targets checked: `frontend/wrangler.toml` names Worker `frontend` with `BACKEND_API` →
  `ai-news-intelligence`; `workers/wrangler.toml` has D1 `f174571c-041a-47aa-b59b-78e67b8fe176`
  and no `[env.*]`. `wrangler deploy --dry-run` listed only KV `CACHE`, D1 `DB` and the same 15
  `[vars]`. Secrets by name: `HMAC_SECRET` (frontend), `GEMINI_API_KEY` and `HMAC_SECRET`
  (backend).
- Before deploy, backend served `22d3d6cb-499e-4bf3-a1e9-eb7fdc49acfa` and frontend
  `62c335eb-2456-4e8e-9af0-d831ff7341b9`, each at 100%. These are the rollback targets.
- Baseline: backend `GET /api/v1/health` healthy. Pipeline jobs `5911` to `5913` completed, each
  with `events_cache` 18 written, 0 failed, and 58, 57 and 159 `d1_queries`. The default `/events`
  shape (old KV values) had 50 items and none with `image_url`.
- D1 recovery bookmark captured at 2026-12-13T20:47:20Z, before the deploy (no D1 change was
  planned): `00000c1f-00000018-00005140-9eb4c7f41547587870d139154ba7329c` (not restored).
- Timing: both deploys ran inside the minute 40 to 50 window, 12 minutes before the 21:00 cron.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy (`wrangler deploy`, no `--env`) | 20:47:38 to 20:47:51 | `22d3d6cb-499e-4bf3-a1e9-eb7fdc49acfa` | `7fdb5ada-7382-4044-8998-a2d68c77cf3d` (100%) |
| Frontend deploy | 20:48:10 to 20:48:33 | `62c335eb-2456-4e8e-9af0-d831ff7341b9` | `baec1919-0986-4858-9938-0ae7f30a5806` (100%) |

**Verification after deployment** (GET requests only; the browser run blocked every non-GET request
and none was sent):

- `wrangler deployments list`: both versions above at 100%. Before the cron: backend
  `/api/v1/health` and `/api/v1/events?limit=50` returned HTTP 200, and `/`, `/events`, `/topics`
  and `/suggest` returned HTTP 200, all with **no `Set-Cookie`**.
- **Cron job `5914`** (the first after the deploy, 21:00:07Z to 21:00:24Z): `completed`, no
  `error_message`, `failed_stage: null`, `events_cache` **18 shapes, 18 written, 0 failed, not
  skipped**, `d1_queries` 58. A `wrangler tail` from 20:59:30 captured this one invocation: script
  version `7fdb5ada`, outcome `ok`, 0 exceptions, and only the info logs `pipeline_d1_queries` and
  `pipeline_subrequests`: no warning, **no `events_lead_images_failed`**. `/api/v1/health` then
  returned HTTP 200 / healthy (5 of 6 sources healthy, 1 breaker open, as before).
- `d1_queries`: the previous run `5913` had 159 (a busy 63 s run), so "previous run plus 1" does
  not apply literally. Against the last quiet runs it is 58 against 57 (`5912`) and 58 (`5911`),
  consistent with one extra statement per run but too close to prove it; the 2 statements are
  asserted by the tests in #94.
- Default `/api/v1/events` shape after the cron: HTTP 200, **32,229 bytes**, 50 items, **24 with
  `image_url`** (The Verge 10, The Next Web 7, The Decoder 6, SiliconANGLE 1): every URL is https
  and on its source's allow-listed host. All 50 items carry the three keys; `image_link` is set on
  the 24, `image_credit` on none.
- Browser check (Chromium, light and dark at 390 and 1280 px) of `/`, `/events`, `/topics`,
  `/suggest` and the event page `34acccd1…` ("Rollout of GPT-6.3 Astra"): **20 of 20** with no
  console errors, page errors, failed requests or HTTP errors, no horizontal overflow, and no
  broken image. The first run passed 16 of 20: the four failures were the event page, where my
  script counted the Google favicon from `SourceChip` (16 px, unchanged, `www.google.com`) as a
  story image. The script now leaves favicons out; the event page was re-run and passed 4 of 4.
- Images: every story image loaded (`naturalWidth > 0`) from an allow-listed host: 21 of 21 on `/`
  and 24 of 24 on `/events` (with 26 tiles, 50 cards in all, matching the 24 items with an
  `image_url`). Only the lead card is eager. On `/` the lead event (`3523f235…`) has no image in the
  list, so its card shows the category tile at both widths and in both schemes; the eager lead
  image on `/` was seen once before the cron (1280, light): a lead card showing an image from
  `images.siliconangle.com`, loaded, `loading="eager"`. `/events` has no lead card, so all 24 of
  its images are lazy.
- **Images requested on `/events`**: 4 at 390 px and 6 at 1280 px on load, 22 after scrolling the
  whole list (24 `<img>` in the page).
- Layout shift (every page, before and after scrolling): at most 0.093 (`/events` at 390 px, the
  same before and after scrolling), 0.091 on `/topics` at 1280 px (no images on that page), 0.02
  at most on the event page and 0.001 at most on `/`.
- Event page hero: loaded from `platform.theverge.com`, `loading="eager"`, `alt` equal to the
  event title, `Image: The Verge` (the publisher fallback, since `image_credit` is null) and an
  "Original: www.theverge.com ↗" link 44px tall, `target="_blank"`, `rel="noopener noreferrer"`.
- Verification read about 6 D1 rows directly plus the health reads, and wrote nothing.
- No D1 Time Travel restore or rollback was required.

**Rollback** (not needed): the frontend first, then the backend (E):
`npx wrangler rollback 62c335eb-2456-4e8e-9af0-d831ff7341b9 --name frontend -m "<reason>"` and
`npx wrangler rollback 22d3d6cb-499e-4bf3-a1e9-eb7fdc49acfa --name ai-news-intelligence -m
"<reason>"`. The frontend treats the three fields as optional, so it works with either backend.
KV values written by the 21:00 cron keep the fields until the next cron on the old code rewrites
them. No migration was applied.

**Backlog** (none blocks the release):

- `image_credit` is null on all 24 image-bearing list items (checked 2026-12-13 21:04Z), so lead
  cards show only the "Original: <host>" link; only the event page hero has a credit line, from
  the publisher fallback. Closed from the release 17 backlog: the publisher credit fallback, the
  descriptive hero `alt`, and the removal of `ClaimComparisonCard.tsx`. Still open: a per-image
  `referrerPolicy`.
- When a lead card's image fails to load, its caption disappears with it: a one-line shift, only
  in that error path. Non-lead Daily Briefing cards no longer show the credit or original link
  (intended).
- Layout shift on `/events` at 390 px (0.093) and `/topics` at 1280 px (0.091) is under the 0.1
  limit but close, and `/topics` has no images, so it does not come from this release. Its cause
  was not investigated.
- The home lead card shows the tile whenever its event has no image in the list; today's lead is
  such an event. The lead's image appears only when the event's best article stored one.

### 2026-12-14 — release of `bf10efb246262a3bb6768ebd8b7338c50cfb4d8f` (release 19)

Released the hero image progressive reveal from PR #98, together with the release 18 record (#97).
Frontend only: no backend change, no migration, no D1 change. Workers CI and Frontend CI passed on
the exact commit (push to `main`; build guard: 199 files). Deployed manually with Wrangler 3.114.17
from a clean, locked worktree pinned to the exact commit, with `npm ci` and `npm run build` in
`frontend/`. Times are UTC.

**Source and pre-release state** (read-only unless noted):

- Commit `bf10efb246262a3bb6768ebd8b7338c50cfb4d8f`. Merged to `main` since release 18
  (`48f996f`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #97 | `352fde2` | Docs only: release 18 record |
  | #98 | `bf10efb` | Frontend only (8 files under `frontend/`): on the event page hero and the home lead card, the category tile stays behind the image and the image (`fetchpriority="high"`, still `loading="eager"`) fades in from `opacity-0` once loaded; an image that failed shows the tile. Other cards keep the image-only path with no tile underlay. The lead and hero tile is centered. The "Original: <host> ↗" label drops a leading `www.` (the link target is unchanged) |

- Merging: #97 was merged after AGY's APPROVE on its head `6e6b1e5`, pinned to that head. #98 was
  reviewed on its exact head `a5b875b` (`CC REVIEW`: approve, no blocking finding,
  [comment](https://github.com/Digvijay-Bhota/ai-news-intelligence/pull/98#issuecomment-7690841590)),
  was not behind, and was merged pinned to it. The squash commits have an empty body and no
  `Co-Authored-By` trailer.
- Review checks on #98 (all met): frontend only; no URL rewriting (the image URL is used as is),
  no size parameters, no publisher special-casing (the `www.` strip is generic and changes only the
  label); the tile shows while the image loads (hero and home lead) and on error; tile and image
  are absolutely positioned in the fixed 16:9 frame and only opacity changes. Cached images: the
  added tests covered `onLoad` and `onError` but not an image that finished before hydration. A
  throwaway test (not committed) stubbed `complete`, `naturalWidth` and `currentSrc`: for both the
  hero and the home lead, a cached image on a client render and an image already loaded before
  `hydrateRoot` become `opacity-100` (no hydration warning), and an image that failed before
  hydration drops to the tile. 10 of 10 passed, and the tests fail when the `useEffect` that checks
  `img.complete` is disabled.
- Local validation at the #98 head: lint (0 errors, 1 existing `<img>` warning in
  `SourceChip.tsx`), typecheck, UI tests 4 files / 53 tests, unit tests 3 files / 36 tests. The full
  suites were not run; CI stood in for them. The build ran on the release commit (guard: 199 files,
  0 leaks).
- `frontend/` at the release commit is identical to the reviewed #98 head (empty diff). Since
  `352fde2`, `workers/`, `d1/`, every `wrangler.toml`, `package.json` and lockfile and `.github/` are
  unchanged, so `npm ci` used the same lockfile as at the review.
- Targets checked: `frontend/wrangler.toml` names Worker `frontend` with `BACKEND_API` →
  `ai-news-intelligence`. Secret by name: `HMAC_SECRET` (frontend).
- Before deploy, frontend served `baec1919-0986-4858-9938-0ae7f30a5806` and backend
  `7fdb5ada-7382-4044-8998-a2d68c77cf3d`, each at 100%; the backend `/api/v1/health` was healthy.
  The frontend version is the rollback target; the backend is not touched.
- D1 recovery bookmark captured at 2026-12-14T07:40:26Z, before the deploy (no D1 change was
  planned): `00000c3b-0000000c-00005141-609112e2a141a99f4ce9b32ec026e831` (not restored).
- Timing: the deploy ran inside the minute 40 to 50 window.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Frontend deploy (`wrangler deploy`, no `--env`) | 07:40:46 to 07:41:15 | `baec1919-0986-4858-9938-0ae7f30a5806` | `024cebc1-5395-4430-af31-5d79eecb36a6` (100%) |
| Backend deploy | — | `7fdb5ada-7382-4044-8998-a2d68c77cf3d` | Not deployed; backend code unchanged |

**Verification after deployment** (GET requests only; the browser run blocked every non-GET request
and none was sent):

- `wrangler deployments list`: frontend `024cebc1-5395-4430-af31-5d79eecb36a6` at 100%, backend
  still `7fdb5ada-7382-4044-8998-a2d68c77cf3d`.
- The six public routes (`/api/feed?limit=5`, `/api/events`, `/api/events/<hash>`,
  `/api/articles/2992`, `/api/sources`, `/api/topics`) and the pages `/`, `/events`,
  `/events/<hash>`, `/topics` and `/suggest`: HTTP 200 and **no `Set-Cookie`** (`curl -D`).
- Browser check (Chromium, light and dark at 390x844 and 1280x800) of `/`, `/events` and the event
  page `a91b7745…` ("AI Cyberattack Derailed by Video Games", from The Verge): **12 of 12** with no
  console errors, page errors, failed requests or HTTP errors, no preload warnings, no horizontal
  overflow and no broken image. Image requests to the allow-listed hosts were held for 1.8 s (still
  real GETs) to sample the state before the image loads. The first run passed 10 of 12: the two
  failures were `/` at 1280 px, "1 images never loaded". The cause was my script, not the page: a
  lazy image requested near the end of the scroll was still inside the 1.8 s hold when I measured.
  It failed in 3 runs with the hold and the original 1.5 s settle time, then passed in 4 later runs:
  with no hold (2), with a 7 s settle time (1) and once more with the original settings (1), so it
  is a timing race in the script. The four `/` combinations were then re-run with a 7 s settle
  time and passed 4 of 4.
- Event page hero (4 of 4 combinations): while the held request was pending, the tile was visible
  (356x199 px at 390, 894x418 at 1280, opacity 1, `aria-hidden`) and the image was `opacity: 0` and
  not complete; after loading it was `opacity: 1`, from the allow-listed host
  `platform.theverge.com`, `loading="eager"`, `fetchpriority="high"`, with `alt` equal to the event
  title and `Image: The Verge`. The link reads "Original: theverge.com ↗" (the href still points at
  `www.theverge.com`), 44px tall, `target="_blank"`, `rel="noopener noreferrer"`. The same script run
  against the previous frontend, before the deploy, failed on exactly these two points (hero not a
  progressive frame, "Original: www.theverge.com").
- `/` and `/events`: every story image loaded from an allow-listed host (21 on `/`, 30 on `/events`,
  the 30 items with an `image_url`). None of them is a progressive frame: the `/events` cards keep
  the image-only path by design, and today's home lead event has no image, so its card shows the
  tile. The lead tile is centered (`align-items`, `justify-content` and `text-align` all center;
  other tiles stay `flex-end`/start), measured at 390 and 1280 px. The lead's tile-behind-image
  path therefore was not exercised on production; the unit tests cover it, and the event hero uses
  the same component.
- Layout shift (before and after scrolling): at most 0.025 on the event page, 0.001 on `/`, and
  0.094 on `/events` at 390 px (0.093 in dark; 0 at 1280 px).
- No cron wait was needed (backend untouched) and no D1 query was run.
- No D1 Time Travel restore or rollback was required.

**Rollback** (not needed): `npx wrangler rollback baec1919-0986-4858-9938-0ae7f30a5806 --name
frontend -m "<reason>"` (E). The backend is untouched and no migration was applied.

**Backlog** (none blocks the release):

- With JavaScript off, or if hydration never runs, the hero and the home lead stay at `opacity-0`
  and show only the tile (before #98 the hero image showed). The home page loads its stories
  client-side, so only the event page hero is affected.
- Layout shift on `/events` at 390 px (0.094) is under the 0.1 limit but close; it is the same
  value as in release 18 and the cards there are not progressive frames, so it does not come from
  this release. Its cause was not investigated.
- The release 18 record says #94 is "Backend only" although it adds 5 type-only lines to
  `frontend/src/types/index.ts`, and calls 667 lines the size of its diff "ignoring `index` lines"
  (667 is the raw patch length; 659 without the 8 `index` lines).

### 2026-12-14 — release of `6705c8603d57299439921e451a711695e4438aa3` (release 20)

Released the browser-side personalization of `/foryou` (PR #100, frontend) and the in-memory rate
limiter for per-user and community GET routes (PR #101, backend). No migration, no D1 schema
change. Workers CI and Frontend CI passed on the exact commit (push to `main`; build guard: 199
files). Deployed manually with Wrangler 3.114.17 from a clean, locked worktree pinned to the exact
commit, with `npm ci` in `workers/` and `frontend/` and `npm run build` in `frontend/`. Times are
UTC.

**Source and pre-release state** (read-only unless noted):

- Commit `6705c8603d57299439921e451a711695e4438aa3`. Merged to `main` since release 19
  (`caedbf5`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #100 | `01c3170` | Frontend only (6 files under `frontend/`): `/foryou` re-ranks the backend's list in the browser from what the reader opens, saves and hides. The profile lives in `localStorage` key `ai_news_foryou_profile_v1` (category and source weights with a 14-day half-life; caps of 16 categories, 40 sources, 100 saved and 100 hidden hashes; every storage call guarded). About one story in five comes from outside the top 2 categories ("Something different", never the lead). New local Save and Hide buttons on each story and a "Reset personalization" button, all with 44px targets and no API call of their own; before any tap the page says "Showing the standard ranking until you open, save or hide a story; what you do stays in this browser." |
  | #101 | `6705c86` | Backend only (4 files under `workers/src/`, 2 test files): ten read-only GET routes move from the D1 rate limiter (`applyPublicRateLimit`) to the per-isolate memory limiter (`applyPublicReadRateLimit`): `/feed/for-you`, `/feed/since-last-seen`, `/preferences`, `/saved`, `/follows`, `/community/profile`, `/community/me/interactions`, `/events/:hash/community`, `/events/:hash/community/intelligence` and `/community/posts/:postId/replies`. Same key, same limits, same 429. Every state-changing route still uses the D1 limiter |

- Merging: #100 had AGY's APPROVE on its head `e476c1a` (comment 09:06Z), was not behind `main`
  and was merged pinned to it. #101 had AGY's APPROVE on its head `76d896c` (comment 09:32Z). The
  single re-check at 09:35 failed with a GitHub API TLS timeout, so it was repeated at 09:39 and
  found the approval; the head had not moved. After #100 merged, #101 was behind `main` (required
  up to date); its branch was updated through the API with `expected_head_sha` (new head
  `40efe8d`, a merge of `main` at `01c3170`), its own diff was identical (368 lines, `index`
  lines ignored), both CIs passed on `40efe8d` (Frontend 1m53s, Workers 2m10s), and it was merged
  pinned to it. The squash commits have an empty body and no `Co-Authored-By` trailer.
- Since `caedbf5` only #100 and #101 touched `main`: nothing under `d1/`, no `wrangler.toml`,
  `package.json`, lockfile or `.github/` change, so `npm ci` used the same lockfiles as in review.
- Targets checked: `frontend/wrangler.toml` names Worker `frontend` with `BACKEND_API` →
  `ai-news-intelligence`; `workers/wrangler.toml` has D1 `f174571c-041a-47aa-b59b-78e67b8fe176`
  and no `[env.*]`. `wrangler deploy --dry-run` listed only KV `CACHE`, D1 `DB` and the `[vars]`.
  Secrets by name: `HMAC_SECRET` (frontend), `GEMINI_API_KEY` and `HMAC_SECRET` (backend).
- Before deploy, backend served `7fdb5ada-7382-4044-8998-a2d68c77cf3d` and frontend
  `024cebc1-5395-4430-af31-5d79eecb36a6`, each at 100%. These are the rollback targets.
- Baseline: backend `GET /api/v1/health` healthy. Pipeline jobs `5923` to `5926` completed, each
  with `events_cache` 18 written and 0 failed, and 59, 127, 161 and 67 `d1_queries` (`5923` and
  `5926` quiet, `5924` and `5925` busy).
- D1 recovery bookmark captured at 2026-12-14T09:42:49Z, before the deploy (no D1 change was
  planned): `00000c40-00000024-00005141-065d39a74b7104d4de99da5dee73b8c6` (not restored).
- Timing: both deploys ran inside the minute 40 to 50 window, 12 to 14 minutes before the 10:00 cron.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy (`wrangler deploy`, no `--env`) | 09:45:52 to 09:46:05 | `7fdb5ada-7382-4044-8998-a2d68c77cf3d` | `dfea6ffa-bbaf-4940-b0ad-5544a1df075f` (100%) |
| Frontend deploy | 09:46:57 to 09:47:21 | `024cebc1-5395-4430-af31-5d79eecb36a6` | `631a6020-1f57-4b3a-a66c-f8970fafecb8` (100%) |

**Verification after deployment** (GET requests only; the browser runs blocked every non-GET
request and none was sent):

- `wrangler deployments list`: both versions above at 100%. Backend smoke before the frontend
  deploy: `/api/v1/health` HTTP 200 / healthy on version `dfea6ffa`; `/api/v1/events`,
  `/api/v1/events/<hash>`, `/api/v1/articles/2992`, `/api/v1/sources` and `/api/v1/topics` HTTP
  200 with **no `Set-Cookie`**. `/api/v1/feed?limit=5` called directly returned HTTP 401: that
  route calls `authenticate` and #101 did not change it; through the frontend, `/api/feed?limit=5`
  returned HTTP 200 with no `Set-Cookie`. After the frontend deploy, the six public routes
  (`/api/feed?limit=5`, `/api/events`, `/api/events/<hash>`, `/api/articles/2992`, `/api/sources`,
  `/api/topics`) and the pages `/`, `/events`, `/events/<hash>`, `/foryou` and `/topics` all
  returned HTTP 200 with **no `Set-Cookie`**.
- **`rate_limit_logs` did not grow**: 468 rows (highest id 16852, newest 1797237237) before and
  after 45 GETs through the frontend with one cookie jar, 5 each on `/api/follows`,
  `/api/preferences`, `/api/saved`, `/api/v1/community/profile`,
  `/api/v1/events/<hash>/community`, `/api/v1/community/posts/<postId>/replies`,
  `/api/v1/community/me/interactions`, `/api/feed/for-you` and `/api/feed/since-last-seen` (all
  HTTP 200; no POST, PUT or DELETE). `users` went from 316 to **317**: the one new anonymous row,
  created by the first `/api/follows` request, which was also the only `Set-Cookie`
  (`ai_news_user_id`). The event used had no community posts, so the replies calls used a
  nonexistent post id (HTTP 200, empty). The browser runs came after this count and were not
  counted; they use fresh cookie-less contexts. Each count query read about 1,250 D1 rows.
- Browser check (Chromium, light and dark at 390x844 and 1280x800) of `/`, `/events` and the event
  page `62951132…` ("Australian PM Meetings with AI Executives", The Next Web image): the first run
  passed 9 of 12. The 3 failures were "images never loaded" on lazy images (`/events` light 390,
  `/` dark 390, `/` light 1280), the same timing race of my script as in release 19, here with two
  Chromium instances running at once. Re-run one by one with a 7 s settle time, the 3 passed. No
  console errors, page errors, failed requests or HTTP errors, no horizontal overflow, no broken
  image. Event page hero (4 of 4): the tile was visible and the image `opacity: 0` until it loaded,
  `loading="eager"`, `alt` equal to the title, `Image: The Next Web`, "Original: thenextweb.com ↗".
  Layout shift: at most 0.094 on `/events` at 390 px (0.093 on the re-run), 0.01 on the event page,
  0.001 on `/`.
- **`/foryou`** (4 of 4 after a script fix; fresh context each time, no profile). The first run
  passed 0 of 4 because of my script: it measured the hidden desktop or mobile copy of each story
  (the page renders both layouts and CSS hides one, so every story is in the DOM twice; those
  copies are 0x0) and clicked right after scrolling, so scroll-triggered prefetches landed in the
  click window. Results of the corrected run: HTTP 200; the cold-start explanation was visible; 20
  Save and 20 Hide buttons, and with Reset, every visible one at least **44 px** high (smallest
  53 px wide); Save set
  `aria-pressed` and wrote `ai_news_foryou_profile_v1`; Hide removed the story (20 to 19) and
  survived a reload; the cold-start text was gone with a profile and back after **Reset, which
  removed the key** and left no story Saved. No console errors, page errors, failed requests or
  HTTP errors, no horizontal overflow.
- **Requests on click, not strictly zero**: **Save sent 0 requests.** Hide sent 2 (390 px) or 3
  (1280 px) and Reset 1 or 3, each a `fetch` GET with the router's `rsc` headers to
  `/events/<hash>` (Next link prefetch of cards that enter the viewport after the list shifts).
  None went to `/api/`, none was a non-GET, none was an image. Scrolling alone, with no click,
  produced 1 to 4 of the same prefetches. So the requests follow the list moving under the
  viewport, not an API call made by Save, Hide or Reset; I did not trace each prefetch to the
  render that caused it.
- **Layout shift on `/foryou`**, first load: 0 at 390 px, 0.068 at 1280 px. After a reload it is
  **0.257 at 390 px** (the known pre-existing value) and 0.176 at 1280 px, the same with and
  without a stored profile. Not fixed.
- **Cron job `5927`** (10:00:07Z to 10:02:16Z, 129 s, the first after the deploy): `completed`, no
  `error_message`, no `failed_stage`, `events_cache` **18 shapes, 18 written, 0 failed**.
  `d1_queries` was **191**, not near the quiet run's 58 to 67: it was a busy run (4 articles
  processed, 4 briefs generated, 22 external subrequests), like `5925` (3 articles, 161), so it
  says nothing about the effect of this release. `/api/v1/health` returned HTTP 200 / healthy on
  `dfea6ffa` (5 of 6 sources healthy, 1 breaker open, as before). No `wrangler tail` was taken.
- No D1 Time Travel restore or rollback was required.

**Rollback** (not needed): the frontend first, then the backend (E):
`npx wrangler rollback 024cebc1-5395-4430-af31-5d79eecb36a6 --name frontend -m "<reason>"` and
`npx wrangler rollback 7fdb5ada-7382-4044-8998-a2d68c77cf3d --name ai-news-intelligence -m
"<reason>"`. The two changes do not depend on each other and no migration was applied. The
profile in readers' browsers is plain `localStorage` and is simply ignored by the old frontend.

**Backlog** (none blocks the release):

- Hide and Reset on `/foryou` trigger router prefetch GETs of event pages, so "zero network
  requests on click" holds for Save and for API calls only. AGY's stub-backend run reported zero
  calls on Save, Hide and Reset; why production differs was not investigated.
- Layout shift on `/foryou` after a reload: 0.257 at 390 px and 0.176 at 1280 px, both above the
  0.1 limit. The 390 px value predates this release; its cause was not investigated.
- The `d1_queries` effect of #101 on the cron cannot be read from a busy run. The per-user GETs
  still write the `users` table (`getOrCreateUser`, at most one update per user every 5 minutes),
  which #101 leaves as it is.
- Layout shift on `/events` at 390 px (0.093 to 0.094) is the same value as in releases 18 and 19.

### 2026-12-14 — release of `40723809a52b29a16ea7eaa805b31bc3e65235f2` (release 21)

Released the `/foryou` cold-start copy and loading-skeleton fix from PR #105. Frontend only: no
backend change, no migration, no D1 change. **Verification is INCOMPLETE**: the `/`, `/events` and
event page browser matrix passed 3 of 12 and has to be re-run after the KV fix (see *Not
verified*). Workers CI and Frontend CI passed on the exact commit (push to `main`; build guard: 199
files). Deployed manually with Wrangler 3.114.17 from a clean, locked worktree pinned to the exact
commit, with `npm ci` and `npm run build` in `frontend/`. Times are UTC.

**Source and pre-release state** (read-only unless noted):

- Commit `40723809a52b29a16ea7eaa805b31bc3e65235f2`. Merged to `main` since release 20
  (`6705c86`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #102 | `c1ac0a1` | Docs only: release 20 record |
  | #103 | `0b109c7` | Docs only: email digest and sponsored newsletter design |
  | #104 | `0fb1880` | Docs only: README refresh and live screenshots |
  | #105 | `4072380` | Frontend only (3 files): the `/foryou` cold-start line now reads "Your saves, hides and ranking profile stay in this browser." (the old "Showing the standard ranking until you open, save or hide a story; …" is gone); while the feed loads, the page renders a full-layout skeleton (`ForYouSkeleton`, `aria-busy`, `min-h-screen`, desktop and mobile variants) instead of a short placeholder, and the content wrapper has a `key`; the aim is to remove the layout shift on reload. No new `fetch`; nothing under `src/lib` changed |

- Outside `docs/`, the only files that differ between `6705c86` and the release commit are #105's
  three (`frontend/src/app/foryou/page.tsx`, `frontend/src/components/ForYouPersonalization.tsx`,
  `frontend/tests/foryou-page.test.tsx`) and the root `README.md` (from #104). No `workers/`, `d1/`,
  `wrangler.toml`, `package.json`, lockfile or `.github/` change, so `npm ci` used the same
  lockfile as in review.
- Merging: #105 had a `CC REVIEW` APPROVE on its exact head `01a145c` (comment 13:08Z,
  [comment](https://github.com/Digvijay-Bhota/ai-news-intelligence/pull/105#issuecomment-7699947465)).
  The review checked scope, the exact copy, no new network call, and the skeleton in a stand-in
  layout (its local app server returned 500 on every route, so real layout shift was left for
  production); `foryou-page.test.tsx` 17/17 (the first run hit a Vitest worker-start timeout, the
  rerun passed), `foryou-ranking.test.ts` 34/34, typecheck, lint 0 errors, build and guard pass.
  Its optional nit (an `aria-label` on a plain `div` is ignored by most screen readers;
  `role="status"` would announce "Loading your feed") was not applied. The gate was checked once, at
  13:35:00, and was met. #105 was BEHIND `main` (docs-only merges), so its branch was updated through
  the API with `expected_head_sha` `01a145c` (new head `db12b0b5cd92a89b0d62cee64fdc97079ece71c7`, a
  merge of `main` at `0fb1880`); its diff was identical (187 lines, `index` lines ignored, the same
  3 files), both CIs passed on `db12b0b` (Frontend 1m44s, Workers 2m57s), and it was merged at
  13:39:06 pinned with `--match-head-commit`. The squash commit has an empty body and no
  `Co-Authored-By` trailer. CI on the merge commit: Frontend CI and Workers CI both succeeded (by
  13:41:47).
- Targets checked: `frontend/wrangler.toml` names Worker `frontend` with `BACKEND_API` →
  `ai-news-intelligence`; `wrangler deploy --dry-run` listed only that service binding. Secret by
  name: `HMAC_SECRET` (frontend).
- Before deploy, frontend served `631a6020-1f57-4b3a-a66c-f8970fafecb8` and backend
  `dfea6ffa-bbaf-4940-b0ad-5544a1df075f`, each at 100%; backend `/api/v1/health` returned HTTP 200.
  The frontend version is the rollback target; the backend is not touched.
- D1 recovery bookmark captured at 2026-12-14T13:41:52Z, before the deploy (no D1 change was
  planned): `00000c4c-00000006-00005141-a513e6c0fc15af9c3353d24043872525` (not restored).
- Timing: the deploy ran inside the minute 40 to 50 window, 18 minutes before the 14:00 cron.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Frontend deploy (`wrangler deploy`, no `--env`) | 13:42:05 to 13:42:30 | `631a6020-1f57-4b3a-a66c-f8970fafecb8` | `79fcdcf7-df15-43fa-aff1-77433e4a0206` (100%) |
| Backend deploy | — | `dfea6ffa-bbaf-4940-b0ad-5544a1df075f` | Not deployed; backend code unchanged |

**Verification after deployment** (13:42 to 13:53; GET requests only; both browser scripts blocked
every non-GET request and reported 0 blocked, so none was sent):

- `wrangler deployments list`: frontend `79fcdcf7-df15-43fa-aff1-77433e4a0206` at 100%, backend
  still `dfea6ffa-bbaf-4940-b0ad-5544a1df075f`.
- `/`, `/events`, `/events/62951132…` and `/foryou`: HTTP 200 and **no `Set-Cookie`** (`curl -D`).
  The server-rendered `/foryou` HTML contains the loading skeleton ("Loading your feed") and neither
  cold-start text; the text appears after hydration.
- **`/foryou`** (Chromium, light and dark at 390x844 and 1280x800, fresh context each time): **4 of
  4 pass**. HTTP 200; exactly one paragraph starting "Your saves" and its text equals "Your saves,
  hides and ranking profile stay in this browser." (compared exactly), and the old copy is absent;
  20 Save and 20 Hide buttons, every visible one at least 44 px high (smallest 53x44). Save set
  `aria-pressed` and wrote `ai_news_foryou_profile_v1`; Hide removed a story (20 to 19) and it
  stayed hidden after a reload; with a profile the cold-start text was gone; **Reset removed the
  key**, brought the cold-start text back and left no story Saved. No console errors, page errors,
  failed requests or HTTP errors, no horizontal overflow. Requests on click, as in release 20: Save
  sent 0; Hide sent 2 and Reset 1 (390 px) or 2 (1280 px), each a router prefetch `fetch` GET with
  `rsc` headers (none to `/api/`, none non-GET, none an image); scrolling alone sent 2 (390 px) or
  5 (1280 px) of the same.
- **Layout shift on `/foryou`** (target 0.1 or less; one reading per case, from `PerformanceObserver`
  `layout-shift` entries without recent input):

  | Case | 390x844 (light, dark) | 1280x800 (light, dark) |
  |---|---|---|
  | First load | 0, 0 | 0, 0 |
  | Reload, no stored profile | 0, 0 | 0, 0 |
  | Reload with a stored profile (after Save and Hide) | 0, 0 | 0, 0 |
  | Reload after Reset (no profile), after a 700 px scroll | 0, 0 | **0.176, 0.176** |

  Release 20 recorded, on first load, 0 at 390 px and 0.068 at 1280 px, and on both of its
  reloads 0.257 at 390 px and 0.176 at 1280 px. **The target is missed in 2 of the 16 readings**: the reload after Reset at 1280 px,
  in light and dark, is 0.176. In my script that is the only reload done after scrolling (a 700 px
  mouse wheel, the scroll-only request control) and the last one; I did not run a scrolled reload
  with a profile or an unscrolled reload after Reset, so whether the scroll, the Reset state or the
  order causes it was **not isolated**.
- **Browser matrix for `/`, `/events` and the event page** (`browser-check.mjs`, Chromium, light and
  dark at 390x844 and 1280x800, one run, 12 combinations): **3 of 12 passed. INCOMPLETE.**

  | Route | Passed | Result |
  |---|---|---|
  | `/` | 0 of 4 | Every run logged HTTP 500 responses from the data routes (44 console messages "Failed to load resource … status of 500" over the four runs; "Failed to fetch topics" and "Failed to fetch sources"). The 0.3 (390 px) and 0.095 (1280 px) layout shift was measured in that error state and says nothing about the release |
  | `/events` | 3 of 4 | Light 390, dark 390 and dark 1280 passed (layout shift 0.093, 0.094 and 0.015). Light 1280 failed with "7 images never loaded" (the three listed in the output are `loading="lazy"` images 9,802 to 12,920 px from the top) |
  | Event page `62951132…` | 0 of 4 | "Event page hero is not a progressive frame (no hero image?)": the page returned HTTP 200 with 0 images and no console error, so the event used had no hero image (0 images counted) |

- **Cause of the `/` failures: the KV daily write quota.** After the matrix, one GET of the backend
  `/api/v1/health` returned HTTP 200, `healthy`, version `dfea6ffa`, 5 of 6 active sources healthy
  and 1 breaker open (the same as in release 20). One GET each of the frontend `/api/topics` and
  `/api/sources` returned HTTP 500 (`{"error":"Backend error: 500", …}`). A 20 s read-only
  `wrangler tail ai-news-intelligence --format pretty` (the request was logged at about 13:52:58,
  with one more `/api/topics` GET, again 500) showed `GET http://backend/api/v1/topics` followed by
  `(error) Unhandled API Error: Error: KV put() limit exceeded for the day.` `/api/sources` returned
  the same 500 but was not tailed. That is the Workers free-tier daily KV write limit, which resets
  at 00:00 UTC. This release changed no backend code. When the quota was crossed, which writes used
  it, and whether the requests of this release's own verification contributed were **not
  investigated**.
- The diagnosis added 3 GETs (health, topics, sources) and the tail request (topics). No D1 query
  other than the Time Travel bookmark was run, no cron wait was needed (backend untouched), and no
  `wrangler tail` was taken during a cron.
- No D1 Time Travel restore and no rollback was performed.

**Not verified** (this release is not fully verified until these are done):

- `/` on production after this deploy: whether the Daily Briefing, lead card and story images load,
  and its console errors, overflow and layout shift, because the data routes returned 500.
- The event page hero (tile behind the image, image fade-in, `fetchpriority`, `alt`, credit and the
  "Original: <host> ↗" label): the event used had no image in any run, and I did not try another
  event with an `image_url`. Why that event had no image (image gone, or the page did not load its
  data) was not investigated.
- `/events` light 1280: the 7 images that never loaded are probably the timing race of my script
  seen in releases 19 and 20 (a lazy image still inside the 1.8 s hold when measured), but it was
  **not re-run** with a longer settle time, so it is unconfirmed.
- The cause of the 0.176 layout shift on `/foryou` after Reset at 1280 px (see above).
- Whether the KV quota was already exhausted before the deploy at 13:42.

**Pending**: re-run the `/`, `/events` and event page matrix (with an event that has an
`image_url`, picked just before the run) after the KV fix, and record the result in a follow-up.
The KV fix itself is not part of this release.

**Rollback** (not performed): `npx wrangler rollback
631a6020-1f57-4b3a-a66c-f8970fafecb8 --name frontend -m "<reason>"` (E). The backend is untouched
and no migration was applied; the profile in readers' browsers is plain `localStorage` and does not
depend on this release.

**Backlog**:

- The KV daily write quota was exhausted on 2026-12-14, so public routes that must write their cache
  entry (at least `/api/v1/topics`; `/api/sources` also failed) returned 500. Cause and fix are a
  separate task.
- `/foryou` layout shift after Reset at 1280 px (0.176 after a scroll), not isolated.
- Hide and Reset on `/foryou` still trigger router prefetch GETs of event pages (as in release 20).
- Optional: `role="status"` on the loading skeleton (review nit).

### 2026-12-15 — release of `b0dc0a2b7039cf9c96b99b34668004dde2ea9ab6` (release 22)

Released the KV put fail-open fix and request-path KV write reduction from PR #107. Backend only:
no frontend change, no migration, no D1 schema change. Workers CI (`49356688070`) and Frontend CI
(`49356688022`) passed on the exact commit (push to `main`). Deployed manually with Wrangler
3.114.17 from a clean, locked worktree (`/mnt/devdata/ai-news-intelligence-release-b0dc0a2`) pinned
to the exact commit, with `npm ci` in `workers/`. Local validation passed `npm run typecheck` and
3 focused Vitest files (`kv-put-fail-open.test.ts`, `article-image-api.test.ts`,
`article-text-api.test.ts`; 20/20 tests); the CI runs on `b0dc0a2` covered the full suites. Times
are UTC.

**Source and pre-release state** (read-only unless noted):

- Commit `b0dc0a2b7039cf9c96b99b34668004dde2ea9ab6`. Merged to `main` since release 21
  (`4072380`), in order:

  | PR | Merge commit | Change |
  |---|---|---|
  | #106 | `73b7d2a` | Docs only: release 21 record |
  | #107 | `b0dc0a2` | Backend only (`workers/src/router.ts`, `workers/src/utils/cache.ts`, and 3 test files): `withCache` / `setCacheBestEffort` fail open on KV put errors and log once per isolate (`cache` name only, no query text); `null`/`undefined` results are no longer stored (`getCache` treats stored `null` as a miss); request-path TTLs raised (feed 600 s, article/event detail 900 s, topics/sources 1,800 s); `setCache` still throws so the hourly events precompute continues counting failed puts |

- Outside `docs/`, only #107's five `workers/` files differ between `4072380` and `b0dc0a2`. No
  `frontend/`, `d1/`, `wrangler.toml`, `package.json`, lockfile or `.github/` change, so `npm ci`
  used the same lockfile as in review.
- Gate checked during prep (`09:53`–`09:58`) and re-checked after the scheduled wait (`10:35:29`
  and `10:45:03`): PR #107 `MERGED` (`2026-12-14T18:09:36Z`, approved head `a414bc4`, updated with
  `main` at `85b2953`, squash-merged as `b0dc0a2`), `origin/main` unchanged at
  `b0dc0a2b7039cf9c96b99b34668004dde2ea9ab6`, Workers CI (`49356688070`) and Frontend CI
  (`49356688022`) `success` on `b0dc0a2`.
- Targets checked: `workers/wrangler.toml` names Worker `ai-news-intelligence`, D1 `ai-news-db`
  (`f174571c-041a-47aa-b59b-78e67b8fe176`), KV `CACHE` (`aa49bafbadca4a8196c164d92fb883e1`),
  `CF_VERSION_METADATA`, 15 `[vars]` (including `GEMINI_TELEMETRY_ENABLED = "true"`) and no
  `[env.*]`. `wrangler deploy --dry-run` matched (`385.41 KiB` / `84.64 KiB` gzip).
  `frontend/wrangler.toml` names `frontend` with `BACKEND_API` → `ai-news-intelligence`. Auth:
  account `71673e7d06ebcaee3dc383f63545b254`. Secrets by name: `GEMINI_API_KEY` and `HMAC_SECRET`
  (backend), `HMAC_SECRET` (frontend).
- Before deploy, backend served `dfea6ffa-bbaf-4940-b0ad-5544a1df075f` (deployed
  `2026-12-14T09:46:00.833Z`, 100%) — the rollback target — and frontend served
  `79fcdcf7-df15-43fa-aff1-77433e4a0206` (deployed `2026-12-14T13:42:26.738Z`, 100%, untouched).
- Baseline: pipeline jobs `5946`–`5951` `completed` with `error_message: null`; job `5951`
  (`10:00`) recorded `events_cache` 18 written / 0 failed, `d1_queries` 130, `failed_stage: null`
  and TechCrunch `circuit_open` (`693` consecutive failures).
- D1 recovery bookmark captured at `2026-12-15T10:45:03Z`, before the deploy (no D1 change was
  planned): `00000c71-0000006c-00005142-5ce0800887192c67b15d24db030ac581` (not restored).
- Timing: the deploy ran at `10:47:16`–`10:47:29`, inside the `10:40`–`10:50` window and ~12.5
  minutes before the `11:00` cron.

**Deployment**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy (`wrangler deploy`, no `--env`) | `10:47:16` to `10:47:29` (`deployed` `10:47:24`) | `dfea6ffa-bbaf-4940-b0ad-5544a1df075f` | `928b4743-868e-4aef-8f5e-dcdae969a44a` (100%) |
| Frontend deploy | — | `79fcdcf7-df15-43fa-aff1-77433e4a0206` | Not redeployed (`frontend/` unchanged) |

**Verification after deployment** (read-only GETs and D1 `SELECT` queries only):

- `wrangler deployments list --name ai-news-intelligence`: `928b4743-868e-4aef-8f5e-dcdae969a44a`
  at 100%.
- Immediate backend check (`10:47:52`): `GET /api/v1/health` HTTP 200 `healthy`,
  `degraded_reasons: []`, `deployment.version_id` `928b4743-868e-4aef-8f5e-dcdae969a44a`,
  `deployed_at` `1797331642`, `pipeline.last_success_at` `1797328884` (job `5951`), `sources` 5 of 6
  healthy / 1 breaker open; direct backend `GET /api/v1/topics` and `GET /api/v1/sources` each
  returned HTTP 200.
- Frontend API proxy checks (`10:57`–`10:58`, `https://frontend.ai-news-intelligence.workers.dev`,
  with `User-Agent: release-22-verify/1.0`):
  - `GET /api/topics`: HTTP 200, `success: true`, 2,932 items, no `Set-Cookie`.
  - `GET /api/sources`: HTTP 200, `success: true`, 6 items, no `Set-Cookie`.
  - `GET /api/feed?limit=5`: HTTP 200, `success: true`, 5 items, no `Set-Cookie`.
  - `GET /api/events`: HTTP 200, `success: true`, 50 items (`generated_at` `1797328882`), no
    `Set-Cookie`.
  - `GET /api/events/f847275a47cbb7bb5d1ad448b273b759f58027aa9c3954b7f10aa9a133d8ac37` (event id
    `2422`, "Microsoft Azure Outage Disrupts IndiGo Flights", which had `image_url` on
    `/api/events`): HTTP 200, `success: true`, 2 articles, no `Set-Cookie`.
  - Note: a request sent with Python `urllib`'s default `User-Agent` returned Cloudflare HTTP 403
    `Forbidden`; setting a custom `User-Agent` returned HTTP 200.
- Read-only `wrangler tail ai-news-intelligence --format pretty` (`20 s`, no `--env`,
  `10:58:57`–`10:59:17`) while requesting `GET /api/topics` once through the frontend (HTTP 200 at
  `10:59:09`): logged `GET http://backend/api/v1/topics - Ok` (`10:59:09`), with no
  `"Unhandled API Error"` and no `kv_put_failed_fail_open` line.
- Post-11:00 cron (`11:10`–`11:17`, D1 `SELECT` only):
  - `pipeline_jobs` id `5952`: `completed`, `started_at` `1797332407` (`11:00:07`), `completed_at`
    `1797332501` (`11:01:41`; `result.completed_at` `1797332499`), `error_message: null`,
    `failed_stage: null`, `stale_jobs_recovered: 0`.
  - Sources: Ars Technica (`20` parsed / `0` inserted), SiliconANGLE (`30` / `1`), The Decoder
    (`10` / `0`), The Next Web (`10` / `3`) and The Verge (`10` / `0`) all `healthy`; **TechCrunch**
    (`source_id: 1`) is the source with the open circuit breaker (`status: "down"`,
    `consecutive_failures: 693`, `error: "Failed to fetch https://techcrunch.com/feed/: Forbidden"`,
    `warnings[0].reason: "circuit_open"`, `next_probe_at: 1797336010`; pre-existing).
  - Processing: `attempted: 4`, `succeeded: 4`, `failed: 0`, `deferred: 0`; briefs: `state: "ran"`,
    `events: 5`, `generated: 4`, `failed: 0`; `d1_queries: 202`; `subrequests`: `external: 27`,
    `kv: 36`.
  - `events_cache`: `shapes: 18`, `written: 18`, `failed: 0`, `skipped: null`. `reaction_counts`:
    `stories: 1`, `posts: 2`, `written: true`, `truncated: false`, `skipped: null`. No KV
    quota-related failures occurred in job `5952`.
  - `GET /api/v1/health` (`11:17:27`): HTTP 200 `healthy`, `degraded_reasons: []`,
    `pipeline.last_success_at: 1797332501`, `sources` 5 of 6 healthy / 1 breaker open,
    `deployment.version_id` `928b4743-868e-4aef-8f5e-dcdae969a44a`.
- No D1 Time Travel restore and no rollback was performed.

**Not verified** (honestly left unverified in this release):

- Live `kv_put_failed_fail_open` fallback under an exhausted daily KV write quota in production
  (`KV.put` did not fail during the 20 s tail or job `5952`, so fail-open behavior under quota
  exhaustion remains covered by PR #107's unit tests rather than observed live).
- Production KV TTL durations (`600 s` / `900 s` / `1,800 s`) and `null`-skip behavior on KV keys
  (no KV key TTL list was taken after the release).
- Release 21's deferred browser checks (`/`, `/events`, an event-page hero with `image_url`, and
  isolating the `0.176` `/foryou` 1280 px Reset+scroll layout shift) were not re-run here.
- Full local test suites were not run (CI runs on `b0dc0a2` stood in for them).

**Pending**: re-run release 21's deferred browser verification matrix now that the frontend public
routes return HTTP 200, and record the result in a follow-up.

**Rollback** (not performed): `npx wrangler rollback
dfea6ffa-bbaf-4940-b0ad-5544a1df075f --name ai-news-intelligence -m "<reason>"` (E). The frontend
is untouched (`79fcdcf7-df15-43fa-aff1-77433e4a0206`) and no migration was applied.

**Backlog**:

- Re-run release 21's deferred browser matrix and isolate `/foryou` 1280 px Reset+scroll CLS
  (`0.176`).
- TechCrunch remains `down` with its circuit breaker open (`Forbidden`, `693` consecutive failures).

### 2026-12-16 — release of `8c58a27af97fbae24270f2f5d2076c9c5b51495a` (release 23)

> **State as of `2026-12-17T14:20:27Z`:** Release 23 verification below records production state as of `2026-12-16T18:29Z`. Frontend `9f5dc4b5-fec1-4b01-8854-af90341675f0` was later superseded at `2026-12-16T19:20:48Z` by `cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a` (PR #112, `9a07c38`, recorded under Release 24 below); backend `b4b34567-9da3-4fee-99d9-ed7a7372bed4` remains live.

Released the `/foryou` desktop skeleton CLS fix (PR #110, frontend) and the `/api/v1/feed/for-you`
and `/api/v1/feed/since-last-seen` lead-image and `category` fields (PR #109, backend), together
with the release 22 record (PR #108). Deployed in two parts because the session was interrupted by
a laptop shutdown between the backend deploy (`08:42:13` UTC) and the frontend deploy (`17:41:48`
UTC), creating an ~8 h 59 m mixed-version interval. No migration, no `d1/` change, no
`wrangler.toml` change, and no lockfile change since release 22 (`b0dc0a2`). Workers CI
(`49743654419`) and Frontend CI (`49743654526`) passed on `8c58a27af97fbae24270f2f5d2076c9c5b51495a`
(push to `main`). Deployed manually with Wrangler `3.114.17` from clean, locked worktree
`/mnt/devdata/ai-news-intelligence-release-8c58a27` pinned to `8c58a27`, with `npm ci` in both
`workers/` and `frontend/`. Local validation: in part 1 (`workers/`), `npm run typecheck`, 3
focused Vitest files (`for-you-media.test.ts` 4, `for-you.test.ts` 14, `since-last-seen.test.ts`
19 — 3 files / 37 tests) and `wrangler deploy --dry-run` (`385.91 KiB`) passed (Workers CI stood
in for the full backend suite); in part 2 (`frontend/`), `npm run lint` (0 errors, 1 pre-existing
`<img>` warning in `SourceChip.tsx`), `npm run typecheck`, `npm test` (15 files / 218 tests),
`npm run test:ui` (20 files / 202 tests), `npm run build` (`[build-guard]` 199 files, 14 font
references, 0 leaks) and `wrangler deploy --dry-run` (`1201.66 KiB` / `322.15 KiB` gzip) passed.
Times are UTC.

**Source and pre-release state** (read-only):

- Commit `8c58a27af97fbae24270f2f5d2076c9c5b51495a`. Merged to `main` since release 22
  (`b0dc0a2`), in order:

  | PR | Merge commit (UTC) | Change |
  |---|---|---|
  | #108 | `34fab82` (`06:28:01`) | Docs only: release 22 record |
  | #110 | `e478352` (`06:32:54`) | Frontend only (`frontend/src/app/foryou/page.tsx`, `frontend/tests/foryou-page.test.tsx`): adds source/timestamp line and `h-11` action row to `SkeletonCard`, and adds `foryou-skeleton-grid` (`hidden lg:block`, 14 cards in `grid-cols-2 xl:grid-cols-3`) to `ForYouSkeleton` so desktop skeleton height matches the loaded 20-card grid |
  | #109 | `8c58a27` (`07:25:44`) | Backend only (`workers/src/db/client.ts`, `workers/src/router.ts`, `workers/src/types.ts`, `workers/tests/for-you-media.test.ts`): adds `category` (via `eventCategory(title)`, matching `/api/v1/events`) and lead-image fields (`image_url`, `image_credit`, `image_link`; batched lookup clamped to first 20 IDs) on `/api/v1/feed/for-you` and `/api/v1/feed/since-last-seen` |

- Reviews: #110 approved at `d02fcf6b2104f0f3c6644d5c3a5a1a20c049a05a`
  ([comment](https://github.com/Digvijay-Bhota/ai-news-intelligence/pull/110#issuecomment-7761510589)),
  noting live CLS had to be measured on production after release; #109 got `CHANGES` on `2fbf34c`
  (category mismatch with `/api/v1/events` and unbounded D1 read cost) and then `APPROVE` on
  `16227118895228d6793b2253b3f5763c3651da45`
  ([comment](https://github.com/Digvijay-Bhota/ai-news-intelligence/pull/109#issuecomment-7762712682)).
- Targets and secrets: `workers/wrangler.toml` names Worker `ai-news-intelligence`, D1 `ai-news-db`
  (`f174571c-041a-47aa-b59b-78e67b8fe176`), KV `CACHE` (`aa49bafbadca4a8196c164d92fb883e1`) and
  no `[env.*]`; `frontend/wrangler.toml` names `frontend` with `BACKEND_API` →
  `ai-news-intelligence`. Auth account `71673e7d06ebcaee3dc383f63545b254`. Secrets by name:
  `GEMINI_API_KEY` and `HMAC_SECRET` (backend), `HMAC_SECRET` (frontend).
- Before deploy, backend served `928b4743-868e-4aef-8f5e-dcdae969a44a` (deployed
  `2026-12-15T10:47:24.007Z`, 100%) and frontend served `79fcdcf7-df15-43fa-aff1-77433e4a0206`
  (deployed `2026-12-14T13:42:26.738Z`, 100%) — the rollback targets for both.
- Pre-deploy baseline (part 1, `07:32`): `GET /api/v1/health` HTTP 200 `healthy`; pipeline jobs
  `5970`–`5972` `completed`, `events_cache` `18` written / `0` failed, TechCrunch `circuit_open`
  (`697` consecutive failures).
- D1 recovery bookmark captured in part 1 at `2026-12-16T08:41:39Z`, before backend deploy (no D1
  change planned; not re-taken in part 2):
  `00000c9e-0000003e-00005143-bb802e65f5563d19ffea2d7ae1626a3c` (not restored).
- Timing: both deploys ran inside the preferred minute `40`–`50` UTC deploy window (`08:42:05`–`08:42:20`
  in part 1, ~18 minutes before the `09:00` cron; `17:41:18`–`17:41:54` in part 2, ~18 minutes before
  the `18:00` cron).

**Deployment and interruption**:

| Step | Time (UTC) | Before | After |
|---|---|---|---|
| Backend deploy (part 1, `wrangler deploy`, no `--env`) | `08:42:05` to `08:42:20` (version `08:42:13.749`, 100% `08:42:15.162`) | `928b4743-868e-4aef-8f5e-dcdae969a44a` | `b4b34567-9da3-4fee-99d9-ed7a7372bed4` (100%) |
| Interruption | `08:54:53` (scheduled `09:40:15` wakeup) | — | Verification ended past `08:40`–`08:50`; laptop shut down before `09:40:15` fired |
| Frontend deploy (part 2, `npm run build && wrangler deploy`, no `--env`) | `17:41:18` to `17:41:54` (version `17:41:48.951`, 100% `17:41:50.236`) | `79fcdcf7-df15-43fa-aff1-77433e4a0206` | `9f5dc4b5-fec1-4b01-8854-af90341675f0` (100%) |

**Mixed-version interval (`08:42:13` to `17:41:48`, ~8 h 59 m) and backend checks**:

- New backend `b4b34567` ran with old frontend `79fcdcf7` for ~8 h 59 m with no compatibility
  errors (PR #109 added optional fields only). All 9 hourly pipeline runs during the interval
  (`pipeline_jobs` `5974`–`5982`, `09:00:07`–`17:03:15`) completed with `error_message: null`,
  `failed_stage: null`, `events_cache` `18` written / `0` failed, and `reaction_counts`
  `written: true`, with zero KV quota failures (and `topics:` KV puts succeeded at `16:50:18` and
  `17:40:47`; TechCrunch remained `down` at `698` consecutive failures). Jobs `5979`–`5982`
  (`14:00`–`17:00`) hit the external subrequest budget (`processing_stopped: true`,
  `stop_reason: "external"`). Post-part-2 job `5983` (`18:00:08`–`18:03:08`) also completed with
  `events_cache` `18` written / `0` failed.
- Part 1 backend verification (`08:42`–`08:54`, via old frontend `79fcdcf7`): `/api/v1/health` HTTP
  200 `healthy` on `b4b34567`; `/api/topics` (2,994), `/api/sources` (6), `/api/feed?limit=5` (5)
  and `/api/events` (50) all HTTP 200; `/api/feed/for-you?limit=20` HTTP 200 (`18/20` `image_url`,
  `20/20` `category` key, `13/13` overlapping items matched `/api/events` category);
  `/api/feed/since-last-seen?limit=20` HTTP 200 (`items: []`, `all_caught_up: true` for fresh
  session).
- Status check and part 2 pre-deploy checks (`16:48`–`17:41`, still via `79fcdcf7`): `/`,
  `/events`, `/foryou`, `/api/sources`, `/api/feed?limit=5`, `/api/events` and
  `/api/feed/for-you?limit=20` (`18/20` `image_url`, `20/20` `category`, `11/20` non-null) all
  HTTP 200; `/api/v1/health` HTTP 200 `healthy` at `16:48`, `17:07` and `17:40`.
- `/api/topics` slowness investigation (about `387 KB` JSON for ~`3,000` topics — `2,994`–`3,031`
  items; one `30 s` `_read_chunked` timeout then `10.68 s` at `16:50`–`16:52`, all measured from
  the supervisor's machine):
  - Warm KV (`topics:` present until `1797441618`, `17:07`–`17:08`): `2`–`6 s` across Python probes
    (`2.012 s` with TTFB `1.095 s`, `2.298 s` with TTFB `1.336 s`) and `curl` probes (`5.776 s` with
    TTFB `1.006 s`, `2.796 s` with TTFB `1.260 s`, `2.057 s` with TTFB `1.142 s`), plus one `60 s`
    `_read_chunked` `TimeoutError` on Python try 3.
  - Cold KV (`topics:` expired at `17:20:18`, probed `17:40`, then populated until `1797444647`):
    `curl` try 1 cold miss `12.840 s` (`conn=0.507 s`, `tls=3.277 s`, `ttfb=5.321 s`), try 2 warm
    `5.376 s` (`ttfb=2.165 s`), try 3 warm `4.145 s` (`ttfb=1.142 s`).
  - D1 `SELECT COUNT(*) FROM topics WHERE active = 1` took `0.71 ms` (`3,031` active rows);
    `/cdn-cgi/trace` routed `loc=IN` to European colos (`CDG`, `MAD`, `FRA`) in `0.879`–`1.010 s`.
  - Assessment: warm KV responses stalled too (up to `5.776 s` and one `60 s` timeout), though the
    cold miss (`12.840 s`) was the slowest request observed; the ~`387 KB` payload is a known factor.
    **The network cause is NOT proven** (hypothesis only): these are client-side timings from the
    supervisor's machine only; compression was not tested, no second network was tried, and no
    backend-side timing, `wrangler tail`, or direct-backend comparison was taken. Follow-ups: test
    from a phone on mobile data and examine payload size.

**Verification after part 2 frontend deploy** (`17:41:50`–`18:29`; read-only GETs only; state as of `2026-12-16T18:29Z`):

- `wrangler deployments list`: as of `2026-12-16T18:29Z`, frontend
  `9f5dc4b5-fec1-4b01-8854-af90341675f0` served 100% and backend
  `b4b34567-9da3-4fee-99d9-ed7a7372bed4` served 100% (state as of `2026-12-17T14:20:27Z`:
  frontend `9f5dc4b5` was superseded at `2026-12-16T19:20:48Z` by
  `cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a` from PR #112 / `9a07c38`, while backend `b4b34567` remains
  live).
- Live HTTP 200 checks (`curl`): `/api/v1/health` (200 `healthy` on `b4b34567`), `/`, `/events`,
  `/foryou` (SSR HTML contains `foryou-skeleton-grid`),
  `/events/83c1006c8b22f5cd7ebe67420af07d58240130d60888882f1fd62c49a39677d4` ("States file
  lawsuit against major AI companies", hero image HTTP 200), `/api/topics` (3,031), `/api/sources`
  (6), `/api/feed?limit=5` (5) and `/api/events` (50) — all HTTP 200 with no `Set-Cookie`;
  `/api/feed/for-you?limit=20` HTTP 200 (`19/20` `image_url`, `20/20` `category` key, `15/20`
  non-null, `Set-Cookie` as designed). (Note: an earlier Python `urllib` call without retries
  timed out on TLS status read.)
- **Post-Release-22 deferred matrix result** (`/mnt/devdata/ai-news-release-22-work`, measured
  before Release 23): `browser-check.mjs` passed `11/12` (`light 1280 events` failed on 1 slow lazy
  image `the-decoder.com/.../china_ai_chip.png`, which also failed `0/1` in
  `browser-rerun-light-1280-events.txt`); `foryou-check.mjs` passed `3/4` on run 1 (`light 390`
  failed run 1 with `hide=20->0` and `other=4` static JS chunks after Reset, and `dark 390` also
  observed `hide=20->0` without failing `other`) and `1/1` on the warm `light 390` rerun
  (`hide=20->19`, `4/4` total), reproducing `cls-reload-after-reset=0.176` at `1280x800` (`light`
  and `dark`, plus `0.033` with profile) that #110 fixed. The `light 390` run 1 `hide=20->0`
  behavior is the same **UNEXPLAINED and RECURRING** first-run anomaly seen in Release 23 (not a
  test artifact; Task 52 is investigating).
- **Post-Release-23 browser matrix** (`/mnt/devdata/ai-news-release-23-work`, unmodified scripts
  from release 22, Chromium `light/dark` x `390x844`/`1280x800`, 0 non-GET requests):
  - `browser-check.mjs` (`EVENT_HASH=83c1006c…`, `HOLD_MS=6000`): run 1 (`SETTLE_MS=1500` default)
    passed `5/12` — `event` passed `4/4` (`tile` visible `opacity: 1` behind pending image, loaded
    image `opacity: 1` from `platform.theverge.com`, `altIsTitle=true`, `Image: The Verge`,
    `Original: theverge.com ↗`, `cls<=0.013`) and `dark 1280 events` passed (`42/42` images,
    `cls=0.015`); the other 7 `home`/`events` cases failed only on 6–9 bottom lazy images still
    inside the `6,000 ms` hold when `SETTLE_MS=1500` ended. Re-running `PAGES=home,events` with
    `HOLD_MS=6000` and `SETTLE_MS=9000` passed **`8/8`** (`12/12` combined: `/` `23` images each,
    `cls<=0.001`; `/events` `43` images each, `cls<=0.094` at 390 and `<=0.015` at 1280; 0
    console/page/HTTP errors, 0 overflow, 0 broken images).
  - `foryou-check.mjs` (production proof for #110): run 1 passed `2/4` — **`light` and `dark
    1280` both passed with `0` CLS across all 4 measurements** (`cls-first=0`,
    `cls-reload-no-profile=0`, `cls-reload-with-profile=0`, `cls-reload-after-reset=0`, confirming
    the `0.176` desktop Reset+reload CLS is gone); `light/dark 390` failed run 1 (the first cold
    run) with an **UNEXPLAINED and RECURRING** first-run anomaly where Hide emptied/nearly emptied
    the list (`hide=20->0` in `light`, `20->1` in `dark`) and reload CLS hit `0.257`
    (`cls-reload-with-profile=0.257` in both, `cls-reload-after-reset=0.257` in `light`), alongside
    static JS chunk `other` requests (`other=4` after Reset in `light`, `other=2` after Hide in
    `dark`). Static chunk timing does not explain `hide=20->0/1` or the `0.257` reload CLS; like in
    Release 22 run 1 (`light 390`), it occurs only on the first cold run and passes warm on rerun
    (`VP=390` rerun passed **`2/2`**, `hide=20->19`, `0` CLS across all 4 checks in both `light` and
    `dark`). Not a test artifact; **Task 52 is investigating**. Expected Next `rsc` prefetches and
    lazy image GETs still occur on Hide/Reset/scroll (`0` API / `0` non-GET requests).
  - `/foryou` card images (read-only Playwright scroll check): `15/15` visible card `<img>` elements
    at `1280x800` (5 sidebar cards omit images by design; `visibleTiles=0`) and `20/20` at
    `390x844` (`visibleTiles=0`), all `naturalWidth > 0`, `0` broken/pending, all on allow-listed
    hosts (`media.thenextweb.com`, `the-decoder.com`, `images.siliconangle.com`,
    `platform.theverge.com`).
- No D1 Time Travel restore and no rollback were performed.

**Not verified** (honestly left unverified in this release):

- `/api/feed/since-last-seen?limit=20` with a non-empty returning session after the `09:00`–`18:00`
  crons (part 1 checked a fresh session at `08:53` UTC: HTTP 200, `items: []`, `all_caught_up:
  true`; non-empty item fields remain covered by PR #109's tests).
- Full local `workers/` test suite (part 1 ran `typecheck` + 3 focused files / 37 tests; Workers CI
  on `8c58a27` covered the full backend suite).
- Live `wrangler tail` during an hourly cron or `/api/topics` probe (lack of KV quota errors was
  verified from `pipeline_jobs` `5974`–`5983` `events_cache` 18/18, `reaction_counts` written, and
  `topics:` KV writes succeeding at `16:50:18` and `17:40:47`, not live console tailing).
- Authenticated/write routes (`POST /api/suggestions`, community writes, reactions, `ack-seen`,
  `read-event`, follows/preferences POSTs) and clicking into external story links (all verification
  was read-only GETs).
- `browser-check.mjs` `12/12` in a single un-split invocation (`event` `4/4` passed in run 1;
  `home,events` `8/8` passed in the `SETTLE_MS=9000` rerun) and `foryou-check.mjs` `4/4` in a
  single run (`1280` `2/2` in run 1; `390` `2/2` in rerun).
- Cause of the unexplained, recurring `390` first-run `/foryou` anomaly (`hide=20->0/1` and `0.257`
  reload CLS alongside static chunk `other` requests on the first cold run, passing warm on rerun;
  Task 52 is investigating).
- Cause of `/api/topics` slowness and timeouts (client-side timings from the supervisor's machine
  only; compression not tested, no second network tried, no backend-side timing, `wrangler tail`, or
  direct-backend comparison).

**Rollback** (not performed): newest first — `npx wrangler rollback
79fcdcf7-df15-43fa-aff1-77433e4a0206 --name frontend -m "<reason>"` then `npx wrangler rollback
928b4743-868e-4aef-8f5e-dcdae969a44a --name ai-news-intelligence -m "<reason>"`. Note: because
frontend `9f5dc4b5-fec1-4b01-8854-af90341675f0` was later superseded by
`cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a` (PR #112 / `9a07c38` at `2026-12-16T19:20:48Z`), rolling
the frontend back to `79fcdcf7…` would also undo PR #112.

**Backlog**:

- TechCrunch (`source_id: 1`) remains `down` with its circuit breaker open (`Forbidden`, `698`
  consecutive failures at `17:09` UTC).
- `/api/topics` returns ~`387 KB` JSON for ~`3,000` topics and showed `2`–`6 s` warm responses, one
  `60 s` timeout, and a `12.84 s` cold miss from the supervisor's machine (D1 `0.71 ms`); network
  cause is **not proven** (compression not tested, no second network tried). Follow-ups: test from
  a phone on mobile data and examine payload size.
- **UNEXPLAINED and RECURRING** `390x844` first-run `/foryou` anomaly (seen in Release 22 run 1
  `light 390` and Release 23 run 1 `light`/`dark 390`, only on the first cold run, passes warm on
  rerun): Hide empties/nearly empties the list (`hide=20->0/1`) and reload CLS hits `0.257`
  alongside static JS chunk `other` requests; not a test artifact; **Task 52 is investigating**.

### Release 24 (frontend only, post-hoc record) — 2026-12-16 (`9a07c3826a6bab7b88cea01cfe68cf030ae996c3`)

> **State as of `2026-12-17T14:20:27Z`:** Live frontend is `cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a`
> (100%); backend remains untouched at `b4b34567-9da3-4fee-99d9-ed7a7372bed4` (100%).

- **Source and review**: PR #112 (`feat(frontend): add a share image to page link previews`:
  `frontend/public/og.png`, `frontend/src/app/layout.tsx`, `frontend/src/lib/social-metadata.ts`,
  `frontend/tests/share-metadata.test.tsx`, adding `og.png` plus `og:image` and `twitter:image`)
  opened `2026-12-16T19:01:57Z` (`19:01Z`) and squash-merged `2026-12-16T19:07:11Z` (`19:07Z`) as
  `9a07c3826a6bab7b88cea01cfe68cf030ae996c3` (`9a07c38`) with **no independent review before
  merge** (a post-merge Claude Code review is requested). Workers CI (`49880337685`) and Frontend
  CI (`49880337715`) passed on `9a07c38`. No backend, `d1/`, or `wrangler.toml` changes.
- **Deployment and recovery baseline**:
  - Frontend only deployed as `cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a` (100% at
    `2026-12-16T19:20:48.883Z` / `19:20:48Z`), superseding `9f5dc4b5-fec1-4b01-8854-af90341675f0`.
    Deployed at minute `20` UTC — allowed (outside the `55`–`05` cron freeze), though outside the
    preferred `40`–`50` window. Backend untouched at `b4b34567-9da3-4fee-99d9-ed7a7372bed4`.
  - Rollback target: `9f5dc4b5-fec1-4b01-8854-af90341675f0` (`npx wrangler rollback
    9f5dc4b5-fec1-4b01-8854-af90341675f0 --name frontend -m "<reason>"`, not performed).
  - D1 recovery bookmark captured at `2026-12-16T19:14Z`:
    `00000cbe-00000142-00005143-b275fb4a474e4fdd37d229d975c20e89` (not restored).
- **At deploy time**: runbook smoke checks were not run at the time; `/og.png` returned HTTP `404`
  about `2 s` after deploy, then HTTP `200` `image/png` (`35,556` bytes) — probably edge
  propagation, unproven.
- **Post-hoc read-only smoke verification** (GET/HEAD only, run `2026-12-17T14:18Z`–`14:19Z` UTC,
  `0` non-GET requests):
  - `wrangler deployments list` (no `--env`): frontend `cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a` at
    100% (`2026-12-16T19:20:48.883Z`), backend `b4b34567-9da3-4fee-99d9-ed7a7372bed4` at 100%
    (`2026-12-16T08:42:15.162Z`).
  - HTTP `200` on `/`, `/events`, `/foryou`, and event page
    `/events/28ab697edeaf4c33baa665fb5fa8884928b46475744916973b7cffd17e3b5b6a` ("Google FTC
    Settlement").
  - Home page `<head>` (verified in raw HTML and Chromium DOM): `meta[property="og:image"]` is
    `https://frontend.ai-news-intelligence.workers.dev/og.png` (`1200`x`630`), `meta[name="twitter:card"]`
    is `summary_large_image`, and `meta[name="twitter:image"]` is
    `https://frontend.ai-news-intelligence.workers.dev/og.png` — both absolute `https://` URLs
    pointing at `/og.png`.
  - `GET /og.png` (succeeded on attempt 1): HTTP `200`, `Content-Type: image/png`, `35,556` bytes;
    PNG `IHDR` header reports `1200x630` pixels (ideal `1200x630` size for LinkedIn).
  - Chromium read-only check on `/` at `1280x800` and `390x844` (GET/HEAD only, `0` blocked
    non-GETs): HTTP `200`, `0` console errors, `0` page errors, `0` failed requests, `0` HTTP
    `>=400` responses, `0` horizontal overflow (`25` `main article` elements).
- **Not verified**: post-merge Claude Code review for PR #112 (requested); full `browser-check.mjs`
  / `foryou-check.mjs` matrix against `cb45c1ef` (only `/` was checked in Chromium here; `/events`,
  `/foryou`, and `/events/<hash>` were checked by HTTP 200 GET); live external LinkedIn/Twitter
  preview fetcher.

### Release 25 — 2026-12-17 (aborted before deploy): Frontend (PR #113) attempted on 2026-12-17 and aborted before deploy at 15:39 UTC because D1's daily read limit was exceeded; nothing was deployed.

### Release 26 (backend only) — 2026-12-18 (`d2ac6cc4adbd043f8d590e6e4d3994105d79cf18`)

Released PR #114 (`perf(workers): cut D1 row reads for feed, catch-up, and active-event queries (53)`,
merged `2026-12-18T08:23:59Z` as `d2ac6cc4adbd043f8d590e6e4d3994105d79cf18`, head `18ab6827848a28b856b2d240b41769bc1abe65d8`).
**Backend only**: `git diff --stat 61b9871 d2ac6cc -- workers frontend` changed only
`workers/src/db/client.ts` and `workers/tests/d1-query-row-reads.test.ts` (PR #113 `8d4542a` in
`frontend/` on `main` was intentionally not deployed here). No migration, no `d1/`, no
`wrangler.toml`, and no lockfile change. Workers CI (`50256429095`) and Frontend CI (`50256429090`)
passed on `d2ac6cc4adbd043f8d590e6e4d3994105d79cf18`. Deployed manually with Wrangler `3.114.17`
from clean, locked worktree `/mnt/devdata/ai-news-intelligence-release-d2ac6cc` pinned to `d2ac6cc`.
Local validation in `workers/`: `npm ci`, `npm run typecheck`, `77` Workers test files (`1,169`
tests, batched 2 files per run matching Workers CI), `4` ledger test files (`64` tests), and
`wrangler deploy --dry-run` (`390.21 KiB` / `85.36 KiB` gzip) all passed. Times are UTC.

- **Pre-release state and recovery baseline** (read-only):
  - Targets checked: `workers/wrangler.toml` (`ai-news-intelligence`, D1 `ai-news-db` /
    `f174571c-041a-47aa-b59b-78e67b8fe176`, KV `CACHE` / `aa49bafbadca4a8196c164d92fb883e1`, no
    `[env.*]`), `frontend/wrangler.toml` (`BACKEND_API` → `ai-news-intelligence`). Account
    `71673e7d06ebcaee3dc383f63545b254`. Secrets by name: `GEMINI_API_KEY` and `HMAC_SECRET`
    (backend), `HMAC_SECRET` (frontend).
  - Before deploy, backend served `b4b34567-9da3-4fee-99d9-ed7a7372bed4`
    (`2026-12-16T08:42:15.162Z`, 100%) — rollback target — and frontend served
    `cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a` (`2026-12-16T19:20:48.883Z`, 100%, untouched).
  - Baseline: `pipeline_jobs` id `6021` (`08:00:07Z`–`08:00:23Z`) `completed` with
    `error_message: null`. `wrangler d1 insights ai-news-db --timePeriod 1d` showed the
    pre-optimization `/api/v1/feed/for-you` candidate query averaging `86,572` rows read (`62` runs,
    `5,367,464` total reads, `68.51 ms` avg; plus `668` avg in `loadLeadImages`),
    `/api/v1/feed/since-last-seen` averaging `29,195` rows read (`36` runs, `1,051,020` total),
    and `getRecentActiveEvents(5)` averaging `14,052` rows read (`20` runs).
  - D1 Time Travel bookmark captured at `2026-12-18T08:41:04Z` before deploy:
    `00000cf3-00000002-00005145-e1f39b9ed51f91acf0c2401d566f6a15` (not restored).
- **Deployment**:
  - Backend deploy (`wrangler deploy`, no `--env`): `2026-12-18T08:41:25Z` to `08:41:37Z` (version
    created `08:41:30.934Z`, 100% active `08:41:32.187Z`, within the `40`–`48` UTC window) →
    `eb1237a7-6320-4364-9e63-4bdf4fc55c26` (100%).
  - Frontend: not deployed (remained on `cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a`). No migration.
- **Verification** (GET-only, low read usage, `9` total `/api/feed/for-you` calls, no browser matrix, no POSTs):
  - `GET https://ai-news-intelligence.ai-news-intelligence.workers.dev/api/v1/health`
    (`08:42:02Z`): HTTP `200` `healthy`, `degraded_reasons: []`,
    `deployment.version_id: "eb1237a7-6320-4364-9e63-4bdf4fc55c26"`, `deployed_at: 1797583290`,
    `sources` `6` active / `5` healthy / `1` breaker open.
  - `GET https://frontend.ai-news-intelligence.workers.dev/api/feed/for-you?limit=20` (`08:42:05Z`,
    plus 8 additional GETs at `09:07Z` = `9` total): HTTP `200`, `success: true`, `20` items
    (`total: 50`), expected JSON shape and identical field names across `items`, `meta`,
    `since_last_seen`, and lead-image fields.
  - `GET https://frontend.ai-news-intelligence.workers.dev/api/feed/since-last-seen?limit=20`
    (`08:42:05Z`, same session): HTTP `200`, `success: true`, `items: []`,
    `meta: { total_changed_events: 0, acknowledged_through: 1797583323, all_caught_up: true, limit: 20, offset: 0 }`,
    expected JSON shape and identical field names.
  - **D1 row-read reduction** (`wrangler d1 insights ai-news-db --timePeriod 1h --count 100 --sort-by reads --json`
    at `09:18Z`):
    - Windowed active-event ID probe (`SELECT e.id FROM articles_raw a ... LIMIT 50`): `2,606` avg
      rows read (`14` runs, `0.94 ms` avg).
    - Top-50 candidate projection (`WITH active_events AS (... FROM (SELECT value AS id FROM json_each(?1)) te ...)`):
      `1,467` avg rows read (`20` runs, `1.83 ms` avg).
    - Combined candidate queries dropped from **`86,572` rows/call** before to **`4,073` rows/call**
      after (`~95.3%` reduction; `~4,371` rows/call including `loadLeadImages` `296`,
      `user_event_reads` `1`, and `users` `1`), well under `20,000`.
  - **Post-`09:00 UTC` cron check** (`09:05:45Z`–`09:06:08Z`):
    - `pipeline_jobs` id `6022`: `completed` (`1797584407`–`1797584459` / `09:00:07Z`–`09:00:59Z`),
      `error_message: null`, `failed_stage: null`, `stale_jobs_recovered: 0`.
    - Sources: Ars Technica (`20`/`0`), SiliconANGLE (`30`/`0`), The Decoder (`10`/`1`), The Next
      Web (`10`/`1`), The Verge (`10`/`0`) all `healthy`; TechCrunch `down` (`circuit_open`,
      `Forbidden`, `704` consecutive failures, pre-existing).
    - Processing: `attempted: 2`, `succeeded: 2`, `failed: 0`, `deferred: 0`; briefs: `events: 5`,
      `generated: 2`, `failed: 0`; `d1_queries: 135`, `subrequests: { external: 14, kv: 27 }`,
      `events_cache: { shapes: 18, written: 18, failed: 0 }`, `reaction_counts: { written: true }`.
    - `source_health`: `5` healthy, `1` down (TechCrunch). `MAX(articles_raw.created_at)` advanced
      to `1797584412` (`09:00:12Z`).
    - `GET /api/v1/health` (`09:06:02Z`): HTTP `200` `healthy`,
      `pipeline.last_success_at: 1797584459`, `deployment.version_id: "eb1237a7-6320-4364-9e63-4bdf4fc55c26"`.
- **Not verified**: `getSinceLastSeenEvents` with non-empty returning updates (caught-up path
  verified live; non-empty path covered by PR #114 tests); live `wrangler tail`.
- **Rollback** (not performed): `npx wrangler rollback b4b34567-9da3-4fee-99d9-ed7a7372bed4 --name ai-news-intelligence -m "<reason>"`.
  Frontend untouched (`cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a`); no migration applied.

### Release 27 (frontend only) — 2026-12-18 (`d2ac6cc4adbd043f8d590e6e4d3994105d79cf18`)

Released PR #113 (`fix(foryou): prevent catch-up auto-switch from emptying feed on Hide and match mobile skeleton (52)`,
head `c154462a63845ff5f9f6f01615921f112d034dab`, merged `2026-12-17T15:02:00Z` as
`8d4542a4ce3fcdcbeda27a3594db93a824ef20c2`) from `origin/main` commit
`d2ac6cc4adbd043f8d590e6e4d3994105d79cf18`. **Frontend only**: `git diff --stat 9a07c38 d2ac6cc -- frontend/`
touched only `frontend/src/app/foryou/page.tsx` and `frontend/tests/foryou-page.test.tsx`.
No backend deploy, no migration, no `d1/` change, no `wrangler.toml` change, and no lockfile change.
Frontend CI (`50256429090`) and Workers CI (`50256429095`) passed on `d2ac6cc4adbd043f8d590e6e4d3994105d79cf18`.
Deployed manually with Wrangler `3.114.17` from clean, locked worktree
`/mnt/devdata/ai-news-intelligence-release-27` pinned to `d2ac6cc`. Local validation in `frontend/`:
`npm ci`, `npm run lint` (0 errors, 1 pre-existing `<img>` warning in `SourceChip.tsx`),
`npm run typecheck`, `npm test` (`15` files / `218` tests), `npm run test:ui` (`20` files / `205`
tests), `npm run build` (`[build-guard]` `199` build output files, `14` self-hosted font face
references, `0` leaks), and `wrangler deploy --dry-run` (`152` modules, `896.21 KiB`; Total Upload
`1201.98 KiB` / `322.38 KiB` gzip) all passed. Times are UTC.

- **Pre-release state and recovery baseline** (read-only):
  - Targets checked: `frontend/wrangler.toml` (`frontend`, `BACKEND_API` → `ai-news-intelligence`,
    no `[env.*]`), `workers/wrangler.toml` (`ai-news-intelligence`, D1 `ai-news-db` /
    `f174571c-041a-47aa-b59b-78e67b8fe176`, KV `CACHE` / `aa49bafbadca4a8196c164d92fb883e1`, no
    `[env.*]`). Account `71673e7d06ebcaee3dc383f63545b254`. Secrets by name: `GEMINI_API_KEY` and
    `HMAC_SECRET` (backend), `HMAC_SECRET` (frontend).
  - Before deploy, backend served `eb1237a7-6320-4364-9e63-4bdf4fc55c26`
    (`2026-12-18T08:41:32.187Z`, 100%, untouched) and frontend served
    `cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a` (`2026-12-16T19:20:48.883Z`, 100%) — rollback target.
  - Pre-deploy backend check (`12:39:20Z`): `GET /api/v1/health` HTTP `200` `healthy`,
    `deployment.version_id: "eb1237a7-6320-4364-9e63-4bdf4fc55c26"`.
  - D1 Time Travel bookmark captured at `2026-12-18T12:44:04Z` before deploy:
    `00000d01-0000005a-00005145-fa649f9ac1d4772245d0f1c6ba699cc8` (not restored).
- **Deployment**:
  - Frontend deploy (`wrangler deploy`, no `--env`): `2026-12-18T12:44:41Z` to `12:44:57Z`
    (version created `12:44:52.514Z`, 100% active `12:44:53.768Z`, inside the minute `40`–`48`
    UTC window) → `440bb54d-b93c-41c8-80b7-f2b390d3f168` (`100%`).
  - Backend: not deployed (remained on `eb1237a7-6320-4364-9e63-4bdf4fc55c26`). No migration.
- **Verification** (`12:45`–`13:10Z`; GET-only, `32` browser page loads across Playwright checks +
  `3` direct GETs, `0` POSTs, `0` non-GETs, `0` 500s, never clicked into stories):
  - `wrangler deployments list`: frontend `440bb54d-b93c-41c8-80b7-f2b390d3f168` (`100%`) and
    backend `eb1237a7-6320-4364-9e63-4bdf4fc55c26` (`100%`, unchanged).
  - `GET https://ai-news-intelligence.ai-news-intelligence.workers.dev/api/v1/health`: HTTP `200`
    `healthy`, `degraded_reasons: []`, `deployment.version_id: "eb1237a7-6320-4364-9e63-4bdf4fc55c26"`
    (verified post-deploy at `12:45:26Z` and post-`13:00` cron at `13:09:54Z` with
    `pipeline.last_success_at: 1797598971`).
  - `GET https://frontend.ai-news-intelligence.workers.dev/og.png`: HTTP `200`,
    `Content-Type: image/png`, `35,556` bytes.
  - `GET https://frontend.ai-news-intelligence.workers.dev/api/events`: HTTP `200`, `50` items (`47`
    with `image_url`).
  - `/mnt/devdata/ai-news-release-25-work/foryou-cards-check.mjs` (`light` × `390`/`1280` ×
    `natural`/`stubbed`, `12:45`–`12:47Z`): `4/4` pass (`cls-cold=0`, cold load `20/20`, Hide → `19`,
    Reset → `20`; `stubbed` pass `"View 5 Updates"` → `5` catch-up cards → `"Full Feed"` → `20`;
    `0` API GETs after clicks, `0` blocked non-GETs).
  - `/mnt/devdata/ai-news-release-23-work/foryou-check.mjs` (`light`/`dark` × `390`/`1280`,
    `12:47`–`12:50Z`): `4/4` pass on run 1 (`cls-first=0`, `cls-reload-no-profile=0`,
    `cls-reload-with-profile=0`, `cls-reload-after-reset=0` across all 4; `hide=20->19`;
    `minBtn=53x44`; `0` API/non-GET/other requests after clicks; `0` blocked non-GETs — the prior
    `390` reload `0.257` CLS and `hide=20->0/1` failure did not reproduce).
  - `/mnt/devdata/ai-news-release-23-work/browser-check.mjs`
    (`EVENT_HASH=28ab697edeaf4c33baa665fb5fa8884928b46475744916973b7cffd17e3b5b6a`,
    `EVENT_TITLE="Google FTC Settlement"`, `HOLD_MS=6000`, `SETTLE_MS=9000`, `13:01`–`13:08Z`):
    `12/12` pass (`light`/`dark` × `390`/`1280` × `/`, `/events`, `/events/28ab697e…`; `/`
    `cls=0/0` `25` images; `/events` `cls<=0.094/0.094` `47` images; `/events/<hash>`
    `cls<=0.01/0.01` `4/4` progressive heroes sampled before load, `altIsTitle=true`,
    `Image: The Next Web`, `Original: thenextweb.com ↗`; `0` overflow, `0` console/page/HTTP
    errors, `0` blocked non-GETs).
- **Not verified**: live non-empty `/api/feed/since-last-seen` from production data (natural pass
  had no updates; updates-exist catch-up UI exercised via local browser-context stub in
  `foryou-cards-check.mjs` and PR #113 tests); write routes and clicking into stories (all checks
  were read-only GETs).
- **Rollback** (not performed): `npx wrangler rollback cb45c1ef-9fb6-45d9-bab7-6f4bd2d6398a --name frontend -m "<reason>"`.
  Backend untouched (`eb1237a7-6320-4364-9e63-4bdf4fc55c26`); no migration applied.

Record each future release here in the same form.

### Release 28 (backend and frontend), 2026-12-31 (`95b7b79`)

Released PRs #117 (README), #118 (`POST /api/v1/events/:hash/explain` and the "Explain this simply"
button) and #119 (uptime workflow and changelog). No migration and no secret change; no rollback.

- Backend `cc4f02c0` (previous `eb1237a7`), then frontend `7599258f` (previous `440bb54d`).
- CI passed on `95b7b79`. The button was tried once on a live event page: HTTP 200, explanation and
  two terms shown.
- Health after the 08:00 UTC cron run: `200 healthy` on backend `cc4f02c0`; 6 sources active,
  5 healthy, 1 with an open circuit breaker.


### Releases of 2027-01-01 (recorded after the fact)

PRs #121 (demo video), #122 (retire the TechCrunch feed, migration `0020`), #123 (MIT license),
#124 (add Help Net Security, migration `0021`), #125 (semantic index: Vectorize index
`ai-news-articles`, migration `0022`), #126 (manifest and icons) and #129
(`ainews.pahadiroots.com.de`). No version ids or deploy times were recorded for these. The effect of
migrations `0020` to `0022` was checked on production on 2027-01-02: TechCrunch inactive, Help Net
Security active, `article_embeddings` populated (950 rows).

### Release 29 (backend and frontend), 2027-01-02 (`7b0fd39`)

Released PRs #127 (related stories), #128 (search by meaning with a word-match fallback), #130
(Cloudflare Web Analytics and the Privacy page), #131 (fewer KV writes) and #132 (lower D1 reads
and Worker requests, per-visitor limits). No migration and no rollback.

- Backend `8aff18ff-d648-4a6c-98e3-a39e5695b5c7` (deployed 09:49 UTC), then frontend
  `8c174f16-6156-4317-92b3-42734deb5e55`. Previous version ids were not recorded.
- CI passed on `7b0fd39`.
- Health at 11:20 UTC, after the 11:00 UTC cron run: `healthy` on the new backend version; 6 sources
  active, 6 healthy, no open circuit breaker.
- Analytics: the deploy run's single check found no `cloudflareinsights` in the HTML. A later browser
  check of `/privacy` found the script in the server HTML, and the beacon request returned HTTP 204.
  Cloudflare also injects a second beacon script of its own into browser page loads.
- **Not verified**: search results and related stories on the live site, and the load the site can
  take. The score thresholds (search 0.6, related stories 0.75) are still untuned first guesses.
