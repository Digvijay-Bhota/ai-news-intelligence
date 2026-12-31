# Case study: "Explain this simply"

**Project:** [AI News Intelligence](https://frontend.ai-news-intelligence.workers.dev/) · Next.js (vinext), TypeScript, Cloudflare Workers, D1, KV, Google Gemini

## Problem

An event page is dense: summary, developments, entities, source perspectives. A reader new to the topic needs a way in. They now open a story and press one button to get three or four plain sentences, plus up to three hard words explained.

## Constraints

- Everything runs on free tiers.
- The hourly news pipeline uses the same Gemini quota, so reader clicks must not be able to exhaust it.
- The source text comes from third-party feeds, so it cannot be trusted as instructions.

## Design

```mermaid
flowchart LR
  B["Button"] --> F["Frontend Worker signs the request"]
  F --> W["Backend Worker"]
  W --> C{"In KV cache?"}
  C -->|yes| A["Return it"]
  C -->|no| L["Per-visitor limit, then daily cap"]
  L --> G["Gemini Flash-Lite, with model fallback"]
  G --> V["Validate output"]
  V --> S["Store in KV for 7 days"] --> A
```

| Decision | Why |
|---|---|
| Generate on click, not in the hourly job | Spends quota only on stories people actually want explained |
| Cache key includes the brief's article fingerprint | One generation per version of a story; new coverage gets a new key, so nothing needs deleting |
| Limits apply only on a cache miss: 5 per hour per visitor, 30 per day site-wide | Cached answers stay available when the caps are reached |
| Input is the stored brief, not raw articles | Shorter prompt, and the text was already validated against its sources |
| Check the model's JSON; drop any "hard word" that is not in the brief | Cheap, deterministic guard against invented terms |
| Fail with a clear message and cache nothing | A bad answer is never served to later readers |

## Testing

14 tests: the backend against a local D1 with Gemini mocked (caching, signature check, both limits, invalid output), the signing proxy, and the button.

## Trade-offs and next steps

- Two readers who click at the same moment on an uncached story can both trigger a generation. The daily cap bounds the cost; a Durable Object lock would remove it.
- The checks confirm the answer's shape, not its truth, so the page labels it as AI-written and keeps the sources next to it.
