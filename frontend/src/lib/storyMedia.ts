import type { Article, ClaimComparison, ClaimSourcePosition } from '../types';

export interface ResolvedStoryImage {
  /** Only https URLs sanitized by the API's per-source allow-list are accepted. */
  url: string;
  credit?: string | null;
  sourceUrl?: string | null;
  sourceName?: string | null;
}

export const SINGLE_SOURCE_LABEL = 'Single-source';

/** Only an https URL is ever used as an image source; anything else gets the placeholder. */
export function httpsImageUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** Plain http(s) article link helper; rejects unsafe schemes such as javascript:. */
export function httpArticleUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'https:' || protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** Extracts the hostname of a valid http(s) URL for "Original: <hostname>" attribution. */
export function imageLinkHostname(url: string | null | undefined): string | null {
  const safeUrl = httpArticleUrl(url);
  if (!safeUrl) return null;
  try {
    const hostname = new URL(safeUrl).hostname.replace(/^www\./i, '');
    return hostname || null;
  } catch {
    return null;
  }
}

/**
 * Resolves the optional lead image carried on /events list items (or returns
 * null when absent, null, or non-https so callers show the category tile).
 */
export function eventSummaryImage(
  event: { image_url?: string | null; image_credit?: string | null; image_link?: string | null } | null | undefined,
): ResolvedStoryImage | null {
  if (!event) return null;
  const url = httpsImageUrl(event.image_url);
  if (!url) return null;
  return {
    url,
    credit: event.image_credit?.trim() || null,
    sourceUrl: httpArticleUrl(event.image_link),
    sourceName: null,
  };
}

/**
 * Picks the first article whose image_url passes httpsImageUrl along with its
 * credit and original article link. Returns null when none qualify.
 */
export function firstArticleImage(articles: readonly Article[] = []): ResolvedStoryImage | null {
  for (const article of articles) {
    const url = httpsImageUrl(article.image_url);
    if (url) {
      return {
        url,
        credit: article.image_credit?.trim() || null,
        sourceUrl: httpArticleUrl(article.url),
        sourceName: article.source?.trim() || null,
      };
    }
  }
  return null;
}

const PLACEHOLDER_SOURCE_PATTERN = /^source\s*#\s*\d+$/i;

export function isPlaceholderSourceName(name: string | null | undefined): boolean {
  if (!name || !name.trim()) return true;
  return PLACEHOLDER_SOURCE_PATTERN.test(name.trim());
}

/**
 * Resolves a ClaimSourcePosition publisher name without extra network calls by
 * reusing already-loaded articles and coverage metadata. Replaces internal
 * "SOURCE #<id>" labels with the matching publisher name when available.
 */
export function resolveClaimSource(
  src: ClaimSourcePosition,
  articleById: ReadonlyMap<number, Article>,
  fallbackSingleSource: string | null = null,
): { name: string; url?: string } {
  let matchedArticle: Article | undefined;
  for (const articleId of src.article_ids ?? []) {
    const found = articleById.get(articleId);
    if (found) {
      matchedArticle = found;
      break;
    }
  }

  const rawName = src.source_name?.trim();
  if (rawName && !isPlaceholderSourceName(rawName)) {
    return { name: rawName, url: matchedArticle?.url };
  }

  const articleSource = matchedArticle?.source?.trim();
  if (articleSource && !isPlaceholderSourceName(articleSource)) {
    return { name: articleSource, url: matchedArticle?.url };
  }

  if (fallbackSingleSource && !isPlaceholderSourceName(fallbackSingleSource)) {
    return { name: fallbackSingleSource.trim(), url: matchedArticle?.url };
  }

  return { name: 'Independent source', url: matchedArticle?.url };
}

export function deriveFallbackSingleSource(
  articles: readonly Article[],
  coverageSources: readonly { name: string }[] = [],
  topSource?: string | null,
): string | null {
  const validCoverageNames = coverageSources
    .map(s => s.name?.trim())
    .filter((name): name is string => Boolean(name) && !isPlaceholderSourceName(name));
  if (validCoverageNames.length === 1) return validCoverageNames[0];

  const uniqueArticleSources = Array.from(
    new Set(
      articles
        .map(a => a.source?.trim())
        .filter((name): name is string => Boolean(name) && !isPlaceholderSourceName(name)),
    ),
  );
  if (uniqueArticleSources.length === 1) return uniqueArticleSources[0];

  if (validCoverageNames.length === 0 && topSource?.trim() && !isPlaceholderSourceName(topSource)) {
    return topSource.trim();
  }
  return null;
}

export function eventBackingSourceCount(
  coverageTotalSources: number | undefined | null,
  articles: readonly Article[] = [],
  coverageSources: readonly { name: string }[] = [],
): number {
  if (typeof coverageTotalSources === 'number' && Number.isFinite(coverageTotalSources)) {
    return coverageTotalSources;
  }
  if (coverageSources.length > 0) return coverageSources.length;
  return new Set(articles.map(a => a.source?.trim()).filter(Boolean)).size;
}

export function claimPerspectiveBadge(
  status: ClaimComparison['status'] | string,
  eventSourceCount: number,
): { label: string; type: 'positive' | 'breaking' | 'developing' | 'default' } {
  if (eventSourceCount < 2) {
    return { label: SINGLE_SOURCE_LABEL, type: 'default' };
  }
  switch (status.toLowerCase()) {
    case 'consensus':
      return { label: 'Consensus', type: 'positive' };
    case 'disputed':
      return { label: 'Disputed', type: 'breaking' };
    case 'evolving':
      return { label: 'Evolving', type: 'developing' };
    case 'unconfirmed':
      return { label: 'Unconfirmed', type: 'default' };
    default:
      return { label: status, type: 'default' };
  }
}
