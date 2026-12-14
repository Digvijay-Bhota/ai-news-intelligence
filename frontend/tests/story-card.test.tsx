/**
 * Shared story card (article and event cards): image or category-tinted
 * placeholder on top, headline, summary, source and time, link to the original.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ArticleCard } from '../src/components/ArticleCard';
import { EventCard } from '../src/components/EventCard';
import { UserArticlesProvider } from '../src/lib/userArticlesContext';
import { FollowsProvider } from '../src/lib/followsContext';
import type { Article, EventSummary } from '../src/types';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

const IMAGE_URL = 'https://platform.theverge.com/uploads/2026/10/photo.jpg';

const article: Article = {
  id: 7,
  external_id: 'ext-7',
  title: 'A calm headline',
  summary: 'A short summary of the story.',
  url: 'https://example.com/original',
  source: 'The Verge',
  published_at: Math.floor(Date.now() / 1000) - 7200,
  category: 'science',
  topics: ['Space'],
  events: [],
};

const renderArticle = (a: Article) =>
  render(
    <UserArticlesProvider>
      <ArticleCard article={a} />
    </UserArticlesProvider>,
  );

describe('ArticleCard image', () => {
  it('shows the API image on top with its credit, as a hotlink', () => {
    const { container } = renderArticle({ ...article, image_url: IMAGE_URL, image_credit: 'Verge Photo Desk' });
    const img = container.querySelector('img');
    expect(img).toHaveAttribute('src', IMAGE_URL);
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('alt', '');
    expect(screen.getByTestId('story-card-credit')).toHaveTextContent('Image: Verge Photo Desk');
    expect(screen.queryByTestId('story-card-placeholder')).not.toBeInTheDocument();
  });

  it('shows the image without a credit line when the API sends none', () => {
    const { container } = renderArticle({ ...article, image_url: IMAGE_URL, image_credit: null });
    expect(container.querySelector('img')).toHaveAttribute('src', IMAGE_URL);
    expect(screen.queryByTestId('story-card-credit')).not.toBeInTheDocument();
  });

  it('shows a tile tinted by the article category when there is no image', () => {
    const { container } = renderArticle({ ...article, image_url: null, image_credit: null });
    expect(container.querySelector('img')).toBeNull();
    const tile = screen.getByTestId('story-card-placeholder');
    expect(tile).toHaveAttribute('data-category', 'science');
    expect(tile).toHaveTextContent('Science');
    expect(screen.queryByTestId('story-card-credit')).not.toBeInTheDocument();
  });

  it('falls back to the default tint for a missing or unknown category', () => {
    renderArticle({ ...article, category: null });
    expect(screen.getByTestId('story-card-placeholder')).toHaveAttribute('data-category', 'tech');
  });

  it('swaps to the placeholder, and drops the credit, when the image fails to load', () => {
    const { container } = renderArticle({ ...article, image_url: IMAGE_URL, image_credit: 'Verge Photo Desk' });
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('story-card-placeholder')).toBeInTheDocument();
    expect(screen.queryByTestId('story-card-credit')).not.toBeInTheDocument();
  });

  it('never uses a non-https image URL', () => {
    for (const bad of ['http://platform.theverge.com/a.jpg', 'javascript:alert(1)', 'not a url', '//platform.theverge.com/a.jpg']) {
      const { container, unmount } = renderArticle({ ...article, image_url: bad, image_credit: 'x' });
      expect(container.querySelector('img'), bad).toBeNull();
      expect(screen.getByTestId('story-card-placeholder')).toBeInTheDocument();
      unmount();
    }
  });

  it('keeps the headline, summary, source, time and original link', () => {
    renderArticle(article);
    expect(screen.getByRole('heading', { name: 'A calm headline' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'A calm headline' })).toHaveAttribute('href', '/article/7');
    expect(screen.getByText('A short summary of the story.')).toHaveClass('line-clamp-3');
    expect(screen.getByText('The Verge')).toBeInTheDocument();
    expect(screen.getByText('2 hours ago').tagName).toBe('TIME');
    const original = screen.getByRole('link', { name: 'Read full article at source: A calm headline' });
    expect(original).toHaveAttribute('href', 'https://example.com/original');
    expect(original).toHaveAttribute('rel', 'noopener noreferrer');
  });
});

const event: EventSummary = {
  hash: 'abc123',
  title: 'Event headline',
  description: 'What happened, in a sentence or two.',
  severity: 'critical',
  started_at: null,
  article_count: 3,
  last_published_at: Math.floor(Date.now() / 1000) - 3 * 86400,
  freshness: 'stale',
  source_count: 2,
  sources: ['TechCrunch', 'The Verge'],
};

const renderEvent = (props: Partial<React.ComponentProps<typeof EventCard>> = {}) =>
  render(
    <FollowsProvider>
      <EventCard event={event} {...props} />
    </FollowsProvider>,
  );

describe('EventCard', () => {
  it('uses the shared card with a placeholder tile (events carry no image)', () => {
    const { container } = renderEvent();
    expect(container.querySelector('img[src^="https://platform"]')).toBeNull();
    expect(screen.getByTestId('story-card-placeholder')).toHaveAttribute('data-category', 'tech');
    expect(screen.getByRole('link', { name: 'Event headline' })).toHaveAttribute('href', '/events/abc123');
    expect(screen.getByText('What happened, in a sentence or two.')).toBeInTheDocument();
    expect(screen.getByText('TechCrunch')).toBeInTheDocument();
    expect(screen.getByText('3 days ago')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Original articles for: Event headline' }))
      .toHaveAttribute('href', '/events/abc123#source-material');
  });

  it('uses event.category when present and falls back to the default tile otherwise', () => {
    const { rerender } = render(
      <FollowsProvider>
        <EventCard event={{ ...event, category: 'security' }} />
      </FollowsProvider>,
    );
    const tile = screen.getByTestId('story-card-placeholder');
    expect(tile).toHaveAttribute('data-category', 'security');
    expect(tile).toHaveTextContent('Security');

    rerender(
      <FollowsProvider>
        <EventCard event={{ ...event, category: 'unknown-cat' }} />
      </FollowsProvider>,
    );
    expect(screen.getByTestId('story-card-placeholder')).toHaveAttribute('data-category', 'tech');
  });

  it('uses no red for critical stories', () => {
    const { container } = renderEvent();
    expect(container.innerHTML).not.toMatch(/breaking/);
    expect(screen.getByText('Critical Update')).toHaveClass('text-developing');
  });

  it('keeps the lead variant on the same card with centered tile content', () => {
    renderEvent({ lead: true });
    expect(screen.getByRole('heading', { level: 2, name: 'Event headline' })).toBeInTheDocument();
    const tile = screen.getByTestId('story-card-placeholder');
    expect(tile).toHaveClass('items-center', 'justify-center');
  });

  it('keeps the compact variant as a light list row without an image area', () => {
    renderEvent({ compact: true });
    expect(screen.queryByTestId('story-card-placeholder')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Event headline' })).toHaveAttribute('href', '/events/abc123');
  });

  it('shows only the lazy-loaded image on non-lead event cards and falls back to tile on error', () => {
    const { container } = render(
      <FollowsProvider>
        <EventCard
          event={{
            ...event,
            category: 'science',
            image_url: IMAGE_URL,
            image_credit: 'Verge Photo Desk',
            image_link: 'https://www.theverge.com/story',
          }}
        />
      </FollowsProvider>,
    );
    const img = container.querySelector('img');
    expect(img).toHaveAttribute('src', IMAGE_URL);
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');
    expect(img).toHaveAttribute('alt', '');
    expect(screen.queryByTestId('story-card-credit')).not.toBeInTheDocument();
    expect(screen.queryByText(/Original:/)).not.toBeInTheDocument();

    fireEvent.error(img!);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('story-card-placeholder')).toHaveAttribute('data-category', 'science');
  });

  it('loads the lead EventCard image eagerly with credit and hostname Original link', () => {
    const { container } = render(
      <FollowsProvider>
        <EventCard
          lead
          event={{
            ...event,
            image_url: IMAGE_URL,
            image_credit: 'Verge Photo Desk',
            image_link: 'https://www.theverge.com/story',
          }}
        />
      </FollowsProvider>,
    );
    const img = container.querySelector('img');
    expect(img).toHaveAttribute('src', IMAGE_URL);
    expect(img).toHaveAttribute('loading', 'eager');
    expect(img).not.toHaveAttribute('fetchpriority');
    expect(img).toHaveAttribute('decoding', 'async');
    expect(screen.getByTestId('story-card-credit')).toHaveTextContent('Image: Verge Photo Desk');
    const origLink = screen.getByRole('link', { name: /Original: theverge\.com/ });
    expect(origLink).toHaveAttribute('href', 'https://www.theverge.com/story');
    expect(origLink).toHaveAttribute('target', '_blank');
    expect(origLink).toHaveAttribute('rel', 'noopener noreferrer');
    expect(origLink.className).toContain('min-h-[44px]');
  });

  it('uses category tile for non-https, null, or missing image fields on EventCard', () => {
    for (const extra of [
      { image_url: null, image_credit: null, image_link: null },
      { image_url: 'http://platform.theverge.com/insecure.jpg', image_credit: 'x', image_link: 'https://www.theverge.com/a' },
      {},
    ]) {
      const { container, unmount } = render(
        <FollowsProvider>
          <EventCard event={{ ...event, ...extra }} />
        </FollowsProvider>,
      );
      expect(container.querySelector('img')).toBeNull();
      expect(screen.getByTestId('story-card-placeholder')).toBeInTheDocument();
      unmount();
    }
  });
});
