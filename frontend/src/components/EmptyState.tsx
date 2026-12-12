import React from 'react';

export function EmptyState({ title = "No articles found", message = "We couldn't find any news articles at the moment. Please check back later." }: { title?: string; message?: string }) {
  return (
    <div className="text-center py-16 px-4 bg-surface rounded-xl shadow-sm border border-border w-full">
      <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-surface-subtle border border-divider mb-5">
        <svg role="presentation" aria-hidden="true" focusable="false" className="w-8 h-8 text-slate" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" d="M19 20H5a2 2 0 01-2-2V6a2 2 0 012-2h10a2 2 0 012 2v1m2 13a2 2 0 01-2-2V7m2 13a2 2 0 002-2V9.5L18.5 7H20" />
        </svg>
      </div>
      <h3 className="text-xl font-medium text-ink mb-2">{title}</h3>
      <p className="text-slate">{message}</p>
    </div>
  );
}
