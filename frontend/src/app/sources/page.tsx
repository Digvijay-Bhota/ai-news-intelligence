'use client';

import React, { useEffect, useState } from 'react';
import Link from '../../components/Link';
import { fetchSources } from '../../lib/api';
import { formatRelativeTime } from '../../lib/utils';
import { InfoPage, InfoSection, ExternalLink } from '../../components/InfoPage';
import type { Source } from '../../types';

function lastFetch(source: Source): string {
  if (!source.last_fetched_at) return 'Not fetched successfully yet';
  const exact = new Date(source.last_fetched_at * 1000).toISOString().replace('T', ' ').slice(0, 16);
  return `${formatRelativeTime(source.last_fetched_at)} (${exact} UTC)`;
}

export default function SourcesPage() {
  const [sources, setSources] = useState<Source[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchSources(controller.signal)
      .then((res) => {
        if (res.success && res.data) setSources(res.data.filter((s) => s.active === 1));
        else setError(true);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(true);
        console.error(err);
      });
    return () => controller.abort();
  }, []);

  return (
    <InfoPage
      title="Sources"
      intro="Every article on this site comes from the public RSS feed of one of these publishers, and links back to the publisher's own page."
    >
      <InfoSection title="Active sources">
        {error && <p role="alert">The source list could not be loaded. Please try again later.</p>}
        {!error && sources === null && <p aria-live="polite">Loading sources…</p>}
        {sources && sources.length === 0 && <p>No active sources.</p>}
        {sources && sources.length > 0 && (
          <ul className="divide-y divide-divider border-y border-divider" aria-label="Active sources">
            {sources.map((s) => (
              <li key={s.id} className="py-4 flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-1">
                <span className="font-semibold text-ink">
                  <ExternalLink href={s.base_url}>{s.name}</ExternalLink>
                </span>
                <span className="text-sm text-slate">Last successful fetch: {lastFetch(s)}</span>
              </li>
            ))}
          </ul>
        )}
      </InfoSection>
      <InfoSection title="How sources are read">
        <p>
          Feeds are read once an hour. A feed that keeps failing is retried less often, at least every six hours, so
          its last successful fetch can be days old. Its earlier articles stay on the site. Headlines and summaries
          are shown as the feed provides them; the full article is on the publisher&apos;s site.
        </p>
        <p>
          See <Link href="/about" className="text-accent underline underline-offset-2 hover:no-underline">About</Link>{' '}
          for how articles become events and briefs.
        </p>
      </InfoSection>
    </InfoPage>
  );
}
