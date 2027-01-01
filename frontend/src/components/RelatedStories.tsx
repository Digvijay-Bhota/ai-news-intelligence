'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { SectionLabel } from './Foundations';

interface RelatedEvent {
  event_hash: string;
  title: string;
  started_at: number | null;
}

/** Other stories close in meaning to this one. Shows nothing when there are none. */
export function RelatedStories({ eventHash }: { eventHash: string }) {
  const [loaded, setLoaded] = useState<{ eventHash: string; related: RelatedEvent[] } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/events/${encodeURIComponent(eventHash)}/related`, { signal: controller.signal });
        if (!res.ok) return;
        const body = (await res.json()) as { data?: { related?: RelatedEvent[] } };
        setLoaded({ eventHash, related: body.data?.related ?? [] });
      } catch {
        // An optional section: leave it out.
      }
    })();
    return () => controller.abort();
  }, [eventHash]);

  const related = loaded?.eventHash === eventHash ? loaded.related : [];
  if (related.length === 0) return null;

  return (
    <section aria-label="Related stories" className="mb-16">
      <SectionLabel>Related Stories</SectionLabel>
      <ul className="mt-6 flex flex-col gap-3">
        {related.map((story) => (
          <li key={story.event_hash}>
            <Link
              href={`/events/${story.event_hash}`}
              className="block p-4 bg-surface border border-border hover:border-ink transition-colors font-sans font-bold text-charcoal hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {story.title}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
