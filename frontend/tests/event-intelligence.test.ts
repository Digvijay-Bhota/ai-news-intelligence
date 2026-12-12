/**
 * Event Intelligence — ranking, claim-comparison summary, caching, and rate-limit tests.
 * All API calls are mocked; no network or production access.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildIntelligenceItem,
  clearEventIntelligenceCache,
  EventIntelligenceRateLimitError,
  loadEventIntelligence,
  MAX_DETAIL_REQUESTS,
  rankActiveEvents,
  summarizeClaimComparisons,
} from '../src/lib/eventIntelligence';
import type { ClaimComparison, EventDetailResponse, EventSummary } from '../src/types';

const NOW = 1_800_000_000;
const HOUR = 3600;

function makeSummary(hash: string, overrides: Partial<EventSummary> = {}): EventSummary {
  return {
    hash,
    title: `Event ${hash}`,
    description: `Description for ${hash}.`,
    severity: 'medium',
    started_at: null,
    article_count: 2,
    source_count: 2,
    first_published_at: NOW - 4 * HOUR,
    last_published_at: NOW - HOUR,
    freshness: 'active',
    ...overrides,
  };
}

function makeDetail(
  hash: string,
  overrides: Partial<EventDetailResponse['data']> = {}
): EventDetailResponse {
  return {
    success: true,
    data: {
      event: {
        hash,
        title: `Event ${hash}`,
        description: `Description for ${hash}.`,
        severity: 'high',
        started_at: null,
        last_published_at: NOW - HOUR,
        freshness: 'active',
      },
      coverage: {
        total_articles: 3,
        total_sources: 2,
        first_published_at: NOW - 5 * HOUR,
        last_published_at: NOW - HOUR,
        sources: [
          { name: 'The Verge', article_count: 2, first_published_at: NOW - 5 * HOUR },
          { name: 'Ars Technica', article_count: 1, first_published_at: NOW - HOUR },
        ],
      },
      intelligence: {
        topic_count: 1,
        unique_topics: ['AI'],
        days_active: 1,
        coverage_density: 3,
        top_source: 'The Verge',
      },
      brief: {
        summary: `Grounded brief summary for ${hash}.`,
        why_it_matters: `Why ${hash} matters.`,
        key_developments: ['Key update.'],
        key_entities: [],
        uncertainties: [],
        source_references: [{ article_id: 1, claim_context: 'Context' }],
      },
      brief_metadata: {
        version: 1,
        status: 'completed',
        generated_at: NOW - 1800,
        model: 'gemini-2.5-flash',
        article_fingerprint: 'fp',
        article_count: 3,
        source_count: 2,
        is_stale: false,
        unincorporated_article_count: 0,
      },
      latest_attempt: null,
      narrative_delta: null,
      narrative_delta_metadata: null,
      claim_comparisons: [
        {
          claim: `Shared factual claim for ${hash}.`,
          status: 'consensus',
          sources: [
            { source_id: 1, source_name: 'The Verge', position: 'Confirmed.', article_ids: [1] },
          ],
        },
      ],
      claim_comparison_metadata: null,
      change_summary: null,
      articles: [],
      ...overrides,
    },
  };
}

function makeListResponse(items: EventSummary[]) {
  return {
    success: true,
    data: {
      items,
      summary: {
        total: items.length,
        developing: items.filter(i => i.freshness === 'developing').length,
        active: items.filter(i => i.freshness === 'active').length,
        stale: items.filter(i => i.freshness === 'stale').length,
      },
    },
  };
}

beforeEach(() => {
  clearEventIntelligenceCache();
});

afterEach(() => {
  clearEventIntelligenceCache();
  vi.restoreAllMocks();
});

describe('rankActiveEvents', () => {
  it('places active/developing events before stale and favors recent multi-source coverage', () => {
    const items = [
      makeSummary('stale-big', { freshness: 'stale', source_count: 6, article_count: 10, last_published_at: NOW - 72 * HOUR }),
      makeSummary('single-fresh', { freshness: 'active', source_count: 1, article_count: 1, last_published_at: NOW - 300 }),
      makeSummary('single-older', { freshness: 'active', source_count: 1, article_count: 1, last_published_at: NOW - 5 * HOUR }),
      makeSummary('multi-developing', { freshness: 'developing', source_count: 3, article_count: 4, last_published_at: NOW - HOUR }),
    ];

    const ranked = rankActiveEvents(items, NOW);
    expect(ranked.map(r => r.hash)).toEqual([
      'multi-developing',
      'single-fresh',
      'single-older',
      'stale-big',
    ]);
  });
});

describe('summarizeClaimComparisons', () => {
  it('classifies consensus, disputed, mixed, evolving, unconfirmed, and empty lists', () => {
    expect(summarizeClaimComparisons(null).state).toBe('none');
    expect(summarizeClaimComparisons([]).state).toBe('none');

    const consensus: ClaimComparison[] = [
      { claim: 'Claim A', status: 'consensus', sources: [] },
    ];
    expect(summarizeClaimComparisons(consensus)).toMatchObject({
      state: 'agree',
      consensusCount: 1,
      disputedCount: 0,
      sampleClaim: 'Claim A',
    });

    const disputed: ClaimComparison[] = [
      { claim: 'Claim B', status: 'disputed', sources: [] },
    ];
    expect(summarizeClaimComparisons(disputed)).toMatchObject({
      state: 'differ',
      disputedCount: 1,
      sampleClaim: 'Claim B',
    });

    const mixed: ClaimComparison[] = [
      { claim: 'Claim A', status: 'consensus', sources: [] },
      { claim: 'Claim Disputed', status: 'disputed', sources: [] },
    ];
    expect(summarizeClaimComparisons(mixed)).toMatchObject({
      state: 'mixed',
      consensusCount: 1,
      disputedCount: 1,
      sampleClaim: 'Claim Disputed',
    });

    expect(summarizeClaimComparisons([{ claim: 'Claim E', status: 'evolving', sources: [] }]).state).toBe('evolving');
    expect(summarizeClaimComparisons([{ claim: 'Claim U', status: 'unconfirmed', sources: [] }]).state).toBe('unconfirmed');
  });
});

describe('buildIntelligenceItem', () => {
  it('honestly marks single-source vs multi-source and avoids inventing missing fields', () => {
    const single = makeSummary('s1', { source_count: 1, article_count: 1, description: null });
    const builtSingle = buildIntelligenceItem(single, null);
    expect(builtSingle.coverageTier).toBe('single-source');
    expect(builtSingle.description).toBeNull();
    expect(builtSingle.briefSnippet).toBeNull();
    expect(builtSingle.agreement.state).toBe('none');
    expect(builtSingle.topSources).toEqual([]);

    const multi = makeSummary('m1', { source_count: 2, article_count: 3 });
    const detail = makeDetail('m1');
    detail.data.brief_metadata!.is_stale = true;
    const builtMulti = buildIntelligenceItem(multi, detail.data);
    expect(builtMulti.coverageTier).toBe('multi-source');
    expect(builtMulti.briefSnippet).toBe('Grounded brief summary for m1.');
    expect(builtMulti.briefIsStale).toBe(true);
    expect(builtMulti.topSources).toEqual(['The Verge', 'Ars Technica']);
  });
});

describe('loadEventIntelligence', () => {
  it('caps detail requests at MAX_DETAIL_REQUESTS (8) and caches responses within TTL', async () => {
    const items = Array.from({ length: 12 }, (_, i) =>
      makeSummary(`e${i + 1}`, { last_published_at: NOW - (i + 1) * 600 })
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/events?')) {
        return new Response(JSON.stringify(makeListResponse(items)), {
          status: 200,
          headers: { 'X-RateLimit-Limit': '100', 'X-RateLimit-Remaining': '80' },
        });
      }
      const hash = url.split('/').pop()!;
      return new Response(JSON.stringify(makeDetail(hash)), {
        status: 200,
        headers: { 'X-RateLimit-Limit': '100', 'X-RateLimit-Remaining': '70' },
      });
    });

    const first = await loadEventIntelligence({ fetchFn: fetchMock, nowMs: NOW * 1000 });
    expect(first.fromCache).toBe(false);
    expect(first.detailBudgetUsed).toBe(MAX_DETAIL_REQUESTS);
    expect(fetchMock).toHaveBeenCalledTimes(1 + MAX_DETAIL_REQUESTS);
    expect(first.items.slice(0, MAX_DETAIL_REQUESTS).every(i => i.detailLoaded)).toBe(true);
    expect(first.items.slice(MAX_DETAIL_REQUESTS).every(i => !i.detailLoaded)).toBe(true);

    // Subsequent call within 5m TTL uses cached results with zero network calls.
    const second = await loadEventIntelligence({ fetchFn: fetchMock, nowMs: NOW * 1000 + 60_000 });
    expect(second.fromCache).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1 + MAX_DETAIL_REQUESTS);
  });

  it('respects X-RateLimit-Remaining headroom and halts detail batching on 429', async () => {
    const items = Array.from({ length: 6 }, (_, i) => makeSummary(`r${i + 1}`));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/events?')) {
        return new Response(JSON.stringify(makeListResponse(items)), {
          status: 200,
          headers: { 'X-RateLimit-Limit': '100', 'X-RateLimit-Remaining': '5' },
        });
      }
      return new Response(JSON.stringify({ error: 'Too Many Requests' }), {
        status: 429,
        headers: { 'X-RateLimit-Remaining': '0', 'Retry-After': '30' },
      });
    });

    const result = await loadEventIntelligence({ fetchFn: fetchMock, nowMs: NOW * 1000 });
    // Remaining 5 minus reserve 2 = at most 3 detail requests attempted, halted on 429.
    expect(result.detailBudgetUsed).toBe(3);
    expect(result.rateLimited).toBe(true);
    expect(result.items).toHaveLength(6);
  });

  it('throws EventIntelligenceRateLimitError when /api/events returns 429', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'Too Many Requests' }), {
        status: 429,
        headers: { 'Retry-After': '45' },
      })
    );

    await expect(loadEventIntelligence({ fetchFn: fetchMock, nowMs: NOW * 1000 })).rejects.toThrow(
      EventIntelligenceRateLimitError
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
