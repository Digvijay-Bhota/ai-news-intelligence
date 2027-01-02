'use client';

import React, { useState, useEffect, useMemo } from 'react';
import Link from '../../components/Link';
import { fetchTopics } from '../../lib/api';
import { CATEGORY_STYLES, MAIN_CATEGORIES } from '../../lib/categories';
import { FollowButton } from '../../components/FollowButton';
import type { Topic } from '../../types';

export default function TopicsPage() {
  const [topics, setTopics] = useState<Topic[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    async function load() {
      try {
        const res = await fetchTopics();
        if (res.success && res.data) {
          setTopics(res.data.filter(t => t.active === 1));
          const initialQ = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('q') : null;
          if (initialQ) setSearch(initialQ);
        } else {
          setError(true);
        }
      } catch (err) {
        console.error(err);
        setError(true);
      } finally {
        setLoading(false);
      }
    }
    load();
  }, []);

  const filteredTopics = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return topics;
    return topics.filter(t =>
      t.name.toLowerCase().includes(q) || t.slug.toLowerCase().includes(q)
    );
  }, [topics, search]);

  // Group topics alphabetically
  const groupedTopics = useMemo(() => {
    const groups: Record<string, Topic[]> = {};
    for (const t of filteredTopics) {
      const firstChar = t.name.charAt(0).toUpperCase();
      const letter = /^[A-Z]$/.test(firstChar) ? firstChar : '#';
      if (!groups[letter]) groups[letter] = [];
      groups[letter].push(t);
    }
    return Object.keys(groups).sort().reduce((acc, key) => {
      acc[key] = groups[key].sort((a, b) => a.name.localeCompare(b.name));
      return acc;
    }, {} as Record<string, Topic[]>);
  }, [filteredTopics]);

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8">
      {/* Header */}
      <div className="mb-8">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-accent-soft text-accent border border-accent-border uppercase tracking-wide">
                Intelligence Directory
              </span>
              <span className="text-xs text-slate font-mono">
                {topics.length} Tracked Topics
              </span>
            </div>
            <h1 className="text-3xl font-extrabold text-ink tracking-tight">
              Topic Explorer
            </h1>
            <p className="mt-1 text-base text-slate">
              Browse and discover news intelligence across automated semantic entity classifications.
            </p>
          </div>

          {/* Search */}
          <div className="w-full sm:w-72">
            <label htmlFor="topic-search" className="sr-only">Search topics</label>
            <div className="relative">
              <input
                id="topic-search"
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search topics (e.g., SpaceX, AI)..."
                className="w-full px-3.5 py-2 text-base sm:text-sm rounded-lg border border-border bg-surface text-ink placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent"
              />
              {search && (
                <button
                  onClick={() => setSearch('')}
                  className="absolute right-2.5 top-2.5 text-xs text-slate hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
                  aria-label="Clear search"
                >
                  ✕
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Main category chips */}
      <section aria-label="Main categories" className="mb-8">
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate mb-3">
          Main categories
        </h2>
        <div className="flex flex-wrap gap-2">
          {MAIN_CATEGORIES.map(cat => (
            <Link
              key={cat}
              href={`/?category=${cat}`}
              className="inline-flex items-center px-3 py-1.5 rounded-full text-xs font-medium border border-border bg-surface text-charcoal hover:border-accent-border hover:bg-accent-soft hover:text-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {CATEGORY_STYLES[cat].label}
            </Link>
          ))}
        </div>
      </section>

      {loading ? (
        <div className="space-y-6">
          <div className="h-12 bg-skeleton border border-divider rounded-lg animate-pulse" />
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
            {Array.from({ length: 16 }).map((_, i) => (
              <div key={i} className="h-14 bg-skeleton border border-divider rounded-lg animate-pulse" />
            ))}
          </div>
        </div>
      ) : error ? (
        <div role="alert" className="p-12 text-center bg-breaking-soft rounded-xl border border-breaking-border">
          <h3 className="text-lg font-semibold text-ink">Failed to load topics</h3>
          <p className="mt-1 text-sm text-charcoal">Unable to retrieve topics at this time.</p>
        </div>
      ) : filteredTopics.length === 0 ? (
        <div className="p-12 text-center bg-surface rounded-xl border border-border">
          <h3 className="text-lg font-semibold text-ink">No topics match &ldquo;{search}&rdquo;</h3>
          <p className="mt-1 text-sm text-slate">Try searching for a different keyword.</p>
          <button
            onClick={() => setSearch('')}
            className="mt-4 px-3 py-1.5 text-sm font-medium rounded-md bg-accent-soft text-accent border border-accent-border hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Clear Search
          </button>
        </div>
      ) : (
        <div className="space-y-8">
          {Object.entries(groupedTopics).map(([letter, items]) => (
            <section key={letter} aria-labelledby={`letter-${letter}`}>
              <div className="flex items-center gap-3 mb-3 border-b border-divider pb-1">
                <h2 id={`letter-${letter}`} className="text-base font-bold text-accent font-mono">
                  {letter}
                </h2>
                <span className="text-xs text-slate font-mono">
                  ({items.length})
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2.5">
                {items.map((topic) => (
                  <div
                    key={topic.id}
                    className="group flex items-center justify-between p-2.5 rounded-lg bg-surface border border-border hover:border-accent-border hover:shadow-sm transition-all"
                  >
                    <Link
                      href={`/topics/${topic.slug}`}
                      className="flex-1 font-medium text-sm text-ink hover:text-accent truncate focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded mr-2"
                    >
                      {topic.name}
                    </Link>
                    <FollowButton targetType="topic" targetId={topic.slug} targetName={topic.name} compact />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
