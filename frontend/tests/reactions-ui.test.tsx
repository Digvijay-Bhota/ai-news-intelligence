import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { StoryReactions } from '../src/components/StoryReactions';
import { CommunityDiscussion } from '../src/components/CommunityDiscussion';

const mockJson = (data: unknown, status = 200) =>
  Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  });

describe('StoryReactions UI', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    global.fetch = mockFetch;
    mockFetch.mockReset();
  });

  it('renders contract emoji buttons with aria-pressed, hides zero counts, and restores saved state', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/api/reactions/counts')) {
        return mockJson({
          success: true,
          data: { counts: { 'story:evt-1': { insightful: 3, important: 0, watching: 0, skeptical: 0 } }, generated_at: 1800000000 },
        });
      }
      if (url.startsWith('/api/reactions/mine')) {
        return mockJson({ success: true, data: { reactions: { 'story:evt-1': 'watching' } } });
      }
      return mockJson({ success: true });
    });

    render(<StoryReactions eventHash="evt-1" />);

    const group = screen.getByRole('group', { name: 'Story reactions' });
    const buttons = within(group).getAllByRole('button');
    expect(buttons).toHaveLength(4);
    expect(buttons.map((b) => b.getAttribute('title'))).toEqual(['Insightful', 'Important', 'Watching', 'Skeptical']);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Insightful, 3/ })).toBeInTheDocument();
      // Watching was restored from /mine while KV lagged at 0 -> shows local count 1 and pressed state.
      expect(screen.getByRole('button', { name: /Watching, 1/ })).toHaveAttribute('aria-pressed', 'true');
    });

    expect(screen.getByRole('button', { name: 'Important' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('optimistically increments, switches, and removes counts locally', async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/api/reactions/counts')) {
        return mockJson({
          success: true,
          data: { counts: { 'story:evt-2': { insightful: 2, important: 0, watching: 0, skeptical: 0 } }, generated_at: 1800000000 },
        });
      }
      if (url.startsWith('/api/reactions/mine')) {
        return mockJson({ success: true, data: { reactions: {} } });
      }
      if (url === '/api/reactions' && (init?.method === 'PUT' || init?.method === 'DELETE')) {
        return mockJson({ success: true, data: {} });
      }
      return mockJson({ success: true });
    });

    render(<StoryReactions eventHash="evt-2" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Insightful, 2' })).toBeInTheDocument());

    // Add insightful: 2 -> 3
    fireEvent.click(screen.getByRole('button', { name: 'Insightful, 2' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Insightful, 3' })).toHaveAttribute('aria-pressed', 'true');
    });

    // Switch insightful -> important: 3 -> 2, important 0 -> 1
    fireEvent.click(screen.getByRole('button', { name: 'Important' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Insightful, 2' })).toHaveAttribute('aria-pressed', 'false');
      expect(screen.getByRole('button', { name: 'Important, 1' })).toHaveAttribute('aria-pressed', 'true');
    });

    // Toggle off important: 1 -> 0 (count hidden)
    fireEvent.click(screen.getByRole('button', { name: 'Important, 1' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Important' })).toHaveAttribute('aria-pressed', 'false');
    });
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('reverts optimistic update and shows a short "try again later" message on 429 and reverts on network failure', async () => {
    let failMode: '429' | 'network' = '429';
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/api/reactions/counts')) {
        return mockJson({ success: true, data: { counts: { 'story:evt-3': { insightful: 1, important: 0, watching: 0, skeptical: 0 } }, generated_at: 1800000000 } });
      }
      if (url.startsWith('/api/reactions/mine')) {
        return mockJson({ success: true, data: { reactions: {} } });
      }
      if (url === '/api/reactions' && init?.method === 'PUT') {
        if (failMode === '429') return mockJson({ error: 'Too many reactions right now. Please try again later.' }, 429);
        return Promise.reject(new Error('Network down'));
      }
      return mockJson({ success: true });
    });

    render(<StoryReactions eventHash="evt-3" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Insightful, 1' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Insightful, 1' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/try again later/i);
    });
    expect(screen.getByRole('button', { name: 'Insightful, 1' })).toHaveAttribute('aria-pressed', 'false');

    failMode = 'network';
    fireEvent.click(screen.getByRole('button', { name: 'Skeptical' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/network error/i);
    });
    expect(screen.getByRole('button', { name: 'Skeptical' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });
});

describe('CommunityDiscussion post and reply reactions', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    global.fetch = mockFetch;
    mockFetch.mockReset();
  });

  it('renders Like/Dislike buttons on posts and replies, batches counts, updates optimistically, and reverts on 429', async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/v1/events/evt-c1/community') {
        return mockJson({
          success: true,
          data: {
            items: [
              { id: 'p1', body: 'Top post', author_display_name: 'Alice', created_at: 1700000000, upvotes: 0, reply_count: 1 },
            ],
            next_cursor: null,
          },
        });
      }
      if (url === '/api/v1/community/posts/p1/replies') {
        return mockJson({
          success: true,
          data: {
            items: [{ id: 'r1', body: 'Reply item', author_display_name: 'Bob', created_at: 1700000100, upvotes: 0 }],
          },
        });
      }
      if (url.startsWith('/api/reactions/counts')) {
        return mockJson({
          success: true,
          data: {
            counts: { 'post:p1': { like: 4, dislike: 0 }, 'post:r1': { like: 1, dislike: 0 } },
            generated_at: 1800000000,
          },
        });
      }
      if (url.startsWith('/api/reactions/mine')) {
        return mockJson({ success: true, data: { reactions: {} } });
      }
      if (url === '/api/reactions' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        if (body.target_id === 'r1') {
          return mockJson({ error: 'Too many reactions right now. Please try again later.' }, 429);
        }
        return mockJson({ success: true, data: body });
      }
      return mockJson({ success: true, data: {} });
    });

    render(<CommunityDiscussion eventHash="evt-c1" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Like, 4' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Like, 4' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Like, 5' })).toHaveAttribute('aria-pressed', 'true');
    });

    fireEvent.click(screen.getByText('View Replies (1)'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Like, 1' })).toBeInTheDocument());

    // Second Dislike button belongs to reply r1
    const dislikes = screen.getAllByRole('button', { name: 'Dislike' });
    fireEvent.click(dislikes[1]);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/try again later/i);
    });
    expect(screen.getAllByRole('button', { name: 'Dislike' })[1]).toHaveAttribute('aria-pressed', 'false');
  });
});
