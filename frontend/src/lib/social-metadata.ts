import type { Metadata } from 'next';
import { plural } from './utils';

/** Public origin of the production frontend; absolute URLs in share tags and the sitemap use it. */
export const SITE_URL = 'https://frontend.ai-news-intelligence.workers.dev';
export const SITE_NAME = 'AI News Intelligence';
export const SITE_DESCRIPTION =
  'Technology news from several publishers, grouped into events with short AI briefs that link to the original reporting.';

/** Picture shown when a page link is shared (public/og.png). The site's own artwork, never a publisher's. */
export const SHARE_IMAGE = {
  url: '/og.png',
  width: 1200,
  height: 630,
  alt: 'AI News Intelligence: technology news from several sources, each story in a short AI brief',
};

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
    // A page's openGraph replaces the root layout's, so the image has to be repeated here.
    openGraph: { type: 'website', siteName: SITE_NAME, title: fullTitle, description: desc, url: path, locale: 'en_US', images: [SHARE_IMAGE] },
    twitter: { card: 'summary_large_image', title: fullTitle, description: desc, images: [SHARE_IMAGE] },
  };
}

/** Share text for an event page: its title and coverage counts only. */
export function eventShareDescription(articles: number, sources: number): string {
  const a = plural(articles, 'article');
  const s = plural(sources, 'source');
  return `AI brief of this story from ${a} across ${s}, with links to the original reporting.`;
}
