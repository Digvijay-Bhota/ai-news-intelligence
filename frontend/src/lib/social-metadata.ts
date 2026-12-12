import type { Metadata } from 'next';

/** Public origin of the production frontend; absolute URLs in share tags and the sitemap use it. */
export const SITE_URL = 'https://frontend.ai-news-intelligence.workers.dev';
export const SITE_NAME = 'AI News Intelligence';
export const SITE_DESCRIPTION =
  'Technology news from several publishers, grouped into events with short AI briefs that link to the original reporting.';

/** Longest share description; longer text is cut at a word boundary. */
export const MAX_SHARE_DESCRIPTION = 200;

export function shortDescription(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_SHARE_DESCRIPTION) return clean;
  const cut = clean.slice(0, MAX_SHARE_DESCRIPTION - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 1)).replace(/[\s,;:.-]+$/, '')}…`;
}

/**
 * Title, description, canonical URL, Open Graph and Twitter tags for a page.
 * The text is the site's own: titles and counts, never article text.
 */
export function socialMetadata({ title, description, path }: { title: string; description: string; path: string }): Metadata {
  const desc = shortDescription(description);
  const fullTitle = title === SITE_NAME ? SITE_NAME : `${title} - ${SITE_NAME}`;
  return {
    title: fullTitle,
    description: desc,
    alternates: { canonical: path },
    openGraph: { type: 'website', siteName: SITE_NAME, title: fullTitle, description: desc, url: path, locale: 'en_US' },
    twitter: { card: 'summary', title: fullTitle, description: desc },
  };
}

/** Share text for an event page: its title and coverage counts only. */
export function eventShareDescription(articles: number, sources: number): string {
  const a = `${articles} ${articles === 1 ? 'article' : 'articles'}`;
  const s = `${sources} ${sources === 1 ? 'source' : 'sources'}`;
  return `AI brief of this story from ${a} across ${s}, with links to the original reporting.`;
}
