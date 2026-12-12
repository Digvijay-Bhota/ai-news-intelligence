import React from 'react';

export function LoadingSkeleton() {
  return (
    <div className="bg-surface rounded-xl shadow-sm border border-border overflow-hidden animate-pulse flex flex-col h-full">
      <div className="p-5 flex-1">
        <div className="flex justify-between items-start mb-4">
          <div className="h-4 bg-skeleton rounded w-24"></div>
          <div className="h-3 bg-skeleton rounded w-16"></div>
        </div>
        <div className="h-6 bg-skeleton rounded w-full mb-2"></div>
        <div className="h-6 bg-skeleton rounded w-4/5 mb-4"></div>
        <div className="space-y-2">
          <div className="h-4 bg-skeleton rounded w-full"></div>
          <div className="h-4 bg-skeleton rounded w-5/6"></div>
        </div>
      </div>
      <div className="bg-surface-subtle px-5 py-4 border-t border-divider flex justify-end">
        <div className="h-4 bg-skeleton rounded w-28"></div>
      </div>
    </div>
  );
}
