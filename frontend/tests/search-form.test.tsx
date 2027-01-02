import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { SearchForm } from '../src/components/SearchForm';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function search(text: string, response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  render(<SearchForm />);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  return fetchMock;
}

describe('SearchForm', () => {
  it('lists the matching stories', async () => {
    const body = { success: true, data: { mode: 'meaning', results: [{ event_hash: 'e1', title: 'New chip rules' }] } };
    const fetchMock = search('chip exports', new Response(JSON.stringify(body)));
    expect(await screen.findByRole('link', { name: 'New chip rules' })).toHaveAttribute('href', '/events/e1');
    expect(screen.getByRole('status')).toHaveTextContent('by meaning');
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/search?q=chip+exports');
  });

  it('says when the search fails', async () => {
    search('chips', new Response('', { status: 500 }));
    expect(await screen.findByText('Search did not work. Try again.')).toBeInTheDocument();
  });
});
