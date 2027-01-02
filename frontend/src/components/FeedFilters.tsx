'use client';

import React, { useState, useEffect, useRef } from 'react';
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { fetchTopics, fetchSources } from '../lib/api';
import { CATEGORY_STYLES, MAIN_CATEGORIES } from '../lib/categories';
import type { Topic, Source } from '../types';

export function FeedFilters() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const [topics, setTopics] = useState<Topic[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  
  const currentQ = searchParams.get('q') || '';
  const currentTopic = searchParams.get('topic') || '';
  const currentSource = searchParams.get('source_id') || '';
  const currentCategory = searchParams.get('category') || '';

  const [localQ, setLocalQ] = useState(currentQ);
  const [syncedQ, setSyncedQ] = useState(currentQ);

  // When the URL query changes (navigation, clear), the input follows it.
  if (currentQ !== syncedQ) {
    setSyncedQ(currentQ);
    setLocalQ(currentQ);
  }

  const debounceTimer = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    let mounted = true;
    Promise.all([fetchTopics(), fetchSources()])
      .then(([topicsRes, sourcesRes]) => {
        if (mounted) {
          if (topicsRes.success) setTopics(topicsRes.data);
          if (sourcesRes.success) setSources(sourcesRes.data);
        }
      })
      .catch(err => console.error('Failed to load metadata:', err));
    return () => { mounted = false; };
  }, []);

  const updateFilters = (key: string, value: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (value) {
      params.set(key, value);
    } else {
      params.delete(key);
    }
    router.push(`${pathname}?${params.toString()}`);
  };

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setLocalQ(val);

    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current);
    }
    debounceTimer.current = setTimeout(() => {
      updateFilters('q', val);
    }, 500);
  };

  const handleClearSearch = () => {
    setLocalQ('');
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    updateFilters('q', '');
  };

  const hasFilters = currentQ || currentTopic || currentSource || currentCategory;

  return (
    <div className="space-y-4 mb-6">
      {/* Main category chips (client-side filter on loaded items; no new backend calls) */}
      <div role="group" aria-label="Filter by category" className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-pressed={!currentCategory}
          onClick={() => updateFilters('category', '')}
          className={`min-h-[44px] sm:min-h-0 rounded-full border px-3 py-1 font-sans text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
            !currentCategory
              ? 'border-accent-border bg-accent-soft text-accent'
              : 'border-border bg-surface text-charcoal hover:bg-surface-subtle'
          }`}
        >
          All
        </button>
        {MAIN_CATEGORIES.map(cat => {
          const active = currentCategory === cat;
          return (
            <button
              key={cat}
              type="button"
              aria-pressed={active}
              onClick={() => updateFilters('category', active ? '' : cat)}
              className={`min-h-[44px] sm:min-h-0 rounded-full border px-3 py-1 font-sans text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                active
                  ? 'border-accent-border bg-accent-soft text-accent'
                  : 'border-border bg-surface text-charcoal hover:bg-surface-subtle'
              }`}
            >
              {CATEGORY_STYLES[cat].label}
            </button>
          );
        })}
      </div>

      <div className="bg-surface p-4 rounded-lg shadow-sm border border-border flex flex-col md:flex-row gap-4">
        <div className="flex-grow relative">
          <label htmlFor="search" className="sr-only">Search</label>
          <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
            <svg role="presentation" className="h-5 w-5 text-slate" aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </div>
          <input
            id="search"
            type="text"
            value={localQ}
            onChange={handleSearchChange}
            placeholder="Search articles..."
            className="block w-full pl-10 pr-10 py-2 border border-border rounded-md leading-5 bg-surface text-ink placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent text-base sm:text-sm"
          />
          {localQ && (
            <button
              onClick={handleClearSearch}
              className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
              aria-label="Clear search"
            >
              <svg role="presentation" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>

        <div className="flex flex-col sm:flex-row gap-4">
          <select
            value={currentTopic}
            onChange={(e) => updateFilters('topic', e.target.value)}
            className="block w-full md:w-48 pl-3 pr-10 py-2 text-base border border-border bg-surface text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent sm:text-sm rounded-md"
            aria-label="Filter by Topic"
          >
            <option value="">All Topics</option>
            {topics.map(t => (
              <option key={t.id} value={t.slug}>{t.name}</option>
            ))}
          </select>

          <select
            value={currentSource}
            onChange={(e) => updateFilters('source_id', e.target.value)}
            className="block w-full md:w-48 pl-3 pr-10 py-2 text-base border border-border bg-surface text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent sm:text-sm rounded-md"
            aria-label="Filter by Source"
          >
            <option value="">All Sources</option>
            {sources.map(s => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
        </div>

        {hasFilters && (
          <div className="flex items-center">
            <button
              onClick={() => router.push(pathname)}
              className="min-h-[44px] sm:min-h-0 text-sm text-accent hover:underline font-medium whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
            >
              Clear All
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
