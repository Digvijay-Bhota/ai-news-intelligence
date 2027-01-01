/**
 * Event Intelligence UI — rendering, multi-source vs single-source honesty,
 * agree/differ indicators, filtering, loading/empty/error states, accessibility,
 * and Header navigation link.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import { EventIntelligenceView } from '../src/components/EventIntelligenceView';
import { Header } from '../src/components/Header';
import * as intel from '../src/lib/eventIntelligence';
import type { EventIntelligenceItem, EventIntelligenceResult } from '../src/lib/eventIntelligence';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    React.createElement('a', { href, ...props }, children),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/intelligence',
}));

const NOW = Math.floor(Date.now() / 1000);

function makeItem(overrides: Partial<EventIntelligenceItem> = {}): EventIntelligenceItem {
  return {
    hash: 'evt-multi',
    title: 'Multi-source AI regulation agreement',
    description: 'Lawmakers across three jurisdictions published harmonized enforcement rules.',
    freshness: 'developing',
    severity: 'high',
    sourceCount: 4,
    articleCount: 7,
    coverageTier: 'multi-source',
    lastUpdatedAt: NOW - 1800,
    detailLoaded: true,
    briefSnippet: 'Four outlets corroborate the final compliance timeline taking effect in Q2.',
    briefIsStale: false,
    agreement: {
      state: 'mixed',
      totalClaims: 3,
      consensusCount: 2,
      disputedCount: 1,
      evolvingCount: 0,
      unconfirmedCount: 0,
      sampleClaim: 'Penalty thresholds apply immediately to general-purpose models.',
      sampleClaimStatus: 'disputed',
    },
    topSources: ['TechCrunch', 'Ars Technica', 'Reuters'],
    ...overrides,
  };
}

function makeResult(items: EventIntelligenceItem[], overrides: Partial<EventIntelligenceResult> = {}): EventIntelligenceResult {
  return {
    items,
    summary: {
      total: items.length,
      developing: items.filter(i => i.freshness === 'developing').length,
      active: items.filter(i => i.freshness === 'active').length,
      stale: items.filter(i => i.freshness === 'stale').length,
    },
    detailBudgetUsed: Math.min(items.length, 8),
    failedDetails: 0,
    rateLimited: false,
    fromCache: false,
    rateLimit: { limit: 100, remaining: 90, resetAt: NOW + 60 },
    ...overrides,
  };
}

beforeEach(() => {
  intel.clearEventIntelligenceCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Header navigation link', () => {
  it('merges Intelligence, Event Intelligence and Events into one Events nav link while keeping home wordmark', () => {
    render(<Header />);
    expect(screen.getByRole('link', { name: 'AI News Intelligence — Home' })).toHaveAttribute('href', '/');
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    const links = within(nav).getAllByRole('link');
    expect(links.map(l => l.textContent)).toEqual([
      'Events',
      'For You',
      'Topics',
      'Search',
      'Saved',
      'Settings',
    ]);
    expect(within(nav).getByRole('link', { name: 'Events' })).toHaveAttribute('href', '/events');
    expect(within(nav).queryByRole('link', { name: 'Event Intelligence' })).not.toBeInTheDocument();
  });
});

describe('EventIntelligenceView', () => {
  it('renders an accessible loading skeleton before data resolves', () => {
    vi.spyOn(intel, 'loadEventIntelligence').mockReturnValue(new Promise(() => {}));
    render(<EventIntelligenceView />);

    expect(screen.getByRole('heading', { level: 1, name: 'Event Intelligence' })).toBeInTheDocument();
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(status).toHaveTextContent('Loading event intelligence');
  });

  it('distinguishes multi-source corroborated events from single-source uncorroborated ones', async () => {
    const multi = makeItem();
    const single = makeItem({
      hash: 'evt-single',
      title: 'Single-outlet hardware rumor',
      description: 'An uncorroborated report cites one supplier on next-quarter delays.',
      freshness: 'active',
      sourceCount: 1,
      articleCount: 1,
      coverageTier: 'single-source',
      briefSnippet: 'Single outlet claims schedule shift.',
      agreement: {
        state: 'none',
        totalClaims: 0,
        consensusCount: 0,
        disputedCount: 0,
        evolvingCount: 0,
        unconfirmedCount: 0,
        sampleClaim: null,
        sampleClaimStatus: null,
      },
      topSources: ['Single Blog'],
    });
    const stale = makeItem({
      hash: 'evt-stale',
      title: 'Earlier concluded summit update',
      freshness: 'stale',
      sourceCount: 2,
      articleCount: 2,
      detailLoaded: false,
      briefSnippet: null,
      agreement: {
        state: 'none',
        totalClaims: 0,
        consensusCount: 0,
        disputedCount: 0,
        evolvingCount: 0,
        unconfirmedCount: 0,
        sampleClaim: null,
        sampleClaimStatus: null,
      },
      topSources: [],
    });

    vi.spyOn(intel, 'loadEventIntelligence').mockResolvedValue(makeResult([multi, single, stale]));
    render(<EventIntelligenceView />);

    await screen.findByRole('heading', { level: 3, name: multi.title });
    const articles = screen.getAllByRole('article');
    expect(articles).toHaveLength(3);

    // Multi-source card assertions
    expect(articles[0]).toHaveAttribute('data-coverage-tier', 'multi-source');
    expect(within(articles[0]).getByText('Developing')).toBeInTheDocument();
    expect(within(articles[0]).getByText(/Multi-source · 4 sources/)).toBeInTheDocument();
    expect(within(articles[0]).getByText(/Mixed: 2 agree · 1 differ/)).toBeInTheDocument();
    expect(within(articles[0]).getByText(multi.briefSnippet!)).toBeInTheDocument();
    expect(within(articles[0]).getByRole('link', { name: multi.title })).toHaveAttribute('href', '/events/evt-multi');
    expect(within(articles[0]).getByRole('link', { name: `View event details for ${multi.title}` })).toHaveAttribute('href', '/events/evt-multi');

    // Single-source honesty assertions
    expect(articles[1]).toHaveAttribute('data-coverage-tier', 'single-source');
    expect(within(articles[1]).getByText('Active')).toBeInTheDocument();
    expect(within(articles[1]).getByText(/Single-source · 1 source \(uncorroborated\)/)).toBeInTheDocument();
    expect(within(articles[1]).getByText(/cross-outlet agreement check requires 2\+ sources/i)).toBeInTheDocument();

    // Stale status support
    expect(within(articles[2]).getByText('Stale')).toBeInTheDocument();
  });

  it('filters client-side between all, multi-source, and analyzed events', async () => {
    const multi = makeItem();
    const singleNoBrief = makeItem({
      hash: 'evt-single',
      title: 'Single-source rumor',
      sourceCount: 1,
      coverageTier: 'single-source',
      detailLoaded: false,
      briefSnippet: null,
      agreement: {
        state: 'none',
        totalClaims: 0,
        consensusCount: 0,
        disputedCount: 0,
        evolvingCount: 0,
        unconfirmedCount: 0,
        sampleClaim: null,
        sampleClaimStatus: null,
      },
    });
    vi.spyOn(intel, 'loadEventIntelligence').mockResolvedValue(makeResult([multi, singleNoBrief]));
    render(<EventIntelligenceView />);

    await screen.findByText(multi.title);
    expect(screen.getAllByRole('article')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Multi-source (1)' }));
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.queryByText('Single-source rumor')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All ranked (2)' }));
    expect(screen.getAllByRole('article')).toHaveLength(2);
  });

  it('shows empty state when no active events exist', async () => {
    vi.spyOn(intel, 'loadEventIntelligence').mockResolvedValue(makeResult([]));
    render(<EventIntelligenceView />);

    expect(await screen.findByText('No active events right now')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Return to front page' })).toHaveAttribute('href', '/');
  });

  it('renders rate-limit and error states with a working retry action', async () => {
    const spy = vi
      .spyOn(intel, 'loadEventIntelligence')
      .mockRejectedValueOnce(new intel.EventIntelligenceRateLimitError('Rate limit reached. Please retry in 30s.', 30))
      .mockResolvedValueOnce(makeResult([makeItem()]));

    render(<EventIntelligenceView />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Rate limit reached for event intelligence');
    expect(alert).toHaveTextContent('Please retry in 30s.');

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Multi-source AI regulation agreement')).toBeInTheDocument();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('refreshes once when Refresh is clicked without triggering duplicate fetches', async () => {
    const spy = vi.spyOn(intel, 'loadEventIntelligence').mockResolvedValue(makeResult([makeItem()], { fromCache: true }));
    render(<EventIntelligenceView />);

    await screen.findByText('Cached (5m)');
    expect(spy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ bypassCache: true }));
    // Wait a tick to ensure resetting cache flag does not fire a third load.
    await new Promise(r => setTimeout(r, 20));
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
