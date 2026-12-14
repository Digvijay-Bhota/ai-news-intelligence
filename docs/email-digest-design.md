# Email Digest & Sponsored Newsletter Design

**Status:** Design only. No email-provider account has been created, no custom domain has been purchased, and no code, database migration, or deploy is included.

The live site currently runs on Cloudflare's shared `*.workers.dev` hostname (`https://frontend.ai-news-intelligence.workers.dev/`) with zero email collection ([Privacy](../frontend/src/app/privacy/page.tsx)). Some early schema placeholders already exist in [`d1/schema.sql`](../d1/schema.sql)—`user_preferences.digest_frequency`, `user_preferences.email`, and `newsletter_queue`—and [`frontend/src/app/settings/page.tsx`](../frontend/src/app/settings/page.tsx) hides the digest UI while preserving the stored `digest_frequency` value. Because `user_preferences` stores an unverified `email` string with no verification state, consent audit fields, unsubscribe token, or suppression status, digest delivery must **not** read from `user_preferences.email` as-is.

---

## 1. Email Provider Free-Tier Comparison

Prices and limits below are **as of 2026-12-14; verify on the provider's pricing page before signing up**. Cloudflare Workers can open outbound TCP sockets via `connect()`, while outbound **port 25 (SMTP) is blocked by default**, so digest delivery should use an HTTPS REST API (`fetch`), support custom-domain DKIM/SPF/DMARC alignment, expose signed bounce/complaint webhooks, and enforce predictable hard limits.

| Provider | Free Tier Limit | Custom Domains | Key Constraints & Paid Step-Up | Fit for This Project |
|---|---|---|---|---|
| **Resend** | **3,000 emails/month**, hard cap of **100 emails/day** (resets midnight UTC; sent + inbound count; multiple `To`/`CC`/`BCC` count separately; HTTP `429` at cap) | Up to **3 custom domains** (DKIM + SPF DNS records, optional DMARC) | No overages on Free; Pro starts at **$20/mo** (50,000/mo, no daily cap); no forced footer branding *(verify before signing up)* | **Recommended Phase 1.** Clean `fetch` JSON API + batch endpoint, clean branding for an early sponsor |
| **Brevo** | **300 emails/day** (~9,000/mo if used every day; marketing/transactional sharing & rollover rules: *verify before signing up*) | Custom domain DNS auth supported (subdomains/root record options: *verify before signing up*) | Free plan adds **"Sent with Brevo"** footer (removed on paid plans); Starter starts at **$9/mo** (100k stored contacts / 2k automation limit: *verify before signing up*) | **Alternative if volume >100/day** outweighs visible Brevo footer branding |
| **Mailgun** | **100 emails/day** (hard daily cap, no overages) | **1 custom sending domain** (plus sandbox) | Free tier has **1-day event log retention** and **1 API key**; Basic starts at **$15/mo** (`1 user`, `ticket support`, and `10,000/mo` allowance: *verify before signing up*) | **Backup.** Short 1-day log retention makes debugging free-tier bounces/deliverability harder than Resend |
| **Cloudflare Email Service** | Sends only to **verified destination addresses** on Workers Free ($0) | Domain must be on Cloudflare DNS | Arbitrary-recipient **Email Sending** requires **Workers Paid** ($5/mo base; includes **3,000 emails/mo**, then **$0.35 per 1,000**; verified destination addresses remain free; as of `2026-12-14`) | **Cloudflare-native paid step-up ($5/mo)** once ready to leave provider free tiers |

*(Other options evaluated and excluded for Phase 1 as of `2026-12-14`: **Postmark** Developer free tier is capped at **100 emails/month**; **Amazon SES** closed its legacy free tier for new accounts—new AWS accounts instead get up to **$200** in general AWS Free Tier credits for a **6-month** free plan, new SES accounts default to the **Essentials** plan from `2026-07-21`, and published per-1,000 rates run **`$0.11` to `$0.23`** depending on plan and volume tier.)*

### Free-Tier Math Under Workers Limits

- **Daily vs. weekly trade-off (Resend 100/day):** A daily digest on Resend Free caps active subscribers at **~90–95/day** (leaving headroom for double-opt-in confirmations and bounce headroom). Switching the default frequency to a **weekly digest** (or staggering cohorts across weekdays) allows **~600–650 weekly subscribers** within the same 100/day ceiling if each cohort gets its own UTC day.
- **Subrequest budget ([`workers/src/tasks/run-budget.ts`](../workers/src/tasks/run-budget.ts)):** Cloudflare Workers Free enforces **50 external `fetch()` subrequests per invocation** (`EXTERNAL_SUBREQUEST_BUDGET = 40`). Sending individual `POST /emails` calls one subscriber at a time would stall at ~35 sends per cron trigger and compete with RSS ingestion/Gemini work.
  - **Design choice:** Never send digest emails inside the hourly `:00` ingestion run. Use a dedicated off-hour cron window (or paginated cursor batch capped at `<= 35` requests per run). With Resend's batch send endpoint (up to 100 messages in **1 HTTP request**, each still carrying its own `To` and per-recipient `List-Unsubscribe` header), one day's entire 100-email quota consumes **1 external subrequest**.

---

## 2. Sponsored-Digest Flow

```mermaid
flowchart LR
  CACHE["KV events_cache + D1 event_briefs<br/>(no live Gemini calls)"] --> ASM["Digest assembler<br/>(HTML + plain text)"]
  SPON["D1 digest_sponsors<br/>(labeled 'Sponsored')"] --> ASM
  SUBS["D1 digest_subscribers<br/>(confirmed + not suppressed)"] --> PLAN["Batch planner<br/>(<= free-tier daily cap)"]
  ASM --> PLAN
  PLAN -->|"HMAC-signed unsubscribe URLs"| SEND["Provider REST API<br/>(Resend batch / per-msg)"]
  SEND -->|"provider_message_id"| LEDGER["D1 digest_sends<br/>(idempotent per edition + subscriber)"]
  WH["Provider webhook<br/>(signed bounce/complaint)"] -->|"auto-suppress"| SUBS
```

1. **Edition Assembly (Deterministic, Zero Extra AI Cost):**
   - Triggered off-peak (e.g., `15 11 * * *` or `30 11 * * *` UTC, well clear of the `:00` ingestion cron and the minute `55–05` maintenance boundary in [release-runbook.md](release-runbook.md)).
   - Selects top grounded events directly from existing `events_cache` / `events` + `event_briefs` + optional topic matches (`digest_subscribers.topics_json`). Renders **multipart HTML + `text/plain`** versions so plain-text clients and corporate mail filters handle the message cleanly.
   - Assigns an immutable `edition_key` (e.g., `daily-2026-12-20` or `weekly-2026-W51`).
2. **Sponsorship Slot & Editorial Separation:**
   - Sponsors live in a dedicated `digest_sponsors` campaign table (`sponsor_name`, `disclosure_label` fixed/default `"Sponsored"`, `headline`, `body_text` capped ~200 chars, `cta_label`, `cta_url` HTTPS-only, `start_date`, `end_date`, `max_sends`, `active`).
   - Only **one** sponsor slot per digest edition (header/callout block or mid-digest slot clearly bordered and labeled **`Sponsored by <Sponsor>` / `Advertisement`**).
   - **Hard editorial firewall:** Sponsor metadata never enters Gemini prompts, `event_briefs`, or event rankings. Third-party open-tracking pixels (`1x1` images) are **prohibited** to stay consistent with the site's zero-tracker privacy posture; if a sponsor needs aggregate click metrics later, only a first-party redirect route with aggregate counter (no per-subscriber click profiling) may be offered.
   - Initial sponsor onboarding and invoicing remain manual/off-band (no payment processor inside the Worker).
3. **Idempotent Send Ledger & Suppression:**
   - Replace/supersede the unused `newsletter_queue` with two normalized tables (proposed):
     - `digest_editions` (`id`, `edition_key UNIQUE`, `frequency`, `sponsor_id`, `status`, `recipient_count`, `created_at`, `completed_at`).
     - `digest_sends` (`id`, `edition_id`, `subscriber_id`, `status` [`queued` | `sent` | `failed` | `suppressed`], `provider_message_id`, `error_class`, `sent_at`, `UNIQUE(edition_id, subscriber_id)`).
   - The `UNIQUE(edition_id, subscriber_id)` constraint guarantees cron retries or crash recoveries never email the same subscriber twice for one edition.
   - A proposed signed provider webhook endpoint (`POST /api/v1/webhooks/email`, verified with the provider's webhook signing secret) automatically sets `status = 'suppressed'` on hard bounces, repeated soft bounces, or spam complaints before any future batch selects recipients.

---

## 3. Consent, Unsubscribe & Compliance Requirements

### Consent & Double Opt-In

1. **No Backfill From Existing Anonymous State:** Existing `users` rows (anonymous `ai_news_user_id` cookies) and unverified `user_preferences.email` values must never be enrolled.
2. **Double Opt-In (Confirmed Opt-In) Is Mandatory:**
   - Reader submits email + frequency (`daily` or `weekly`) + an **unchecked** explicit consent checkbox acknowledging digest emails and optional sponsorship notices.
   - Worker hashes the normalized lowercase email (`email_hmac` or salted SHA-256 for duplicate lookup without leaking plaintext across logs), writes `status = 'pending'`, and generates a short-lived signed verification token (e.g. 24h TTL, single-use nonce).
   - Reader only transitions to `status = 'active'` after visiting the verification link and confirming (`confirmed_at`, `consent_version`, `consent_surface`, `updated_at` stored in `digest_subscribers`). Unconfirmed pending rows are pruned automatically after 72 hours.
3. **Anti-Abuse Guard on the 100/day Free Tier:**
   - An unguarded signup endpoint lets bots trigger 100+ confirmation emails and burn the daily free-tier quota in seconds. Signup must be rate-limited per IP and per normalized email hash (plus CAPTCHA/Turnstile or strict daily confirmation-send cap reserving headroom for live subscriber digests).
4. **Privacy Policy Update & Deletion:**
   - Before any email input goes live, update [`frontend/src/app/privacy/page.tsx`](../frontend/src/app/privacy/page.tsx) to disclose: what is stored (`email`, frequency, opt-in timestamp, send status), the transactional email provider as sub-processor, retention of suppression hashes after unsubscribe, and how to delete/export data.
   - Keep `digest_subscribers` decoupled from `ai_news_user_id` cookie history by default so browsing/community activity stays pseudonymous unless the reader explicitly opts into personalized digest topics.

### Unsubscribe & Deliverability Standards

1. **RFC 8058 One-Click Unsubscribe (Recommended now; required once we are a bulk sender):**
   - Gmail enforces one-click unsubscribe for bulk senders (~5,000 messages/day to personal Gmail accounts, marketing mail); Yahoo requires it for marketing mail without publishing a fixed numeric volume threshold. Even at <=100 emails/day (below Gmail's bulk-sender line), supporting RFC 8058 from day one is recommended and required before scaling past bulk thresholds.
   - Every digest email must include both headers and satisfy both RFC 8058 validity rules:
     - `List-Unsubscribe: <https://<domain>/api/digest/unsubscribe?token=<signed_token>>`
     - `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
     - **DKIM header coverage:** Both `List-Unsubscribe` and `List-Unsubscribe-Post` must be included in the DKIM signature's `h=` header list.
     - **No auth or redirect on POST:** Expose an unauthenticated, login-free `POST /api/digest/unsubscribe` route (proposed) that needs no cookies or login, does **not** redirect, accepts `List-Unsubscribe=One-Click` + the signed token, marks the subscriber `unsubscribed` immediately (HTTP `200`/`202`), and records `unsubscribed_at`—well inside Gmail/Yahoo's **48-hour** requirement.
   - **Scanner-safe confirmation page (`GET`):** `GET /api/digest/unsubscribe?token=<signed_token>` **never** changes state; it renders an HTML confirmation page with a submit button that does **not** auto-submit (protecting readers from JS-running link scanners). Only a `POST`—either the mailbox client's one-click `POST` or clicking that form button—unsubscribes.
   - Signed unsubscribe tokens must remain valid for at least **30 days** after an edition is sent (CAN-SPAM floor), using a stateless HMAC token bound to `subscriber_id` + version counter so rotating or deleting stale DB tokens never breaks old footers.
2. **Sponsored / Commercial Email Rules (CAN-SPAM & GDPR):**
   - **Truthful headers & timely opt-out:** Clear `From` name (`AI News Intelligence`), accurate non-deceptive subject lines, explicit **`Sponsored`** labeling on any paid placement, and opt-outs honored within CAN-SPAM's legal maximum of **10 business days** (satisfied automatically by immediate/`48h` one-click opt-out).
   - **Physical postal address:** CAN-SPAM requires a valid physical postal address on commercial/sponsored newsletters—specifically **a street address, a registered P.O. box, or a registered private mailbox**—before sending the first sponsored digest (do **not** expose a personal home address in public email footers).
   - **Suppression over deletion:** When a reader unsubscribes or complains, keep a minimal suppression tombstone (e.g., hashed email + `suppressed_at`, or remove plaintext email if GDPR erasure is requested while retaining the irreversible SHA-256 hash so they cannot be accidentally re-added via stale backups/lists).
   - **Reputation thresholds:** Enforce TLS transport, aligned SPF/DKIM/DMARC, and monitor complaint rate (`< 0.1%` target; `< 0.3%` hard ceiling under Gmail/Yahoo sender guidelines).

---

## 4. What Waits for the Custom Domain Purchase vs. What Can Proceed Before

Sending digests from `frontend.ai-news-intelligence.workers.dev` (or a provider sandbox domain) is blocked by mailbox authentication rules and sender branding: transactional email providers require DNS records you own to sign DKIM/DMARC for `From: digest@<domain>`.

| Workstream | Status Before Domain Purchase | Blocked Until Domain Purchase? | Details |
|---|---|---|---|
| **Custom DNS & Email Auth (`SPF`, `DKIM`, `DMARC`, `MAIL FROM`)** | Blocked | **Yes** | Shared `*.workers.dev` cannot host custom TXT/CNAME records for SPF/DKIM/DMARC alignment or verify ownership in Resend / Brevo / Mailgun. |
| **Frontend Routing on `<domain>` + Aligned Links** | Blocked | **Yes** | Confirmation, preference, and RFC 8058 `List-Unsubscribe` HTTPS URLs should match the sending root/subdomain (`<domain>`) so mailbox providers see domain alignment and avoid phishing flags. |
| **Provider Account Domain Verification & Live Webhooks** | Blocked | **Yes** | Setting up Resend/Brevo production sending domain verification, webhook signing secret (`HMAC`/Svix), and bounce handling against live domain DNS. |
| **CAN-SPAM Physical Mailing Address & Privacy Page Launch** | Prep only | **Yes (before live sponsored send)** | Rent/assign a registered P.O. Box, registered private mailbox, or business street address; update `/privacy` and expose live email capture UI only once domain + provider verification succeed. |
| **D1 Schema Migration (`digest_subscribers`, `digest_sponsors`, `digest_editions`, `digest_sends`)** | Ready to build behind flag | No | Can be designed and tested in local Miniflare/Vitest now (note: keep dormant until email feature flag is enabled; clean up/deprecate unverified `user_preferences.email` and legacy `newsletter_queue`). |
| **Digest Assembler, HTML/Text Templates & Sponsor Card Layout** | Ready to build behind flag | No | Deterministic assembly from `events_cache` + `event_briefs` + `digest_sponsors`, testable offline with snapshots and `0` live Gemini calls. |
| **Tokenized Double-Opt-In & RFC 8058 `POST /api/digest/unsubscribe` Endpoints** | Ready to build behind flag | No | HMAC signing/verification, scanner-safe `GET` vs `POST` flow, idempotent `digest_sends` ledger, and anti-abuse rate limits can all be tested against mocked provider HTTP calls in Workers CI. |
| **Sponsorship Terms & Editorial Separation Spec** | Complete here | No | Pricing/sponsorship slot cap (1/edition, labeled `"Sponsored"`, no tracking pixels) requires no domain to define. |
