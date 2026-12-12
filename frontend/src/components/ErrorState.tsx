import React from 'react';
import { AlertCircleIcon } from './icons';

export function ErrorState({ message, onRetry }: { message: string, onRetry?: () => void }) {
  return (
    <div role="alert" className="bg-breaking-soft border border-breaking-border border-l-4 p-6 rounded-r-lg my-8 w-full">
      <div className="flex items-start">
        <AlertCircleIcon className="h-6 w-6 text-breaking mr-3 shrink-0 mt-0.5" />
        <div>
          <h3 className="text-lg font-medium text-ink">Unable to load feed</h3>
          <p className="mt-2 text-sm text-charcoal">{message}</p>
          {onRetry && (
            <button
              onClick={onRetry}
              className="mt-4 bg-surface text-breaking border border-breaking-border hover:bg-breaking-soft px-4 py-2 rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-breaking focus-visible:ring-offset-paper"
            >
              Try again
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
