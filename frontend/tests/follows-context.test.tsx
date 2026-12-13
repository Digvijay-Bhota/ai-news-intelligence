/**
 * FollowsProvider: cached follows from localStorage, then a BFF sync.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { FollowsProvider } from '../src/lib/followsContext';
import { FollowButton } from '../src/components/FollowButton';

const CACHE_KEY = 'ai_news_follows';

function renderButtons() {
  render(
    <FollowsProvider>
      <FollowButton targetType="topic" targetId="robotics" />
      <FollowButton targetType="topic" targetId="agents" />
    </FollowsProvider>
  );
}

describe('FollowsProvider', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(CACHE_KEY, JSON.stringify([{ target_type: 'topic', target_id: 'robotics' }]));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('restores cached follows, then replaces them with the BFF list', async () => {
    let respond: (response: Response) => void = () => {};
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () => new Promise<Response>(resolve => { respond = resolve; })
    );

    renderButtons();

    // Usable from the cache before the BFF answers.
    expect(screen.getByRole('button', { name: 'Unfollow robotics' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Follow agents' })).toBeEnabled();
    expect(fetchSpy).toHaveBeenCalledWith('/api/follows');

    const synced = [{ id: 'f1', target_type: 'topic', target_id: 'agents' }];
    respond(new Response(JSON.stringify({ success: true, data: synced }), { status: 200 }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Unfollow agents' })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Follow robotics' })).toBeInTheDocument();
    // The persist effect caches the synced list in a later task than the render
    // that shows it, so wait for the write instead of racing it.
    await waitFor(() => expect(JSON.parse(localStorage.getItem(CACHE_KEY)!)).toEqual(synced));
  });

  it('keeps the cached follows when the BFF sync fails', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 500 }));

    renderButtons();

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/follows'));
    // Let the failed sync settle: its response is handled in later microtasks.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(screen.getByRole('button', { name: 'Unfollow robotics' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Follow agents' })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(CACHE_KEY)!)).toEqual([{ target_type: 'topic', target_id: 'robotics' }]);
  });

  it('uses targetName for FollowButton accessible label instead of exposing event hash id', () => {
    localStorage.clear();
    render(
      <FollowsProvider>
        <FollowButton targetType="event" targetId="abc123def456" targetName="OpenAI ships GPT-6" />
        <FollowButton targetType="event" targetId="deadbeef0000" compact />
      </FollowsProvider>
    );
    expect(screen.getByRole('button', { name: 'Follow OpenAI ships GPT-6' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /abc123def456/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /deadbeef0000/ })).not.toBeInTheDocument();
  });
});
