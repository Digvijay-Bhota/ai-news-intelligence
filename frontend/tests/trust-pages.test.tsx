/**
 * Trust pages (About, Sources, Privacy, Terms), the footer links to them, and
 * the rule that every story card leads to its original sources.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as api from '../src/lib/api';
import AboutPage from '../src/app/about/page';
import PrivacyPage from '../src/app/privacy/page';
import TermsPage from '../src/app/terms/page';
import SourcesPage from '../src/app/sources/page';
import { EventCard } from '../src/components/EventCard';
import { EventIntelligenceCard } from '../src/components/EventIntelligenceCard';
import { ArticleCard } from '../src/components/ArticleCard';
import { ISSUES_URL } from '../src/lib/site';
import type { EventIntelligenceItem } from '../src/lib/eventIntelligence';

vi.mock('../src/lib/api', () => ({ fetchSources: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/font/google', () => ({
  Inter: () => ({ variable: 'font-inter' }),
  Lora: () => ({ variable: 'font-lora' }),
}));
vi.mock('../src/components/FollowButton', () => ({ FollowButton: () => null }));
vi.mock('../src/lib/userArticlesContext', () => ({
  UserArticlesProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useUserArticles: () => ({ savedArticles: [], saveArticle: vi.fn(), unsaveArticle: vi.fn(), hideArticle: vi.fn() }),
}));

const fetchSources = vi.mocked(api.fetchSources);

describe('static trust pages', () => {
  it.each([
    ['About', AboutPage],
    ['Privacy', PrivacyPage],
    ['Terms', TermsPage],
  ])('%s links to GitHub issues for contact and shows no email address', (name, Page) => {
    const { container } = render(<Page />);
    expect(screen.getByRole('heading', { level: 1, name })).toBeInTheDocument();
    const issueLinks = Array.from(container.querySelectorAll(`a[href="${ISSUES_URL}"]`));
    expect(issueLinks.length).toBeGreaterThan(0);
    for (const a of issueLinks) expect(a).toHaveAttribute('rel', 'noopener noreferrer');
    expect(container.textContent).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(container.querySelector('a[href^="mailto:"]')).toBeNull();
  });

  it('About says that AI summaries can be wrong', () => {
    render(<AboutPage />);
    expect(screen.getByRole('heading', { name: 'AI summaries can be wrong' })).toBeInTheDocument();
  });

  it('Privacy names the one cookie and the IP records, and says no email is collected', () => {
    const { container } = render(<PrivacyPage />);
    const text = container.textContent ?? '';
    expect(text).toContain('ai_news_user_id');
    expect(text).toContain('IP address');
    expect(text).toMatch(/No email address is asked for or stored/);
    expect(text).toMatch(/Older rate-limit records\s+are deleted automatically/i);
    expect(text).not.toMatch(/There is no automatic deletion/i);
    expect(text).toContain('Suggestions');
    expect(text).toMatch(/only your message and its selected type/);
    expect(text).toMatch(/do not include personal details/i);
  });

  it('Privacy says that visits are counted, and by whom', () => {
    const { container } = render(<PrivacyPage />);
    const text = container.textContent ?? '';
    expect(text).toContain('Cloudflare Web Analytics');
    expect(text).toMatch(/sets no cookies/);
    expect(text).not.toMatch(/does not load analytics/i);
  });
});

describe('Sources page', () => {
  beforeEach(() => {
    fetchSources.mockReset();
  });

  it('lists each active source with a link to the publisher and its last successful fetch', async () => {
    fetchSources.mockResolvedValue({
      success: true,
      data: [
        { id: 2, name: 'The Verge', base_url: 'https://theverge.com', source_type: 'rss', active: 1, last_fetched_at: 1797080428 },
        { id: 1, name: 'TechCrunch', base_url: 'https://techcrunch.com', source_type: 'rss', active: 1, last_fetched_at: null },
        { id: 5, name: 'Retired', base_url: 'https://retired.example', source_type: 'rss', active: 0, last_fetched_at: 1 },
      ],
    } as Awaited<ReturnType<typeof api.fetchSources>>);
    render(<SourcesPage />);
    const list = await screen.findByRole('list', { name: 'Active sources' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    const verge = within(items[0]).getByRole('link', { name: 'The Verge' });
    expect(verge).toHaveAttribute('href', 'https://theverge.com');
    expect(verge).toHaveAttribute('target', '_blank');
    expect(items[0]).toHaveTextContent('2026-12-12 13:00 UTC');
    expect(items[1]).toHaveTextContent('Not fetched successfully yet');
    expect(screen.queryByText('Retired')).toBeNull();
  });

  it('shows an error when the source list cannot be loaded', async () => {
    fetchSources.mockImplementation(() => Promise.reject(new Error('down')));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<SourcesPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    errorLog.mockRestore();
  });
});

describe('footer', () => {
  it('links to About, Sources, Privacy, Terms, Suggest an idea and GitHub issues', async () => {
    const { default: RootLayout } = await import('../src/app/layout');
    const html = renderToStaticMarkup(<RootLayout><p>page</p></RootLayout>);
    const footer = html.slice(html.indexOf('<footer'));
    for (const href of ['/about', '/sources', '/privacy', '/terms', '/suggest', ISSUES_URL]) {
      expect(footer).toContain(`href="${href}"`);
    }
    expect(footer).toContain('Suggest an idea');
  });

  it('the layout loads the visitor counter once', async () => {
    const { default: RootLayout } = await import('../src/app/layout');
    const html = renderToStaticMarkup(<RootLayout><p>page</p></RootLayout>);
    expect(html.split('https://static.cloudflareinsights.com/beacon.min.js')).toHaveLength(2);
    expect(html).toContain('data-cf-beacon=');
  });
});

describe('every story card leads to its original sources', () => {
  const event = {
    hash: 'abc123',
    title: 'Chip launch',
    description: 'A new chip.',
    severity: 'medium',
    started_at: null,
    article_count: 2,
    last_published_at: 1797080000,
    freshness: 'active' as const,
    sources: ['The Verge'],
    source_count: 2,
  };

  it.each([
    ['standard', {}],
    ['lead', { lead: true }],
    ['compact', { compact: true }],
  ])('EventCard (%s) links to the event source list', (_name, props) => {
    render(<EventCard event={event} {...props} />);
    expect(screen.getByRole('link', { name: 'Original articles for: Chip launch' })).toHaveAttribute('href', '/events/abc123#source-material');
  });

  it('a compact EventCard without source names still links to the event source list', () => {
    render(<EventCard event={{ ...event, sources: undefined }} compact />);
    const link = screen.getByRole('link', { name: 'Original articles for: Chip launch' });
    expect(link).toHaveAttribute('href', '/events/abc123#source-material');
    expect(link).toHaveTextContent('2 articles');
  });

  it('EventIntelligenceCard links to the event source list', () => {
    const item: EventIntelligenceItem = {
      hash: 'abc123',
      title: 'Chip launch',
      description: null,
      freshness: 'active',
      severity: 'medium',
      sourceCount: 2,
      articleCount: 2,
      coverageTier: 'multi-source',
      lastUpdatedAt: null,
      detailLoaded: false,
      briefSnippet: null,
      briefIsStale: false,
      agreement: { state: 'none', totalClaims: 0, consensusCount: 0, disputedCount: 0, evolvingCount: 0, unconfirmedCount: 0, sampleClaim: null, sampleClaimStatus: null },
      topSources: [],
    };
    render(<EventIntelligenceCard item={item} rank={1} />);
    expect(screen.getByRole('link', { name: 'Original articles for: Chip launch' })).toHaveAttribute('href', '/events/abc123#source-material');
  });

  it('ArticleCard links to the original article', () => {
    render(
      <ArticleCard
        article={{ id: 7, title: 'Chip launch', summary: 's', url: 'https://theverge.com/chip', source: 'The Verge', published_at: 1797080000, topics: [], events: [] } as unknown as React.ComponentProps<typeof ArticleCard>['article']}
      />
    );
    const link = screen.getByRole('link', { name: 'Read full article at source: Chip launch' });
    expect(link).toHaveAttribute('href', 'https://theverge.com/chip');
    expect(link).toHaveAttribute('target', '_blank');
  });
});
