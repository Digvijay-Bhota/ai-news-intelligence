import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { RelatedStories } from '../src/components/RelatedStories';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubFetch(related: unknown[], status = 200) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, data: { related } }), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('RelatedStories', () => {
  it('links to each related story', async () => {
    const fetchMock = stubFetch([{ event_hash: 'e2', title: 'A second story', started_at: 100 }]);
    render(<RelatedStories eventHash="e1" />);
    expect(await screen.findByRole('link', { name: 'A second story' })).toHaveAttribute('href', '/events/e2');
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/events/e1/related');
  });

  it('shows nothing when the request fails', async () => {
    const fetchMock = stubFetch([], 500);
    const { container } = render(<RelatedStories eventHash="e1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
