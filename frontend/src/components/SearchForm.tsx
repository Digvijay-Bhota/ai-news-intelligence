'use client';

import { FormEvent, useState } from 'react';
import Link from 'next/link';

interface SearchHit {
  event_hash: string;
  title: string;
}

type State =
  | { status: 'idle' | 'loading' | 'error' }
  | { status: 'done'; mode: 'meaning' | 'keyword'; results: SearchHit[] };

export function SearchForm() {
  const [query, setQuery] = useState('');
  const [state, setState] = useState<State>({ status: 'idle' });

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const q = query.trim();
    if (q.length < 2 || state.status === 'loading') return;
    setState({ status: 'loading' });
    try {
      const res = await fetch(`/api/search?${new URLSearchParams({ q }).toString()}`);
      if (!res.ok) throw new Error(`Search failed: ${res.status}`);
      const body = (await res.json()) as { data: { mode: 'meaning' | 'keyword'; results: SearchHit[] } };
      setState({ status: 'done', mode: body.data.mode, results: body.data.results });
    } catch {
      setState({ status: 'error' });
    }
  }

  return (
    <div>
      <form role="search" onSubmit={onSubmit} className="flex gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search stories"
          placeholder="e.g. chip export rules"
          maxLength={100}
          className="flex-1 min-w-0 min-h-[44px] px-3 bg-surface border border-border text-charcoal rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        />
        <button
          type="submit"
          disabled={state.status === 'loading' || query.trim().length < 2}
          className="min-h-[44px] px-4 font-sans font-bold bg-ink text-paper rounded-sm disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Search
        </button>
      </form>

      <div role="status" aria-live="polite" className="mt-4 font-sans text-sm text-slate">
        {state.status === 'loading' && 'Searching…'}
        {state.status === 'error' && 'Search did not work. Try again.'}
        {state.status === 'done' &&
          (state.results.length === 0
            ? 'No stories found.'
            : state.mode === 'meaning'
              ? 'Closest stories by meaning'
              : 'Stories with these words in the title')}
      </div>

      {state.status === 'done' && state.results.length > 0 && (
        <ul className="mt-3 flex flex-col gap-3">
          {state.results.map((hit) => (
            <li key={hit.event_hash}>
              <Link
                href={`/events/${hit.event_hash}`}
                className="block p-4 bg-surface border border-border hover:border-ink transition-colors font-sans font-bold text-charcoal hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {hit.title}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
