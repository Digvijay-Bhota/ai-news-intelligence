'use client';

import React, { useState } from 'react';
import Link from 'next/link';

export type SuggestionKind = 'idea' | 'bug' | 'other';

const MIN_CHARS = 5;
const MAX_CHARS = 500;

const KINDS: ReadonlyArray<{ value: SuggestionKind; label: string }> = [
  { value: 'idea', label: 'Idea' },
  { value: 'bug', label: 'Bug' },
  { value: 'other', label: 'Other' },
];

type SubmitState =
  | { type: 'success'; text: string }
  | { type: 'rate_limit'; text: string }
  | { type: 'error'; text: string }
  | null;

export function SuggestForm() {
  const [kind, setKind] = useState<SuggestionKind>('idea');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<SubmitState>(null);

  const trimmedLength = message.trim().length;
  const tooLong = trimmedLength > MAX_CHARS;
  const tooShort = trimmedLength > 0 && trimmedLength < MIN_CHARS;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;

    if (trimmedLength === 0) {
      setStatus({ type: 'error', text: 'Please write between 5 and 500 characters.' });
      return;
    }

    setSubmitting(true);
    setStatus(null);

    try {
      const res = await fetch('/api/suggestions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, kind }),
      });

      const body = await res.json().catch(() => null) as { error?: unknown } | null;
      const serverError = typeof body?.error === 'string' && body.error.trim() ? body.error.trim() : null;

      if (res.ok) {
        setMessage('');
        setStatus({ type: 'success', text: 'Thanks, a person reads these.' });
        return;
      }

      if (res.status === 429) {
        setStatus({
          type: 'rate_limit',
          text: 'Too many suggestions sent recently. Please try again later.',
        });
        return;
      }

      if (res.status === 400) {
        setStatus({
          type: 'error',
          text: serverError || 'Please write between 5 and 500 characters.',
        });
        return;
      }

      setStatus({
        type: 'error',
        text: serverError || 'Could not send your suggestion right now. Please try again.',
      });
    } catch {
      setStatus({
        type: 'error',
        text: 'Network error — could not reach the server. Please check your connection and try again.',
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6 bg-surface p-6 sm:p-8 rounded-xl shadow-sm border border-border">
      {status && (
        <div
          role={status.type === 'success' ? 'status' : 'alert'}
          className={`p-4 rounded-md border text-sm leading-relaxed ${
            status.type === 'success'
              ? 'bg-positive-soft text-positive border-positive-border'
              : status.type === 'rate_limit'
                ? 'bg-developing-soft text-developing border-developing-border'
                : 'bg-breaking-soft text-breaking border-breaking-border'
          }`}
        >
          {status.text}
        </div>
      )}

      <fieldset>
        <legend className="block text-sm font-medium text-charcoal mb-2.5">Type</legend>
        <div className="flex flex-wrap gap-2">
          {KINDS.map((option) => {
            const selected = kind === option.value;
            return (
              <label
                key={option.value}
                className={`inline-flex items-center px-3.5 py-1.5 rounded-full text-sm font-medium border cursor-pointer transition-colors focus-within:ring-2 focus-within:ring-accent ${
                  selected
                    ? 'border-accent-border bg-accent-soft text-accent'
                    : 'border-border bg-surface text-charcoal hover:bg-surface-subtle'
                }`}
              >
                <input
                  type="radio"
                  name="suggestion-kind"
                  value={option.value}
                  checked={selected}
                  onChange={() => setKind(option.value)}
                  className="sr-only"
                />
                {option.label}
              </label>
            );
          })}
        </div>
      </fieldset>

      <div>
        <div className="flex items-baseline justify-between gap-2 mb-2">
          <label htmlFor="suggestion-message" className="block text-sm font-medium text-charcoal">
            Your suggestion
          </label>
          <span
            id="suggestion-count"
            className={`font-mono text-xs tabular-nums ${tooLong ? 'text-breaking font-semibold' : 'text-slate'}`}
          >
            {trimmedLength} / {MAX_CHARS}
          </span>
        </div>
        <textarea
          id="suggestion-message"
          rows={5}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Share an idea, report a bug, or suggest a source..."
          aria-describedby="suggestion-hint suggestion-count"
          className="block w-full px-3.5 py-2.5 border border-border rounded-lg bg-surface text-ink placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent text-base sm:text-sm leading-relaxed"
        />
        <p id="suggestion-hint" className="mt-2 text-xs text-slate">
          {tooLong
            ? `Please shorten to ${MAX_CHARS} characters or fewer.`
            : tooShort
              ? `At least ${MIN_CHARS} characters required (${MIN_CHARS - trimmedLength} more).`
              : `${MIN_CHARS}–${MAX_CHARS} characters. Do not include your name, email, or personal details.`}
        </p>
      </div>

      <div className="pt-4 border-t border-divider flex flex-wrap items-center justify-between gap-4">
        <p className="text-xs text-slate">
          Stored without an account or cookie ID.{' '}
          <Link href="/privacy" className="text-accent underline underline-offset-2 hover:no-underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
            Privacy details
          </Link>
        </p>
        <button
          type="submit"
          disabled={submitting}
          className="inline-flex justify-center py-2.5 px-5 border border-accent-border shadow-sm text-sm font-medium rounded-md text-on-solid bg-accent-solid hover:bg-accent-solid-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-accent focus-visible:ring-offset-surface disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {submitting ? 'Sending...' : 'Send suggestion'}
        </button>
      </div>
    </form>
  );
}
