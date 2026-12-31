'use client';

import React, { useState } from 'react';

interface Explanation {
  explanation: string;
  terms: { term: string; meaning: string }[];
}

const FALLBACK_ERROR = 'Could not explain this story right now. Please try again later.';

/** One button that asks for a plain-language version of the event's brief. Nothing runs until clicked. */
export function ExplainEvent({ eventHash }: { eventHash: string }) {
  const [state, setState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [data, setData] = useState<Explanation | null>(null);
  const [message, setMessage] = useState('');

  async function explain() {
    setState('loading');
    try {
      const res = await fetch(`/api/events/${encodeURIComponent(eventHash)}/explain`, { method: 'POST' });
      const body = (await res.json()) as { data?: Explanation; error?: string };
      if (!res.ok || !body.data) {
        setMessage(body.error || FALLBACK_ERROR);
        setState('error');
        return;
      }
      setData(body.data);
      setState('done');
    } catch {
      setMessage(FALLBACK_ERROR);
      setState('error');
    }
  }

  return (
    <div className="mb-8 max-w-3xl font-sans">
      {state !== 'done' && (
        <button
          type="button"
          onClick={explain}
          disabled={state === 'loading'}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-accent-border bg-accent-soft px-4 py-2 text-sm font-semibold text-accent hover:underline disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {state === 'loading' ? 'Explaining…' : state === 'error' ? 'Try again' : 'Explain this simply'}
        </button>
      )}
      <div aria-live="polite">
        {state === 'error' && <p className="mt-2 text-sm text-slate">{message}</p>}
        {state === 'done' && data && (
          <section aria-label="Simple explanation" className="rounded-xl border border-border bg-surface p-5">
            <h2 className="mb-2 text-xs font-bold uppercase tracking-widest text-slate">In simple words</h2>
            <p className="font-serif text-lg leading-relaxed text-charcoal">{data.explanation}</p>
            {data.terms.length > 0 && (
              <dl className="mt-4 space-y-2 text-sm">
                {data.terms.map((t) => (
                  <div key={t.term}>
                    <dt className="inline font-bold text-ink">{t.term}: </dt>
                    <dd className="inline text-charcoal">{t.meaning}</dd>
                  </div>
                ))}
              </dl>
            )}
            <p className="mt-4 text-xs text-muted">AI-written from this story&apos;s brief. Check the sources below.</p>
          </section>
        )}
      </div>
    </div>
  );
}
