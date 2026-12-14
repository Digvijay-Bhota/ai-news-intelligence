/**
 * Event detail page — renders the stored brief (why it matters, key
 * developments, uncertainties, citations) without duplicating the summary.
 * The backend binding is mocked; no network, model, or production access.
 */
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, cleanup, fireEvent } from '@testing-library/react';
import { env } from 'cloudflare:workers';
import EventPage from '../src/app/events/[hash]/page';
import { detail } from './fixtures/dailyBriefing';

vi.mock('cloudflare:workers', () => ({ env: { HMAC_SECRET: undefined, BACKEND_API: undefined } }));
vi.mock('../src/components/FollowButton', () => ({ FollowButton: () => null }));
vi.mock('../src/components/CommunityDiscussion', () => ({ CommunityDiscussion: () => null }));

const backendFetch = vi.fn();

async function renderPage(body: unknown) {
  backendFetch.mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
  const ui = await EventPage({ params: Promise.resolve({ hash: 'e1' }) });
  return render(ui);
}

beforeEach(() => {
  backendFetch.mockReset();
  (env as unknown as Record<string, unknown>).HMAC_SECRET = 'test-secret-key-32-bytes-long!!';
  (env as unknown as Record<string, unknown>).BACKEND_API = { fetch: backendFetch };
});

afterEach(() => cleanup());

describe('Event detail page — stored brief', () => {
  it('renders why it matters, key developments, uncertainties, and linked citations', async () => {
    const body = detail('e1');
    body.data.brief!.key_developments = ['First development for e1.', 'Second development for e1.'];
    await renderPage(body);

    const brief = screen.getByRole('region', { name: 'AI Intelligence Brief' });
    expect(within(brief).getByText('Significance of e1.')).toBeInTheDocument();
    expect(within(brief).getByText('First development for e1.')).toBeInTheDocument();
    expect(within(brief).getByText('Second development for e1.')).toBeInTheDocument();
    expect(within(brief).getByText('Open question for e1.')).toBeInTheDocument();
    expect(within(brief).getByText('Org e1')).toBeInTheDocument();

    const citation = within(brief).getByRole('link', { name: 'e1 article 1' });
    expect(citation).toHaveAttribute('href', 'https://news.example/e1/1');
    expect(document.getElementById('evidence-sources')).toContainElement(citation);
    expect(document.getElementById('source-material')).toBeInTheDocument();
  });

  it('shows the summary once (in the header), not again inside the brief card', async () => {
    await renderPage(detail('e1'));
    expect(screen.getAllByText('Grounded summary for e1.')).toHaveLength(1);
    expect(screen.queryByText('What is Happening')).not.toBeInTheDocument();
  });

  it('keeps story evolution, source perspectives, source material, and sharing', async () => {
    const body = detail('e1', {
      narrative_delta: {
        previous_version: 1, current_version: 2, summary: 'Evolved.',
        newly_confirmed: [{ statement: 'A newly confirmed fact.', source_references: [11] }],
        changed_claims: [], removed_or_no_longer_supported: [], unchanged_core: [], open_questions: [],
      },
      claim_comparisons: [{ claim: 'Launch date is set.', status: 'consensus', sources: [{ source_id: 1, source_name: 'Source 1', position: 'Confirms.', article_ids: [11] }] }],
    });
    await renderPage(body);
    expect(screen.getByText('Story Evolution')).toBeInTheDocument();
    expect(screen.getByText('A newly confirmed fact.')).toBeInTheDocument();
    expect(screen.getByText('Source Perspectives')).toBeInTheDocument();
    expect(screen.getByText('Launch date is set.')).toBeInTheDocument();
    expect(screen.getByText('Source Material')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Share story:/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
  });

  it('omits internal details ("Version 1", "x articles/day") while keeping Why It Matters and What Remains Uncertain', async () => {
    const body = detail('e1');
    body.data.brief_metadata!.version = 1;
    body.data.intelligence.coverage_density = 4.2;
    await renderPage(body);

    expect(screen.queryByText(/Version\s+1/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/articles\/day/i)).not.toBeInTheDocument();
    expect(screen.getByText('Why It Matters')).toBeInTheDocument();
    expect(screen.getByText('What Remains Uncertain')).toBeInTheDocument();
  });

  it('shows the existing not-yet-generated state without inventing a brief', async () => {
    await renderPage(detail('e1', { brief: null, brief_metadata: null }));
    expect(screen.getByText('Not yet generated')).toBeInTheDocument();
    expect(screen.queryByText('Why It Matters')).not.toBeInTheDocument();
  });

  it('only reads the stored event (one GET, no brief generation)', async () => {
    await renderPage(detail('e1'));
    expect(backendFetch).toHaveBeenCalledTimes(1);
    const req = backendFetch.mock.calls[0][0] as Request;
    expect(req.method).toBe('GET');
    expect(new URL(req.url).pathname).toBe('/api/v1/events/e1');
  });

  it('renders first valid https article image with credit and original link, else category placeholder', async () => {
    const withImage = detail('e1', {}, { category: 'science' });
    withImage.data.articles = [
      { ...withImage.data.articles[0], image_url: 'http://bad.example/a.jpg', image_credit: 'Skip' },
      {
        ...withImage.data.articles[1],
        source: 'The Verge',
        url: 'https://www.theverge.com/ibm-story',
        image_url: 'https://platform.theverge.com/uploads/ibm.jpg',
        image_credit: 'Verge Staff',
      },
    ];
    const { container, unmount } = await renderPage(withImage);
    const heroImg = container.querySelector('img[src="https://platform.theverge.com/uploads/ibm.jpg"]')!;
    expect(heroImg).toBeInTheDocument();
    expect(heroImg).toHaveAttribute('alt', withImage.data.event.title);
    expect(heroImg).toHaveAttribute('loading', 'eager');
    expect(heroImg).toHaveAttribute('fetchpriority', 'high');
    expect(heroImg).toHaveAttribute('decoding', 'async');
    expect(heroImg).toHaveClass('opacity-0');
    const underlay = screen.getByTestId('event-hero-placeholder');
    expect(underlay).toHaveAttribute('data-category', 'science');
    expect(underlay).toHaveAttribute('aria-hidden', 'true');
    expect(underlay).toHaveClass('items-center', 'justify-center');
    fireEvent.load(heroImg);
    expect(heroImg).toHaveClass('opacity-100');
    expect(screen.getByTestId('event-hero-credit')).toHaveTextContent('Image: Verge Staff');
    expect(screen.getByRole('link', { name: /Original: theverge\.com/ })).toHaveAttribute('href', 'https://www.theverge.com/ibm-story');

    fireEvent.error(heroImg);
    expect(container.querySelector('img[src="https://platform.theverge.com/uploads/ibm.jpg"]')).toBeNull();
    expect(screen.getByTestId('event-hero-placeholder')).not.toHaveAttribute('aria-hidden');
    unmount();

    const nullCredit = detail('e1', {}, { category: 'science' });
    nullCredit.data.articles = [
      {
        ...nullCredit.data.articles[0],
        source: 'The Next Web',
        url: 'https://thenextweb.com/news/story',
        image_url: 'https://media.thenextweb.com/photo.jpg',
        image_credit: null,
      },
    ];
    const { container: cNull, unmount: uNull } = await renderPage(nullCredit);
    const heroImg2 = cNull.querySelector('img[src="https://media.thenextweb.com/photo.jpg"]');
    expect(heroImg2).toHaveAttribute('alt', nullCredit.data.event.title);
    expect(screen.getByTestId('event-hero-credit')).toHaveTextContent('Image: The Next Web');
    expect(screen.getByRole('link', { name: /Original: thenextweb\.com/ })).toHaveAttribute('href', 'https://thenextweb.com/news/story');
    uNull();

    const withoutImage = detail('e2', {}, { category: 'security' });
    await renderPage(withoutImage);
    const placeholder = screen.getByTestId('event-hero-placeholder');
    expect(placeholder).toHaveAttribute('data-category', 'security');
    expect(placeholder).toHaveTextContent('Security');
  });

  it('removes the stale Community insights placeholder box above CommunityDiscussion', async () => {
    await renderPage(detail('e1'));
    expect(screen.queryByText(/Community insights and discussion threads will appear here/i)).not.toBeInTheDocument();
  });

  it('resolves SOURCE #<id> labels from loaded articles and gates Consensus on 2+ sources', async () => {
    const multiSource = detail('e1');
    multiSource.data.articles[0].source = 'Reuters';
    multiSource.data.claim_comparisons = [
      {
        claim: 'Multi-source agreement.',
        status: 'consensus',
        sources: [{ source_id: 99, source_name: 'SOURCE #99', position: 'Confirmed.', article_ids: [multiSource.data.articles[0].id] }],
      },
    ];
    const { unmount } = await renderPage(multiSource);
    expect(screen.getByText('Consensus')).toBeInTheDocument();
    const perspectives = screen.getByRole('heading', { name: 'Source Perspectives' }).closest('section')!;
    expect(within(perspectives).getByText('Reuters')).toBeInTheDocument();
    expect(within(perspectives).queryByText('SOURCE #99')).not.toBeInTheDocument();
    expect(backendFetch).toHaveBeenCalledTimes(1);
    unmount();

    const singleSource = detail('e1');
    singleSource.data.coverage.total_sources = 1;
    singleSource.data.coverage.total_articles = 1;
    singleSource.data.articles = [{ ...singleSource.data.articles[0], source: 'The Decoder' }];
    singleSource.data.claim_comparisons = [
      {
        claim: 'Single outlet report.',
        status: 'consensus',
        sources: [{ source_id: 12, source_name: 'Source #12', position: 'Reported.', article_ids: [singleSource.data.articles[0].id] }],
      },
    ];
    await renderPage(singleSource);
    expect(screen.queryByText('Consensus')).not.toBeInTheDocument();
    expect(screen.getByText('Single-source')).toBeInTheDocument();
    expect(screen.getByText('1 article')).toBeInTheDocument();
    expect(screen.getByText('1 source')).toBeInTheDocument();
    expect(screen.getAllByText('The Decoder').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('Source #12')).not.toBeInTheDocument();
  });
});
