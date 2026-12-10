import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  STALE_AFTER_SECONDS,
  hasCompletedBrief,
  preselectCandidates,
  selectStories,
  toBriefingStory,
  loadDailyBriefing,
} from '../src/lib/dailyBriefing';
import { getBriefUpdateNotice } from '../src/lib/briefStatus';
import type { EventDetailResponse, EventSummary } from '../src/types';

const NOW = 1_765_000_000;

function makeSummary(
  hash: string,
  overrides: Partial<EventSummary> = {}
): EventSummary {
  return {
    hash,
    title: `Story ${hash}`,
    description: `Description for ${hash}`,
    severity: 'high',
    started_at: NOW - 7200,
    article_count: 5,
    last_published_at: NOW - 1800,
    freshness: 'active',
    source_count: 3,
    topics: ['Models'],
    sources: ['Wire A', 'Wire B'],
    ...overrides,
  };
}

function makeDetail(
  hash: string,
  overrides: Partial<EventDetailResponse['data']> = {}
): EventDetailResponse['data'] {
  return {
    event: {
      hash,
      title: `Story ${hash}`,
      description: `Description for ${hash}`,
      severity: 'high',
      started_at: NOW - 7200,
      last_published_at: NOW - 1800,
      freshness: 'active',
    },
    coverage: {
      total_articles: 5,
      total_sources: 3,
      first_published_at: NOW - 7200,
      last_published_at: NOW - 1800,
      sources: [
        { name: 'Wire A', article_count: 3, first_published_at: NOW - 7200 },
        { name: 'Wire B', article_count: 2, first_published_at: NOW - 3600 },
      ],
    },
    intelligence: {
      topic_count: 1,
      unique_topics: ['Models'],
      days_active: 1,
      coverage_density: 2.5,
      top_source: 'Wire A',
    },
    brief: {
      summary: `Last successful v1 summary for ${hash}.`,
      why_it_matters: 'Important release across major AI labs.',
      key_developments: ['Updated weights released'],
      key_entities: [{ name: 'Acme Labs', type: 'organization', relevance: 'Developer' }],
      uncertainties: ['Licensing terms under review'],
      source_references: [{ article_id: 101, claim_context: 'Initial report' }],
    },
    brief_metadata: {
      version: 1,
      status: 'completed',
      generated_at: NOW - 3600,
      model: 'gemini-3.5-flash-lite',
      article_fingerprint: 'fp-v1',
      article_count: 3,
      source_count: 2,
      is_stale: true,
      unincorporated_article_count: 2,
    },
    latest_attempt: {
      version: 1,
      status: 'completed',
      attempted_at: NOW - 3600,
      article_fingerprint: 'fp-v1',
      article_count: 3,
      source_count: 2,
      error_class: null,
    },
    narrative_delta: null,
    claim_comparisons: [],
    change_summary: null,
    articles: [
      {
        id: 101,
        external_id: 'a-101',
        title: 'Primary article',
        url: 'https://example.com/101',
        summary: 'Summary 101',
        source: 'Wire A',
        published_at: NOW - 1800,
        category: null,
        topics: ['Models'],
        events: [{ title: `Story ${hash}`, hash }],
      },
    ],
    ...overrides,
  };
}

describe('Daily Briefing Last-Known-Good Selection & Freshness Boundaries', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps story visible and maps status notices for completed v1 -> failed/deferred/generating v2', () => {
    const failedDetail = makeDetail('e-fail', {
      latest_attempt: {
        version: 2,
        status: 'failed',
        attempted_at: NOW - 300,
        article_fingerprint: 'fp-v2',
        article_count: 5,
        source_count: 3,
        error_class: 'upstream_error',
      },
    });
    const deferredDetail = makeDetail('e-defer', {
      latest_attempt: {
        version: 2,
        status: 'deferred',
        attempted_at: NOW - 200,
        article_fingerprint: 'fp-v2',
        article_count: 5,
        source_count: 3,
        error_class: 'model_unavailable',
      },
    });
    const generatingDetail = makeDetail('e-gen', {
      latest_attempt: {
        version: 2,
        status: 'generating',
        attempted_at: NOW - 30,
        article_fingerprint: 'fp-v2',
        article_count: 5,
        source_count: 3,
        error_class: null,
      },
    });

    const selected = selectStories([failedDetail, deferredDetail, generatingDetail], NOW);
    expect(selected.map((d) => d.event.hash)).toEqual(['e-fail', 'e-defer', 'e-gen']);

    const failStory = toBriefingStory(failedDetail);
    expect(failStory.summary).toBe('Last successful v1 summary for e-fail.');
    expect(failStory.unincorporatedArticleCount).toBe(2);
    expect(failStory.briefGeneratedAt).toBe(NOW - 3600);
    expect(
      getBriefUpdateNotice(failStory.latestAttempt, failStory.briefOutdated, failStory.unincorporatedArticleCount)?.message
    ).toBe('Update failed — showing the last successful summary.');

    const deferStory = toBriefingStory(deferredDetail);
    expect(
      getBriefUpdateNotice(deferStory.latestAttempt, deferStory.briefOutdated, deferStory.unincorporatedArticleCount)?.message
    ).toBe('Update delayed — showing the latest available summary.');

    const genStory = toBriefingStory(generatingDetail);
    expect(
      getBriefUpdateNotice(genStory.latestAttempt, genStory.briefOutdated, genStory.unincorporatedArticleCount)?.message
    ).toBe('Updating this story — showing the latest available summary.');
  });

  it('never admits never-completed stories across failed, deferred, and generating attempts', () => {
    const neverFailed = makeDetail('never-failed', {
      brief: null,
      brief_metadata: {
        version: 1,
        status: 'failed',
        generated_at: NOW - 300,
        model: 'gemini-3.5-flash-lite',
        article_fingerprint: 'fp-v1',
        article_count: 3,
        source_count: 2,
        is_stale: false,
        unincorporated_article_count: 0,
      },
      latest_attempt: {
        version: 1,
        status: 'failed',
        attempted_at: NOW - 300,
        article_fingerprint: 'fp-v1',
        article_count: 3,
        source_count: 2,
        error_class: 'generation_failed',
      },
    });
    const neverDeferred = makeDetail('never-deferred', {
      brief: null,
      brief_metadata: {
        ...neverFailed.brief_metadata!,
        status: 'deferred',
      },
      latest_attempt: {
        ...neverFailed.latest_attempt!,
        status: 'deferred',
        error_class: 'model_unavailable',
      },
    });
    const neverGenerating = makeDetail('never-generating', {
      brief: null,
      brief_metadata: {
        ...neverFailed.brief_metadata!,
        status: 'generating',
      },
      latest_attempt: {
        ...neverFailed.latest_attempt!,
        status: 'generating',
        error_class: null,
      },
    });

    // Even if a broken payload had brief object populated while brief_metadata.status is failed, hasCompletedBrief rejects it
    const poisonedFailed = makeDetail('poisoned', {
      brief_metadata: {
        ...neverFailed.brief_metadata!,
        status: 'failed',
      },
    });

    expect(hasCompletedBrief(neverFailed)).toBe(false);
    expect(hasCompletedBrief(neverDeferred)).toBe(false);
    expect(hasCompletedBrief(neverGenerating)).toBe(false);
    expect(hasCompletedBrief(poisonedFailed)).toBe(false);
    expect(selectStories([neverFailed, neverDeferred, neverGenerating, poisonedFailed], NOW)).toEqual([]);
  });

  it('enforces the exact 48-hour freshness cutoff even when a completed brief exists', () => {
    const inside48h = makeSummary('inside-48h', {
      last_published_at: NOW - (STALE_AFTER_SECONDS - 1),
      freshness: 'active',
    });
    const exactBoundary48h = makeSummary('boundary-48h', {
      last_published_at: NOW - STALE_AFTER_SECONDS,
      freshness: 'active',
    });
    const outside48h = makeSummary('outside-48h', {
      last_published_at: NOW - (STALE_AFTER_SECONDS + 3600),
      freshness: 'active',
    });
    const weekOld = makeSummary('week-old', {
      last_published_at: NOW - 7 * 86400,
      freshness: 'stale',
    });

    expect(preselectCandidates([inside48h, exactBoundary48h, outside48h, weekOld], NOW).map((e) => e.hash)).toEqual([
      'inside-48h',
    ]);

    const insideDetail = makeDetail('inside-48h', {
      event: {
        hash: 'inside-48h',
        title: 'Inside 48h',
        description: null,
        severity: 'high',
        started_at: NOW - 200000,
        last_published_at: NOW - (STALE_AFTER_SECONDS - 1),
        freshness: 'active',
      },
      latest_attempt: {
        version: 2,
        status: 'failed',
        attempted_at: NOW - 60,
        article_fingerprint: 'fp-v2',
        article_count: 5,
        source_count: 3,
        error_class: 'upstream_error',
      },
    });
    const boundaryDetail = makeDetail('boundary-48h', {
      event: {
        hash: 'boundary-48h',
        title: 'Boundary 48h',
        description: null,
        severity: 'high',
        started_at: NOW - 200000,
        last_published_at: NOW - STALE_AFTER_SECONDS,
        freshness: 'stale',
      },
    });
    const weekOldDetail = makeDetail('week-old', {
      event: {
        hash: 'week-old',
        title: 'Week old',
        description: null,
        severity: 'critical',
        started_at: NOW - 7 * 86400,
        last_published_at: NOW - 7 * 86400,
        freshness: 'stale',
      },
    });

    expect(selectStories([insideDetail, boundaryDetail, weekOldDetail], NOW).map((d) => d.event.hash)).toEqual([
      'inside-48h',
    ]);
  });

  it('loads Daily Briefing end-to-end keeping an eligible stale completed brief with failed refresh while excluding old coverage', async () => {
    const inside = makeSummary('eligible-stale-brief', {
      last_published_at: NOW - 7200,
      freshness: 'active',
    });
    const expired = makeSummary('expired-with-brief', {
      last_published_at: NOW - 250000,
      freshness: 'stale',
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/events?')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [inside, expired],
              summary: { total: 2, developing: 0, active: 1, stale: 1 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/events/eligible-stale-brief')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: makeDetail('eligible-stale-brief', {
              event: {
                hash: 'eligible-stale-brief',
                title: 'Eligible with v1 fallback',
                description: null,
                severity: 'high',
                started_at: NOW - 80000,
                last_published_at: NOW - 7200,
                freshness: 'active',
              },
              latest_attempt: {
                version: 2,
                status: 'deferred',
                attempted_at: NOW - 120,
                article_fingerprint: 'fp-v2',
                article_count: 5,
                source_count: 3,
                error_class: 'model_unavailable',
              },
            }),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const result = await loadDailyBriefing({ nowSeconds: NOW });
    expect(result.failedDetails).toBe(0);
    expect(result.stories).toHaveLength(1);
    expect(result.stories[0].hash).toBe('eligible-stale-brief');
    expect(result.stories[0].latestAttempt?.status).toBe('deferred');
    expect(result.stories[0].unincorporatedArticleCount).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
