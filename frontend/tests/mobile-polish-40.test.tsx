import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { plural } from '../src/lib/utils';
import {
  claimPerspectiveBadge,
  eventSummaryImage,
  firstArticleImage,
  imageLinkHostname,
  resolveClaimSource,
  SINGLE_SOURCE_LABEL,
} from '../src/lib/storyMedia';
import { toBriefingStory } from '../src/lib/dailyBriefing';
import { detail, summary } from './fixtures/dailyBriefing';
import { EventCard } from '../src/components/EventCard';
import { FollowsProvider } from '../src/lib/followsContext';
import type { Article, EventSummary } from '../src/types';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

describe('plural helper', () => {
  it('formats 0, 1, and 2 consistently for sources, articles, and citations', () => {
    expect(plural(0, 'source')).toBe('0 sources');
    expect(plural(1, 'source')).toBe('1 source');
    expect(plural(2, 'source')).toBe('2 sources');

    expect(plural(0, 'article')).toBe('0 articles');
    expect(plural(1, 'article')).toBe('1 article');
    expect(plural(2, 'article')).toBe('2 articles');

    expect(plural(0, 'citation')).toBe('0 citations');
    expect(plural(1, 'citation')).toBe('1 citation');
    expect(plural(2, 'citation')).toBe('2 citations');
  });
});

describe('storyMedia helpers', () => {
  it('selects the first https image url with credit and original link', () => {
    const articles: Article[] = [
      { id: 1, external_id: '1', title: 'A1', summary: null, url: 'https://ex.com/1', source: 'S1', published_at: null, category: null, topics: [], events: [], image_url: null },
      { id: 2, external_id: '2', title: 'A2', summary: null, url: 'https://ex.com/2', source: 'S2', published_at: null, category: null, topics: [], events: [], image_url: 'http://ex.com/insecure.jpg' },
      { id: 3, external_id: '3', title: 'A3', summary: null, url: 'https://ex.com/3', source: 'The Decoder', published_at: null, category: null, topics: [], events: [], image_url: 'https://the-decoder.com/img.jpg', image_credit: 'Decoder' },
    ];
    expect(firstArticleImage(articles)).toEqual({
      url: 'https://the-decoder.com/img.jpg',
      credit: 'Decoder',
      sourceUrl: 'https://ex.com/3',
      sourceName: 'The Decoder',
    });
  });

  it('replaces SOURCE #<id> labels using already-loaded articles or fallback source', () => {
    const articles: Article[] = [
      { id: 10, external_id: '10', title: 'T', summary: null, url: 'https://theverge.com/p', source: 'The Verge', published_at: null, category: null, topics: [], events: [] },
    ];
    const map = new Map(articles.map(a => [a.id, a]));
    expect(
      resolveClaimSource({ source_id: 7, source_name: 'SOURCE #7', position: 'pos', article_ids: [10] }, map),
    ).toEqual({ name: 'The Verge', url: 'https://theverge.com/p' });
    expect(
      resolveClaimSource({ source_id: 7, source_name: 'Source #7', position: 'pos', article_ids: [] }, map, 'SiliconANGLE'),
    ).toEqual({ name: 'SiliconANGLE', url: undefined });
  });

  it('shows Consensus only when 2+ sources back the event and Single-source for one source', () => {
    expect(claimPerspectiveBadge('consensus', 1)).toEqual({ label: SINGLE_SOURCE_LABEL, type: 'default' });
    expect(claimPerspectiveBadge('consensus', 2)).toEqual({ label: 'Consensus', type: 'positive' });
    expect(claimPerspectiveBadge('disputed', 2)).toEqual({ label: 'Disputed', type: 'breaking' });
  });

  it('extracts /events item lead images cleanly across present, null, missing, and unsafe inputs', () => {
    expect(
      eventSummaryImage({
        image_url: 'https://platform.theverge.com/a.jpg',
        image_credit: '  Staff  ',
        image_link: 'https://www.theverge.com/2026/12/a',
      }),
    ).toEqual({
      url: 'https://platform.theverge.com/a.jpg',
      credit: 'Staff',
      sourceUrl: 'https://www.theverge.com/2026/12/a',
      sourceName: null,
    });
    expect(eventSummaryImage({ image_url: null, image_credit: null, image_link: null })).toBeNull();
    expect(eventSummaryImage({})).toBeNull();
    expect(eventSummaryImage({ image_url: 'http://bad.example/a.jpg' })).toBeNull();
    expect(imageLinkHostname('https://www.theverge.com/2026/12/a')).toBe('theverge.com');
    expect(imageLinkHostname('https://WWW.TheVerge.com/2026/12/a')).toBe('theverge.com');
    expect(imageLinkHostname('https://www2.example.com/a')).toBe('www2.example.com');
    expect(imageLinkHostname('https://news.ycombinator.com/item?id=1')).toBe('news.ycombinator.com');
    expect(imageLinkHostname('https://www./')).toBeNull();
    expect(imageLinkHostname('javascript:alert(1)')).toBeNull();
  });

  it('prefers /events list lead image in toBriefingStory and falls back to detail articles when omitted', () => {
    const d = detail('e1').data;
    d.articles[0].image_url = 'https://the-decoder.com/from-article.jpg';
    const listItem = summary('e1', {
      image_url: 'https://platform.theverge.com/from-list.jpg',
      image_credit: 'List Credit',
      image_link: 'https://www.theverge.com/list',
    });
    expect(toBriefingStory(d, listItem).image).toEqual({
      url: 'https://platform.theverge.com/from-list.jpg',
      credit: 'List Credit',
      sourceUrl: 'https://www.theverge.com/list',
      sourceName: null,
    });
    expect(toBriefingStory(d, summary('e1')).image?.url).toBe('https://the-decoder.com/from-article.jpg');
  });
});

describe('EventCard FollowButton and touch target classes', () => {
  it('labels FollowButton with event title rather than hash id and exposes >=44px link target', () => {
    const ev: EventSummary = {
      hash: 'e9f8a7b6c5d4',
      title: 'Xiaomi unveils flagship AI chip',
      description: 'Details released.',
      severity: 'medium',
      started_at: null,
      article_count: 1,
      last_published_at: null,
      freshness: 'active',
      source_count: 1,
      sources: ['The Verge'],
    };
    render(
      <FollowsProvider>
        <EventCard event={ev} />
      </FollowsProvider>
    );
    expect(screen.getByRole('button', { name: 'Follow Xiaomi unveils flagship AI chip' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /e9f8a7b6c5d4/ })).not.toBeInTheDocument();
    const originalLink = screen.getByRole('link', { name: 'Original articles for: Xiaomi unveils flagship AI chip' });
    expect(originalLink.className).toContain('min-h-[44px]');
    expect(originalLink).toHaveTextContent('Original article (1)');
  });
});
