/**
 * /foryou personalization in the browser: cold start, learning from opens,
 * saves and hides, the Reset button, and a profile that survives bad storage.
 * The backend feed is stubbed with fetch; the profile lives in jsdom's localStorage.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import ForYouPage from '../src/app/foryou/page';
import { FORYOU_PROFILE_KEY } from '../src/lib/foryouProfile';
import { emptyProfile, recordSignal, serializeProfile } from '../src/lib/foryouRanking';
import type { PersonalizedFeedItem } from '../src/types';

// A plain anchor that does not navigate (jsdom cannot).
vi.mock('next/link', () => ({
  default: ({ href, children, onClick, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    React.createElement(
      'a',
      {
        href,
        ...props,
        onClick: (e: React.MouseEvent<HTMLAnchorElement>) => {
          onClick?.(e);
          e.preventDefault();
        },
      },
      children,
    ),
}));
vi.mock('../src/components/FollowButton', () => ({ FollowButton: () => null }));

const STORIES: Array<[string, string, string]> = [
  ['Chipmaker posts record quarter', 'business', 'Reuters'],
  ['Lab unveils reasoning model', 'ai', 'Wire'],
  ['Open weights model released', 'ai', 'Blog'],
  ['Zero-day hits routers', 'security', 'Dispatch'],
  ['Chip export rules tighten', 'policy', 'Gazette'],
  ['Agents ship in IDEs', 'ai', 'Journal'],
  ['Fusion milestone reached', 'science', 'Nature Desk'],
  ['Carmaker earnings beat', 'business', 'Ledger'],
];
const TITLES = STORIES.map(([title]) => title);

const FEED: PersonalizedFeedItem[] = STORIES.map(([title, category, source], i) => ({
  id: i + 1,
  hash: `hash-${i}`,
  title,
  description: null,
  severity: 'medium',
  started_at: null,
  article_count: 2,
  last_published_at: null,
  freshness: 'active',
  category,
  sources: [source],
  score: 100 - i,
  rank_reasons: [],
  brief_version: 1,
  has_narrative_delta: false,
  has_claim_comparison: false,
}));

function stubFetch({
  slsItems = [],
  allCaughtUp = true,
  unreadCount = 0,
}: { slsItems?: PersonalizedFeedItem[]; allCaughtUp?: boolean; unreadCount?: number } = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    let body: unknown = { success: true };
    if (url.includes('/api/feed/for-you')) {
      body = {
        success: true,
        data: {
          items: FEED,
          meta: {
            total: FEED.length,
            limit: 20,
            offset: 0,
            user_has_follows: true,
            fallback_applied: false,
            all_caught_up: allCaughtUp,
            unread_event_count: unreadCount,
          },
        },
      };
    } else if (url.includes('/api/feed/since-last-seen')) {
      body = { success: true, data: { items: slsItems } };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}

async function renderPage() {
  render(<ForYouPage />);
  await screen.findAllByRole('button', { name: /^Save story:/ });
}

/**
 * Each story is rendered once per layout (desktop and mobile, shown by CSS).
 * The second half of the Save buttons is the mobile list, in feed order.
 */
function feedOrder(): string[] {
  const buttons = screen.getAllByRole('button', { name: /^Saved? story:/ });
  return buttons
    .slice(buttons.length / 2)
    .map(b => (b.getAttribute('aria-label') ?? '').replace(/^Saved? story: /, ''));
}

function buttonsFor(kind: 'Save' | 'Saved' | 'Hide', title: string) {
  return screen.getAllByRole('button', { name: `${kind} story: ${title}` });
}

function storedProfile() {
  return JSON.parse(window.localStorage.getItem(FORYOU_PROFILE_KEY) ?? 'null');
}

/** A profile as if the reader had saved the first AI story just now. */
function seededAiProfile() {
  return serializeProfile(recordSignal(emptyProfile(), 'save', FEED[1], Date.now()));
}

const COLD_TEXT = 'Your saves, hides and ranking profile stay in this browser.';
const WARM_TEXT = /Ranked by what you open, save and hide/;

beforeEach(() => {
  window.localStorage.clear();
  stubFetch();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('/foryou cold start', () => {
  it('shows the normal ranking with a one-line explanation, no labels, and a visible Reset', async () => {
    await renderPage();
    expect(feedOrder()).toEqual(TITLES);
    expect(screen.getByText(COLD_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(/what you do stays in this browser/i)).toBeNull();
    expect(screen.queryByTestId('foryou-reason')).toBeNull();
    expect(screen.getByRole('button', { name: 'Reset personalization' })).toBeVisible();
  });

  it('renders a full-layout loading skeleton while the feed is fetching', () => {
    vi.mocked(globalThis.fetch).mockImplementation(() => new Promise(() => {}));
    render(<ForYouPage />);
    const skeleton = screen.getByLabelText('Loading your feed');
    expect(skeleton).toHaveAttribute('aria-busy', 'true');
    expect(skeleton.className).toContain('min-h-screen');
  });

  it('includes the desktop More Intelligence grid in the loading skeleton to match loaded page height', () => {
    vi.mocked(globalThis.fetch).mockImplementation(() => new Promise(() => {}));
    render(<ForYouPage />);
    const gridSection = screen.getByTestId('foryou-skeleton-grid');
    expect(gridSection.className).toContain('hidden');
    expect(gridSection.className).toContain('lg:block');
    const grid = gridSection.querySelector('.grid');
    expect(grid).not.toBeNull();
    expect(grid?.className).toContain('xl:grid-cols-3');
    expect(grid?.children.length).toBe(14);
  });

  it('includes 20 cards in the mobile loading skeleton to match loaded mobile height', () => {
    vi.mocked(globalThis.fetch).mockImplementation(() => new Promise(() => {}));
    render(<ForYouPage />);
    const mobileSkeleton = screen.getByTestId('foryou-skeleton-mobile');
    expect(mobileSkeleton.className).toContain('lg:hidden');
    expect(mobileSkeleton.children.length).toBe(20);
  });

  it('uses 44px tap targets for Save, Hide and Reset', async () => {
    await renderPage();
    const targets = [
      screen.getByRole('button', { name: 'Reset personalization' }),
      ...screen.getAllByRole('button', { name: /^Save story:/ }),
      ...screen.getAllByRole('button', { name: /^Hide story:/ }),
    ];
    for (const target of targets) {
      expect(target.className).toContain('min-h-[44px]');
      expect(target.className).toContain('min-w-[44px]');
    }
  });
});

describe('/foryou learning', () => {
  it('saves a story, keeps the list steady for the visit, then ranks and labels on the next visit', async () => {
    await renderPage();
    for (const b of buttonsFor('Save', 'Lab unveils reasoning model')) expect(b).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(buttonsFor('Save', 'Lab unveils reasoning model')[0]);

    const stored = storedProfile();
    expect(stored.saved).toEqual(['hash-1']);
    expect(stored.categories.ai.w).toBeGreaterThan(0);
    for (const b of buttonsFor('Saved', 'Lab unveils reasoning model')) expect(b).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(WARM_TEXT)).toBeInTheDocument();
    // A tap does not reshuffle the list under the reader.
    expect(feedOrder()).toEqual(TITLES);

    cleanup();
    await renderPage();
    expect(feedOrder()[0]).toBe('Lab unveils reasoning model');
    expect(screen.getAllByText('Because you read AI').length).toBeGreaterThan(0);
    // 8 stories: 2 are exploratory, each rendered in both layouts.
    expect(screen.getAllByText('Something different')).toHaveLength(4);
    for (const b of buttonsFor('Saved', 'Lab unveils reasoning model')) expect(b).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps exploratory stories out of the categories the reader keeps choosing', async () => {
    await renderPage();
    fireEvent.click(buttonsFor('Save', 'Lab unveils reasoning model')[0]);
    fireEvent.click(buttonsFor('Save', 'Open weights model released')[0]);
    cleanup();
    await renderPage();
    const titleByCategory = new Map(STORIES.map(([title, category]) => [title, category]));
    const exploratory = screen
      .getAllByText('Something different')
      .map(label => within(label.parentElement as HTMLElement).getByRole('heading').textContent ?? '');
    expect(exploratory.length).toBeGreaterThan(0);
    for (const title of exploratory) expect(titleByCategory.get(title)).not.toBe('ai');
  });

  it('hides a story at once and keeps it hidden on the next visit', async () => {
    await renderPage();
    fireEvent.click(buttonsFor('Hide', 'Zero-day hits routers')[0]);
    expect(screen.queryAllByText('Zero-day hits routers')).toHaveLength(0);
    expect(storedProfile().hidden).toEqual(['hash-3']);

    cleanup();
    await renderPage();
    expect(feedOrder()).not.toContain('Zero-day hits routers');
  });

  it('keeps the full feed when since-last-seen returns 1 update and falls back if catch-up empties on Hide', async () => {
    vi.restoreAllMocks();
    stubFetch({ slsItems: [FEED[0]], allCaughtUp: true, unreadCount: 0 });
    await renderPage();

    expect(feedOrder()).toEqual(TITLES);
    const viewUpdates = screen.getByRole('button', { name: 'View 1 Updates' });
    fireEvent.click(buttonsFor('Hide', TITLES[1])[0]);
    expect(feedOrder()).toEqual(TITLES.filter(t => t !== TITLES[1]));

    // Opening catch-up shows only the 1 update; hiding it falls back to the remaining full feed.
    fireEvent.click(viewUpdates);
    expect(feedOrder()).toEqual([TITLES[0]]);
    fireEvent.click(buttonsFor('Hide', TITLES[0])[0]);
    expect(feedOrder()).toEqual(TITLES.slice(2));
    expect(screen.queryByText('No events to display.')).toBeNull();
  });

  it('learns from opening a story and still reports the read to the backend', async () => {
    await renderPage();
    const link = screen.getAllByRole('link', { name: 'Lab unveils reasoning model' })[0];
    fireEvent.click(link);
    expect(storedProfile().categories.ai.w).toBeGreaterThan(0);
    const readCall = vi.mocked(globalThis.fetch).mock.calls.find(([url]) => String(url).includes('/api/feed/read-event'));
    expect(readCall).toBeDefined();
  });

  it('un-saves with a second tap and goes back to a cold profile', async () => {
    await renderPage();
    fireEvent.click(buttonsFor('Save', 'Agents ship in IDEs')[0]);
    fireEvent.click(buttonsFor('Saved', 'Agents ship in IDEs')[0]);
    expect(screen.getByText(COLD_TEXT)).toBeInTheDocument();
    expect(storedProfile().saved).toEqual([]);
  });
});

describe('/foryou Reset', () => {
  it('clears the stored profile, brings hidden stories back and returns to the normal ranking', async () => {
    const profile = recordSignal(
      recordSignal(emptyProfile(), 'save', FEED[1], Date.now()),
      'hide',
      FEED[3],
      Date.now(),
    );
    window.localStorage.setItem(FORYOU_PROFILE_KEY, serializeProfile(profile));
    await renderPage();
    expect(screen.getAllByTestId('foryou-reason').length).toBeGreaterThan(0);
    expect(screen.getByText(WARM_TEXT)).toBeInTheDocument();
    expect(feedOrder()).not.toContain('Zero-day hits routers');

    fireEvent.click(screen.getByRole('button', { name: 'Reset personalization' }));

    expect(window.localStorage.getItem(FORYOU_PROFILE_KEY)).toBeNull();
    expect(screen.queryByTestId('foryou-reason')).toBeNull();
    expect(screen.getByText(COLD_TEXT)).toBeInTheDocument();
    expect(feedOrder()).toEqual(TITLES);

    cleanup();
    await renderPage();
    expect(feedOrder()).toEqual(TITLES);
  });
});

describe('/foryou storage failures', () => {
  it.each([
    ['not JSON', '{not json'],
    ['an array', '[]'],
    ['the wrong shape', '{"v":1,"categories":"ai","sources":7,"saved":{"a":1},"hidden":[1,2]}'],
    ['an unknown version', '{"v":99}'],
  ])('renders the normal feed when the stored profile is %s', async (_name, raw) => {
    window.localStorage.setItem(FORYOU_PROFILE_KEY, raw);
    await renderPage();
    expect(feedOrder()).toEqual(TITLES);
    expect(screen.getByText(COLD_TEXT)).toBeInTheDocument();

    // The next tap replaces the junk with a valid profile.
    fireEvent.click(buttonsFor('Save', 'Lab unveils reasoning model')[0]);
    expect(storedProfile().v).toBe(1);
    expect(storedProfile().saved).toEqual(['hash-1']);
  });

  it('renders when reading storage throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    await renderPage();
    expect(feedOrder()).toEqual(TITLES);
    expect(screen.getByText(COLD_TEXT)).toBeInTheDocument();
  });

  it('keeps working for the visit when writing storage throws', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    await renderPage();
    fireEvent.click(buttonsFor('Save', 'Lab unveils reasoning model')[0]);
    for (const b of buttonsFor('Saved', 'Lab unveils reasoning model')) expect(b).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(buttonsFor('Hide', 'Zero-day hits routers')[0]);
    expect(screen.queryAllByText('Zero-day hits routers')).toHaveLength(0);
  });

  it('resets without crashing when removing the stored profile throws', async () => {
    window.localStorage.setItem(FORYOU_PROFILE_KEY, seededAiProfile());
    await renderPage();
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reset personalization' }));
    expect(screen.getByText(COLD_TEXT)).toBeInTheDocument();
    expect(feedOrder()).toEqual(TITLES);
  });

  it('caps an oversized stored profile the next time it is written', async () => {
    const hashes = Array.from({ length: 5000 }, (_, i) => `old-hash-${i}`);
    window.localStorage.setItem(FORYOU_PROFILE_KEY, JSON.stringify({ ...emptyProfile(), hidden: hashes, saved: hashes }));
    await renderPage();
    fireEvent.click(buttonsFor('Save', 'Lab unveils reasoning model')[0]);
    const raw = window.localStorage.getItem(FORYOU_PROFILE_KEY) ?? '';
    expect(raw.length).toBeLessThan(20_000);
    expect(storedProfile().hidden.length).toBeLessThanOrEqual(100);
  });
});
