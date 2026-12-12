import React, { ReactNode } from 'react';

/** Shared layout for the plain-text information pages (About, Sources, Privacy, Terms). */
export function InfoPage({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <article className="max-w-3xl mx-auto py-4">
      <h1 className="text-3xl sm:text-4xl font-extrabold text-ink tracking-tight mb-4">{title}</h1>
      {intro && <p className="text-lg text-charcoal leading-relaxed mb-8">{intro}</p>}
      <div className="space-y-8 text-base text-charcoal leading-relaxed">{children}</div>
    </article>
  );
}

export function InfoSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="text-xl font-bold text-ink">{title}</h2>
      {children}
    </section>
  );
}

export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded"
    >
      {children}
    </a>
  );
}

export const listClass = 'list-disc pl-6 space-y-2';
