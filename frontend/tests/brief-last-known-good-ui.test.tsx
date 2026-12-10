import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { BriefingStoryCard } from '../src/components/DailyBriefing/BriefingStoryCard';
import { EventBriefCard } from '../src/components/EventBriefCard';
import { DailyBriefing } from '../src/components/DailyBriefing/DailyBriefing';
import { toBriefingStory } from '../src/lib/dailyBriefing';
import type { EventDetailResponse, EventSummary } from '../src/types';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    React.createElement('a', { href, ...props }, children),
}));

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    fetchActiveEvents: vi.fn(),
    fetchEvent: vi.fn(),
  };
});

import * as api from '../src/lib/api';

const NOW = Math.floor(Date.now() / 1000);

function makeSummary(hash: string, overrides: Partial<EventSummary> = {}): EventSummary {
  return {
    hash,
    title: `Briefing Story ${hash}`,
    description: null,
    severity: 'high',
    started_at: NOW - 10800,
    article_count: 5,
    last_published_at: NOW - 1200,
    freshness: 'active',
    source_count: 3,
    topics: ['Safety'],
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
      title: `Briefing Story ${hash}`,
      description: null,
      severity: 'high',
      started_at: NOW - 10800,
      last_published_at: NOW - 1200,
      freshness: 'active',
    },
    coverage: {
      total_articles: 5,
      total_sources: 3,
      first_published_at: NOW - 10800,
      last_published_at: NOW - 1200,
      sources: [
        { name: 'Wire A', article_count: 3, first_published_at: NOW - 10800 },
        { name: 'Wire B', article_count: 2, first_published_at: NOW - 5400 },
      ],
    },
    intelligence: {
      topic_count: 1,
      unique_topics: ['Safety'],
      days_active: 1,
      coverage_density: 2,
      top_source: 'Wire A',
    },
    brief: {
      summary: `Last successful v1 summary for ${hash}.`,
      why_it_matters: 'Critical infrastructure impact across providers.',
      key_developments: ['Mitigation deployed'],
      key_entities: [],
      uncertainties: [],
      source_references: [{ article_id: 1, claim_context: 'Confirmed' }],
    },
    brief_metadata: {
      version: 1,
      status: 'completed',
      generated_at: NOW - 7200,
      model: 'gemini-3.5-flash-lite',
      article_fingerprint: 'fp-v1',
      article_count: 3,
      source_count: 2,
      is_stale: true,
      unincorporated_article_count: 2,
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
    narrative_delta: null,
    claim_comparisons: [],
    change_summary: null,
    articles: [
      {
        id: 1,
        external_id: 'a-1',
        title: 'Source article',
        url: 'https://example.com/1',
        summary: 'Summary',
        source: 'Wire A',
        published_at: NOW - 1200,
        category: null,
        topics: ['Safety'],
        events: [{ title: `Briefing Story ${hash}`, hash }],
      },
    ],
    ...overrides,
  };
}

describe('Daily Briefing & EventBriefCard UI Last-Known-Good States', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    {
      attemptStatus: 'failed' as const,
      expectedNotice: 'Update failed — showing the last successful summary.',
    },
    {
      attemptStatus: 'deferred' as const,
      expectedNotice: 'Update delayed — showing the latest available summary.',
    },
    {
      attemptStatus: 'generating' as const,
      expectedNotice: 'Updating this story — showing the latest available summary.',
    },
  ])(
    'displays v1 summary and "$expectedNotice" on lead/secondary BriefingStoryCard and EventBriefCard when v2 is $attemptStatus',
    ({ attemptStatus, expectedNotice }) => {
      const detail = makeDetail(`story-${attemptStatus}`, {
        latest_attempt: {
          version: 2,
          status: attemptStatus,
          attempted_at: NOW - 60,
          article_fingerprint: 'fp-v2',
          article_count: 5,
          source_count: 3,
          error_class: attemptStatus === 'failed' ? 'upstream_error' : attemptStatus === 'deferred' ? 'model_unavailable' : null,
        },
      });
      const story = toBriefingStory(detail);

      // Lead card (position 1) — note detail fixture intentionally has empty change/uncertainty/entities
      // to verify hasSidebarContent still renders the update notice.
      const { unmount } = render(<BriefingStoryCard story={story} position={1} lead />);
      expect(screen.getByText(`Last successful v1 summary for story-${attemptStatus}.`)).toBeInTheDocument();
      expect(screen.getByText(expectedNotice)).toBeInTheDocument();
      expect(screen.getByText(/2 newer articles not yet included/)).toBeInTheDocument();
      unmount();

      // Secondary card (position 2)
      const { unmount: unmountSecondary } = render(<BriefingStoryCard story={story} position={2} lead={false} />);
      expect(screen.getByText(expectedNotice)).toBeInTheDocument();
      unmountSecondary();

      // EventBriefCard (used on /events/[hash])
      render(
        <EventBriefCard
          brief={detail.brief}
          brief_metadata={detail.brief_metadata}
          latest_attempt={detail.latest_attempt}
          articles={detail.articles}
        />
      );
      expect(screen.getByText(`Last successful v1 summary for story-${attemptStatus}.`)).toBeInTheDocument();
      expect(screen.getByText(new RegExp(expectedNotice))).toBeInTheDocument();
      expect(screen.getByText(/2 new articles not yet incorporated/)).toBeInTheDocument();
    }
  );

  it('renders appropriate unavailable, generating, delayed, and failed UI on EventBriefCard when never completed', () => {
    const failed = makeDetail('none-failed', {
      brief: null,
      brief_metadata: {
        version: 1,
        status: 'failed',
        generated_at: NOW - 60,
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
        attempted_at: NOW - 60,
        article_fingerprint: 'fp-v1',
        article_count: 3,
        source_count: 2,
        error_class: 'generation_failed',
      },
    });
    const deferred = makeDetail('none-deferred', {
      brief: null,
      brief_metadata: { ...failed.brief_metadata!, status: 'deferred' },
      latest_attempt: { ...failed.latest_attempt!, status: 'deferred', error_class: 'model_unavailable' },
    });
    const generating = makeDetail('none-generating', {
      brief: null,
      brief_metadata: { ...failed.brief_metadata!, status: 'generating' },
      latest_attempt: { ...failed.latest_attempt!, status: 'generating', error_class: null },
    });

    const r1 = render(
      <EventBriefCard brief={failed.brief} brief_metadata={failed.brief_metadata} latest_attempt={failed.latest_attempt} />
    );
    expect(screen.getByText(/Brief generation encountered an error/i)).toBeInTheDocument();
    r1.unmount();

    const r2 = render(
      <EventBriefCard brief={deferred.brief} brief_metadata={deferred.brief_metadata} latest_attempt={deferred.latest_attempt} />
    );
    expect(screen.getByText(/Brief generation is temporarily delayed/i)).toBeInTheDocument();
    expect(screen.getByText('Delayed')).toBeInTheDocument();
    r2.unmount();

    render(
      <EventBriefCard brief={generating.brief} brief_metadata={generating.brief_metadata} latest_attempt={generating.latest_attempt} />
    );
    expect(screen.getByText(/Intelligence synthesis in progress/i)).toBeInTheDocument();
  });

  it('DailyBriefing keeps eligible fallback stories visible and hides never-completed or >48h stories', async () => {
    vi.mocked(api.fetchActiveEvents).mockResolvedValue({
      success: true,
      data: {
        items: [
          makeSummary('eligible-fallback'),
          makeSummary('never-completed'),
          makeSummary('expired-old', { last_published_at: NOW - 200000, freshness: 'stale' }),
        ],
        summary: { total: 3, developing: 0, active: 2, stale: 1 },
      },
    });

    vi.mocked(api.fetchEvent).mockImplementation(async (hash) => {
      if (hash === 'eligible-fallback') {
        return {
          success: true,
          data: makeDetail('eligible-fallback', {
            latest_attempt: {
              version: 2,
              status: 'failed',
              attempted_at: NOW - 30,
              article_fingerprint: 'fp-v2',
              article_count: 5,
              source_count: 3,
              error_class: 'upstream_error',
            },
          }),
        };
      }
      return {
        success: true,
        data: makeDetail(hash, {
          brief: null,
          brief_metadata: {
            version: 1,
            status: 'deferred',
            generated_at: NOW - 30,
            model: 'gemini-3.5-flash-lite',
            article_fingerprint: 'fp-1',
            article_count: 2,
            source_count: 2,
            is_stale: false,
            unincorporated_article_count: 0,
          },
          latest_attempt: {
            version: 1,
            status: 'deferred',
            attempted_at: NOW - 30,
            article_fingerprint: 'fp-1',
            article_count: 2,
            source_count: 2,
            error_class: 'model_unavailable',
          },
        }),
      };
    });

    render(<DailyBriefing />);

    expect(await screen.findByText('Briefing Story eligible-fallback')).toBeInTheDocument();
    expect(screen.getByText('Update failed — showing the last successful summary.')).toBeInTheDocument();
    expect(screen.queryByText('Briefing Story never-completed')).not.toBeInTheDocument();
    expect(screen.queryByText('Briefing Story expired-old')).not.toBeInTheDocument();
  });
});
