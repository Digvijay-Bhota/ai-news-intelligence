# Discussion Feature Audit & Reactions Design

## 1. What Exists
- **Endpoints (`workers/src/router.ts:1409-1464, 1508-1605`, BFF in `frontend/src/utils/community-bff.ts`):**
  - Public/cookie-signed: `GET/PATCH /api/v1/community/profile`, `GET/POST /api/v1/events/:hash/community`, `GET /api/v1/events/:hash/community/intelligence`, `GET/POST /api/v1/community/posts/:postId/replies`, `PATCH/DELETE /api/v1/community/posts/:postId`, `PUT/DELETE /api/v1/community/posts/:postId/vote`, `POST /api/v1/community/posts/:postId/report`, `GET /api/v1/community/me/interactions`.
  - Internal token-auth: `POST .../community/intelligence/generate`, `GET .../signals/candidates`, `POST .../signals/:id/review`, `POST /internal/v1/community/posts/:postId/moderate`.
- **Tables (`d1/schema.sql:227-242, 393-486`):** `users`, `user_profiles`, `community_posts`, `community_votes`, `community_reports`, `moderation_audits`, `community_metrics_snapshots`, `community_signals`, `community_signal_evidence`, `community_signal_reviews`, `community_signal_generation_state`.
- **Capabilities & UI entry points:** `CommunityDiscussion.tsx` and `CommunityPulse.tsx` (on `frontend/src/app/events/[hash]/page.tsx:293`) let visitors view/create top-level posts (`LIMIT 50`), view/create depth-1 replies (`LIMIT 100`), upvote, edit/delete posts, report posts, and view metrics/AI signals. `/settings` (`frontend/src/app/settings/page.tsx`) displays `public_id` and edits `display_name`.
- **Live count (remote D1 `SELECT`):** `8` posts (`8` active/visible) across `2` events.

## 2. Identity & Abuse Controls
- **Identity (`frontend/src/lib/session.ts:4-19`):** Random 1-year `ai_news_user_id` UUID cookie (`HttpOnly`, `SameSite=Lax`), HMAC-bound as `X-Authenticated-User-Id`; clearing cookies mints a new user ID.
- **Rate limits (`workers/src/middleware/rate-limit.ts`, `workers/src/utils/rate-limiter.ts:12`):** Every community route uses `applyPublicRateLimit` (`100` req/min per client IP in D1 `rate_limit_logs`), not `applyClientRateLimit`; a single IP can post 100 times/min.
- **Length limits (`workers/src/community.ts:21-25,124,178,197`):** Post/reply `body` trimmed non-empty `<= 5,000` chars (64 KB request limit); `display_name` `3-30` unicode letters/numbers/spaces/`-`/`_` (`router.ts:1215-1220`); `report.reason` (`community.ts:247`) has no char limit.
- **HTML, spam, links:** `body` is stored verbatim (React renders text nodes safely in `CommunityDiscussion.tsx:245,312`, preventing XSS in UI, but raw HTML/tags remain in API JSON and Gemini prompts); zero URL, duplicate, cooldown, or spam filtering.
- **Moderation & delete (`community.ts:211-265,305-346`):** Owners can edit active top-level posts and soft-delete (`status='deleted'`, logged in `moderation_audits`). `>=5` reports auto-set `flagged`, which stays visible (`IN ('active','flagged')`); only the internal moderate route sets `hidden`/`deleted`.
- **Stale/resolved events (`d1/schema.sql:61,395`):** Events stay in D1 (`ON DELETE CASCADE`); `community.ts:82,129` neither checks `events.status` nor locks old events, so posts stay readable and writable indefinitely.

## 3. Privacy & Truthfulness
- **Stored per post (`d1/schema.sql:393-406`, `community.ts:149-152,219-223`):** Post UUID, `event_id`, `user_id`, `parent_id`, verbatim `body`, `status`, optional anchor (`type`/`id`), timestamps, and `edit_count` (plus `votes`, `reports`, and `moderation_audits`). Request IPs live only in `rate_limit_logs` (pruned after >= 24h) and are unlinked from `user_id`.
- **Privacy page check (`frontend/src/app/privacy/page.tsx:18-51,80`):** Accurately discloses the 1-year cookie, public posts, votes, reports, display name, Gemini summarization (`community-signal-generator.ts:21` sends text + salted hash), and IP rate logs. Two small gaps: passive `GET` community reads eagerly mint the cookie (`community-bff.ts:14`), and post deletion keeps `body` and `user_id` in D1 (`privacy` notes no self-service deletion overall).

## 4. Gaps Ranked by Risk
1. **High — New-visitor FK failures (`workers/src/community.ts:150`, `d1/schema.sql:396`):** Creating posts, replies, votes, or reports inserts `user_id` referencing `users(id)` without calling `getOrCreateUser(userId)`.
2. **High — `Set-Cookie` on `public` cached GETs (`frontend/src/utils/community-bff.ts:14`, `frontend/src/app/api/v1/events/[hash]/community/route.ts:9`):** Unconditional `getOrCreateUserId` runs on `s-maxage=60/300` GET responses, risking cache bypass or cookie leaks.
3. **High — No write throttling or anti-abuse (`workers/src/router.ts:1531`, `workers/src/utils/rate-limiter.ts:12`):** Sharing the `100/min` IP read limit lets one IP + cookie reset flood posts or auto-flag any post via 5 reports.
4. **Medium — Flagged stays visible & replies bypass parent status (`workers/src/community.ts:95,165`):** `status IN ('active','flagged')` exposes reported posts, `handleGetCommunityReplies` ignores hidden/deleted parents, and `computeCommunityMetrics` (`workers/src/community.ts:410`) is unscheduled in `orchestrator.ts`.
5. **Medium — Unwired interaction state & UI gaps (`frontend/src/components/CommunityDiscussion.tsx:251,270-280`):** Hardcoded `handleVote(..., false)` prevents un-voting (`me/interactions` unused); Edit/Delete show on non-owned posts; replies omit Edit/Report.
6. **Medium — Raw HTML & unbounded report reason (`workers/src/community.ts:123,247`, `workers/src/tasks/community-signal-generator.ts:114`):** Unsanitized `body` enters Gemini prompts and API output; `report.reason` lacks a character cap.
7. **Low — Soft-delete retains body & actor UUID (`workers/src/community.ts:219-223`, `frontend/src/app/privacy/page.tsx:80`):** Deleted post text and `user_id` remain in D1 despite deletion action.
8. **Low — Stale UI placeholder & open writes on resolved events (`frontend/src/app/events/[hash]/page.tsx:287-292`, `workers/src/community.ts:129`):** Empty Phase 12E box sits above discussions; stale/resolved events still accept posts.

## 5. Design: Post Likes/Dislikes & Story Reactions (Zero-Code Proposal)
- **Closed sets & rule:**
  - **Posts:** binary `like` / `dislike` (`community_votes.vote_type` restricted to `'like' | 'dislike'`), one active vote per `(post_id, user_id)`, changeable via overwrite or removable.
  - **Stories (events):** 4 subtle reactions (`insightful` 💡, `important` 📌, `watching` 👀, `skeptical` 🤔 — rendered as muted glyphs, counts shown only when `>0`), one active reaction per `(event_id, user_id)`, changeable or removable.
- **Table sketch:**
  - `community_votes` (evolve existing): `post_id` (PK), `user_id` (PK, FK `users`), `vote_type` (`'like'|'dislike'`), `created_at`, `updated_at`; index `(post_id, vote_type)`.
  - `event_reactions` (new): `event_id` (PK, FK `events` cascade), `user_id` (PK, FK `users` cascade), `reaction` (CHECK 4-value closed set), `created_at`, `updated_at`; index `(event_id, reaction)`. Handlers ensure `getOrCreateUser(userId)` before writes.
- **Endpoints & rate limits:**
  - `PUT` / `DELETE /api/v1/community/posts/:postId/vote` (`vote: 'like' | 'dislike'`); `PUT` / `DELETE /api/v1/events/:hash/reactions` (`reaction`); extend `GET /api/v1/community/me/interactions` (`private, no-store`) to return the visitor's vote map + event reaction.
  - Apply `applyClientRateLimit` at **30 writes/hour per IP** per endpoint (prevents D1 write bursts while allowing toggling); also gate report writes at **10/hour per IP** and posts/replies at **10/hour per IP**.
- **D1 write cost/day (votes + reactions + user upsert + `rate_limit_logs` upsert):**
  - Assuming ~15% of visitors engage with ~2 vote/reaction writes (~0.3 reactions/visitor; worst case all visitors react once = ~3 writes/visitor including first-time `users` + `rate_limit_logs`):
  - **100 visitors/day:** ~30 reaction/vote rows + ~15 `users` + ~30 `rate_limit_logs` = **~75 D1 writes/day** (<=300 worst-case).
  - **1,000 visitors/day:** ~300 reaction/vote rows + ~150 `users` + ~300 `rate_limit_logs` = **~750 D1 writes/day** (<=3,000 worst-case; <3% of 100k free-tier daily writes).
- **Zero-D1-read KV caching plan:**
  - Extend hourly `precomputeEventsCache` (`workers/src/utils/events-cache.ts`) with **1 aggregate `GROUP BY` query** over `event_reactions` (`+1` D1 statement inside the existing `555/600` internal cap -> `20` subrequests total, **0 extra KV puts/keys**), embedding `reaction_counts` on every item in the existing 18 `active_events:*` KV payloads.
  - Cache `GET /events/:hash/community` post lists (with `likes`/`dislikes` counts) in KV (`event_community:{hash}`, refreshed on post/reply/vote or 5-min TTL) and include story `reaction_counts` in `event_detail:{hash}` KV (or refresh on write/hourly precompute).
  - Only mint/send the `ai_news_user_id` cookie on mutating requests and only call `me/interactions` when the visitor already holds the cookie (plus skip D1 `applyPublicRateLimit` writes on KV-served public reads if strict zero-D1 public page views are desired). Anonymous reads hit KV only -> **0 D1 reads**.

## 6. Reactions API contract (backend, task 37)
All routes are signed like the other community routes (the HMAC covers `pathname + search`; `X-Authenticated-User-Id` carries the visitor). Success: `{"success":true,"data":...}`; error: `{"success":false,"error":"..."}`. The existing `/community/posts/:id/vote` routes are unchanged.
- **Reaction ids** (one reaction per visitor per target). `target_type` `story` (`target_id` = event hash): `insightful` 💡, `important` 📌, `watching` 👀, `skeptical` 🤔. `post` (`target_id` = post or reply id): `like` 👍, `dislike` 👎.
- `PUT /api/v1/reactions`, body `{"target_type","target_id","reaction"}` sets or changes it. 200 `data` = `{"target_type","target_id","reaction"}`.
- `DELETE /api/v1/reactions`, body `{"target_type","target_id"}` removes it (200 even if there was none). 200 `data` = `{"target_type","target_id","reaction":null}`. Both are `Cache-Control: private, no-store`.
- `GET /api/v1/reactions/mine?targets=story:<hash>,post:<id>` (signed, at most 50 targets, private): `data` = `{"reactions":{"story:<hash>":"insightful"}}`; a target without a reaction is absent. This is a separate route; `me/interactions` is unchanged.
- `GET /api/v1/reactions/counts?targets=story:<hash>,post:<id>` (public, no signature, at most 100 targets, `public, s-maxage=60`): `data` = `{"counts":{"story:<hash>":{"insightful":2,"important":0,"watching":0,"skeptical":1},"post:<id>":{"like":0,"dislike":0}},"generated_at":<unix seconds or null>}`. Every id of the type is always present; an unknown target or a missing KV value is zeros (`generated_at` null).
- Counts come from KV, refreshed at the end of each hourly run, for the events in the precomputed lists and their visible posts only; others show zeros. After a write, update the displayed count locally and use `mine` for the saved state.
- **Errors:** 400 invalid `target_type`, `target_id` or `reaction` (a story reaction on a post or the reverse), bad JSON, non-object body, or a missing, repeated, malformed or over-cap `targets`; 401 unsigned or bad signature (PUT, DELETE, `mine`); 403 post hidden or deleted; 404 story or post not found; 429 after 60 writes an hour per client (PUT and DELETE share it), with a `Retry-After` header in seconds.
