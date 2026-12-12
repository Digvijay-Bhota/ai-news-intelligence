import React from 'react';

export function TopicBadge({ topic }: { topic: string }) {
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-accent-soft text-accent m-1 border border-accent-border">
      {topic}
    </span>
  );
}
