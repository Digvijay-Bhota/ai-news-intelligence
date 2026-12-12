import React from 'react';

export function SourceChip({ name, url, className = '' }: { name: string, url?: string, className?: string }) {
  // Use a generic favicon service or just text if no url
  let host = '';
  try {
    if (url) {
      host = new URL(url).hostname;
    }
  } catch {}
  
  const faviconUrl = host ? `https://www.google.com/s2/favicons?domain=${host}&sz=32` : null;

  return (
    <span className={`inline-flex items-center gap-1.5 font-sans text-[11px] font-bold uppercase tracking-wider text-ink bg-surface-subtle px-2 py-0.5 rounded-sm border border-border ${className}`}>
      {faviconUrl && (
        <img src={faviconUrl} alt="" className="w-3.5 h-3.5 object-contain rounded-sm source-favicon" loading="lazy" />
      )}
      {name}
    </span>
  );
}
