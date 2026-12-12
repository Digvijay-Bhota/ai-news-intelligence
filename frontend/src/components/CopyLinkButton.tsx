'use client';

import React, { useState } from 'react';

/**
 * Copies the canonical page URL to the clipboard using existing theme tokens.
 * No network calls or tracking.
 */
export function CopyLinkButton({
  path,
  label = 'Copy link',
  className = '',
}: {
  path: string;
  label?: string;
  className?: string;
}) {
  const [status, setStatus] = useState('');

  async function handleCopy() {
    const url = new URL(path, window.location.origin).toString();
    try {
      await navigator.clipboard.writeText(url);
      setStatus('Link copied');
    } catch {
      setStatus(`Copy this link: ${url}`);
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={handleCopy}
        className={`inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 font-sans text-xs font-semibold text-charcoal hover:bg-surface-subtle hover:text-ink transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${className}`}
      >
        <svg
          aria-hidden="true"
          focusable="false"
          className="h-3.5 w-3.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </svg>
        {label}
      </button>
      <span role="status" aria-live="polite" className="font-sans text-xs text-slate break-all">
        {status}
      </span>
    </span>
  );
}
