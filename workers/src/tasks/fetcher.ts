/**
 * Ingestion Fetcher — RSS/API Support
 */

import type { Env, Source } from '../types';
import { createDbClient, type DbClient } from '../db/client';
import { generateArticleHash } from './normalization';
import { extractArticleImageFields } from '../utils/article-image';
import { decodeHtmlEntities } from '../utils/html-entities';
import { CDATA_PATTERN, parseAttributes, xmlTextContent } from '../utils/image-extraction';

/** external_id and hash inputs exactly as the parser stored them before XML entity decoding. */
export interface LegacyArticleIdentity {
  external_id: string;
  title: string;
  url: string;
}

export interface IngestedArticle {
  external_id: string;
  title: string;
  summary: string | null;
  url: string;
  published_at: number | null;
  raw_content: string | null;
  /**
   * Present only when the pre-decoding parser would have produced a different
   * external_id, title or URL; rows it stored are found through these values.
   */
  legacy?: LegacyArticleIdentity;
  /**
   * Present only when HTML entity / CDATA decoding changed `title` relative to
   * the XML-only parser (`xmlTextContent`); rows stored by that parser match via hash.
   */
  xml_title?: string;
}

/** A NULL, empty or whitespace-only feed_url means the source has no feed to fetch. */
export function hasFeedUrl(source: Pick<Source, 'feed_url'>): source is Pick<Source, 'feed_url'> & { feed_url: string } {
  return typeof source.feed_url === 'string' && source.feed_url.trim() !== '';
}

/** What one feed fetch found; published_at values are Unix seconds. */
export interface IngestResult {
  /** Items parsed from the feed (after collapsing repeated guids). */
  parsed: number;
  /** Items stored as new articles; the rest were already known. */
  inserted: number;
  /** Newest parseable publication time among the parsed items, or null. */
  newest_published_at: number | null;
}

/** A feed request (response and body) still pending after this long counts as a failed fetch. */
export const SOURCE_FETCH_TIMEOUT_MS = 20_000;

export interface FetchTiming {
  /**
   * Milliseconds from sending the feed request until its body was read or the
   * request failed (including a timeout). Null until the request has run.
   */
  response_time_ms: number | null;
}

export interface FetchAndIngestOptions {
  /** Filled in with the feed request's duration, whether the fetch succeeds or fails. */
  timing?: FetchTiming;
  /** Overrides SOURCE_FETCH_TIMEOUT_MS (tests). */
  timeoutMs?: number;
}

export async function fetchAndIngest(env: Env, source: Source, options: FetchAndIngestOptions = {}): Promise<IngestResult> {
  if (!hasFeedUrl(source)) return { parsed: 0, inserted: 0, newest_published_at: null };

  const text = await fetchFeedText(source.feed_url, options);
  const articles = parseRss(text);
  const db = createDbClient(env);
  let ingested = 0;

  for (const article of articles) {
    const hash = await generateArticleHash(article.title, article.url);
    const existingHash = await db.getDedupHash(hash);
    if (existingHash) continue;

    // An edited title changes the hash but keeps the guid; external_id is unique.
    if (await db.getArticleByExternalId(article.external_id)) continue;

    if (
      (article.legacy || article.xml_title) &&
      await isLegacyDuplicate(db, article.legacy, article.xml_title, article.url, article.external_id, hash)
    ) continue;

    // Never throws: no eligible image (or any extraction error) means null fields.
    const image = extractArticleImageFields(article.raw_content, source.name);

    const newArticle = await db.createArticle({
      external_id: article.external_id,
      source_id: source.id,
      title: article.title,
      summary: article.summary,
      url: article.url,
      raw_content: article.raw_content,
      published_at: article.published_at,
      language: 'en',
      status: 'pending',
      image_url: image.image_url,
      image_credit: image.image_credit,
    });

    await db.createDedupHash(hash, newArticle.id);
    ingested++;
  }

  const published = articles.map(a => a.published_at).filter((t): t is number => t !== null);
  return {
    parsed: articles.length,
    inserted: ingested,
    newest_published_at: published.length > 0 ? Math.max(...published) : null,
  };
}

/**
 * Fetches the feed body, bounded by a timeout so one hanging source cannot hold
 * up the sources after it. Only the network step is bounded; the D1 work that
 * follows is not interrupted. The request is called exactly as before
 * (`fetch(url)`); after a timeout it is abandoned, not aborted.
 */
async function fetchFeedText(url: string, options: FetchAndIngestOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? SOURCE_FETCH_TIMEOUT_MS;
  const started = Date.now();
  const request = (async () => {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch ${url}: ${response.statusText}`);
    }
    return response.text();
  })();
  // An abandoned request that fails later must not surface as an unhandled rejection.
  request.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out fetching ${url} after ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
    if (options.timing) options.timing.response_time_ms = Math.max(0, Date.now() - started);
  }
}

/**
 * Rows stored before entity decoding (either pre-PR-#16 raw XML or PR-#16
 * XML-only decoding) keep their earlier external_id and/or title hash;
 * neither is rewritten, so look both up as well.
 */
async function isLegacyDuplicate(
  db: DbClient,
  legacy: LegacyArticleIdentity | undefined,
  xmlTitle: string | undefined,
  url: string,
  externalId: string,
  hash: string,
): Promise<boolean> {
  let legacyHash: string | null = null;
  if (legacy) {
    if (legacy.external_id !== externalId && await db.getArticleByExternalId(legacy.external_id)) return true;
    legacyHash = await generateArticleHash(legacy.title, legacy.url);
    if (legacyHash !== hash && await db.getDedupHash(legacyHash)) return true;
  }
  if (xmlTitle) {
    const xmlHash = await generateArticleHash(xmlTitle, url);
    if (xmlHash !== hash && xmlHash !== legacyHash && await db.getDedupHash(xmlHash)) return true;
  }
  return false;
}

/**
 * Minimal RSS/Atom parser without extra dependencies.
 * Extracts: title, link, description/summary, pubDate/published
 *
 * Plain-text fields (title, summary) decode common HTML entities once per segment
 * (both XML text and CDATA); Atom type="xhtml", links, guids and raw_content keep
 * XML-level behavior unchanged.
 */
export function parseRss(xml: string): IngestedArticle[] {
  const articles: IngestedArticle[] = [];
  const seenIds = new Set<string>();

  // Match both <item> (RSS) and <entry> (Atom)
  const itemMatches = xml.matchAll(/<(item|entry)[\s>]([\s\S]*?)<\/\1>/gi);

  for (const match of itemMatches) {
    const item = match[2];
    const title = plainElementText(item, 'title');
    const link = articleLink(item);
    const summary = plainElementText(item, 'description', 'summary', 'content');
    const pubDateStr = extractTag(item, 'pubDate') || extractTag(item, 'published') || extractTag(item, 'updated');
    const guid = elementText(item, 'guid', 'id');

    if (link && title) {
      const external_id = guid || link;
      if (seenIds.has(external_id)) continue;
      seenIds.add(external_id);

      const parsedDate = pubDateStr ? new Date(pubDateStr).getTime() : NaN;
      const legacy = legacyIdentity(item);
      const xmlTitle = elementText(item, 'title');

      articles.push({
        external_id,
        title,
        summary: summary || null,
        url: link,
        published_at: !isNaN(parsedDate) ? Math.floor(parsedDate / 1000) : null,
        raw_content: match[0],
        ...(legacy && (legacy.external_id !== external_id || legacy.title !== title || legacy.url !== link)
          ? { legacy }
          : {}),
        ...(xmlTitle && xmlTitle !== title ? { xml_title: xmlTitle } : {}),
      });
    }
  }
  return articles;
}

function matchElement(xml: string, tag: string): RegExpMatchArray | null {
  return xml.match(new RegExp(`<${tag}(\\s[^>]*?)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
}

function extractTag(xml: string, tag: string): string | null {
  const match = matchElement(xml, tag);
  return match ? match[2].trim() : null;
}

function plainXmlTextContent(raw: string): string {
  let text = '';
  let last = 0;
  for (const match of raw.matchAll(CDATA_PATTERN)) {
    text += decodeHtmlEntities(raw.slice(last, match.index)) + decodeHtmlEntities(match[1]);
    last = match.index! + match[0].length;
  }
  return text + decodeHtmlEntities(raw.slice(last));
}

function extractElementText(
  xml: string,
  decode: (raw: string) => string,
  tags: readonly string[],
): string | null {
  for (const tag of tags) {
    const match = matchElement(xml, tag);
    if (!match || !match[2].trim()) continue;
    const isXhtml = parseAttributes(match[1] ?? '').type?.trim().toLowerCase() === 'xhtml';
    const text = (isXhtml ? match[2] : decode(match[2])).trim();
    if (text) return text;
  }
  return null;
}

/**
 * Decoded, trimmed plain text of the first listed element with non-empty content,
 * or null. Atom type="xhtml" content is inline markup and kept as-is.
 */
function plainElementText(xml: string, ...tags: string[]): string | null {
  return extractElementText(xml, plainXmlTextContent, tags);
}

/**
 * Decoded, trimmed text of the first listed element with non-empty content,
 * or null. Atom type="xhtml" content is inline markup rather than escaped
 * text, so it is kept as-is and its entities are left for the HTML layer.
 */
function elementText(xml: string, ...tags: string[]): string | null {
  return extractElementText(xml, xmlTextContent, tags);
}

const ALTERNATE_RELS = new Set(['alternate', 'http://www.iana.org/assignments/relation/alternate']);

/** True for an absolute http(s) URL; the value itself is stored unnormalized. */
function isAbsoluteHttpUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    return new URL(value).hostname !== '';
  } catch {
    return false;
  }
}

/**
 * The entry's article URL. An RSS <link> element's text or an Atom link with
 * rel="alternate" wins; an Atom link without rel (alternate by default) is the
 * fallback. Other rels (self, enclosure, related, ...) are never the article.
 * Ties go to document order; only absolute http(s) URLs qualify.
 */
function articleLink(item: string): string | null {
  // Same-length masking: <link> tags inside CDATA HTML are not entry links.
  const masked = item.replace(CDATA_PATTERN, m => ' '.repeat(m.length));
  const closePattern = /<\/link\s*>/gi;
  let fallback: string | null = null;
  // Once no </link> follows, none follows later tags either: never rescan.
  let unclosed = false;

  for (const tag of masked.matchAll(/<link(?=[\s/>])((?:"[^"]*"|'[^']*'|[^'">])*)>/gi)) {
    const attrs = parseAttributes(tag[1]);
    let url: string;
    let preferred: boolean;
    if (attrs.href === undefined) {
      if (unclosed || /\/\s*$/.test(tag[1])) continue;
      const start = tag.index! + tag[0].length;
      closePattern.lastIndex = start;
      const close = closePattern.exec(masked);
      if (!close) {
        unclosed = true;
        continue;
      }
      url = xmlTextContent(item.slice(start, close.index)).trim();
      preferred = true;
    } else {
      const rels = (attrs.rel ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (rels.some(rel => !ALTERNATE_RELS.has(rel))) continue;
      url = attrs.href.trim();
      preferred = rels.length > 0;
    }
    if (!isAbsoluteHttpUrl(url)) continue;
    if (preferred) return url;
    fallback ??= url;
  }
  return fallback;
}

/**
 * The identity the parser computed before entity decoding, Atom rel filtering
 * and URL validation: raw element text, CDATA stripped (single-line only) from
 * the title, and the first <link href> of any rel. Do not change: it must keep
 * matching rows that parser stored.
 */
function legacyIdentity(item: string): LegacyArticleIdentity | null {
  const title = extractTag(item, 'title');
  let link = extractTag(item, 'link');
  if (!link) {
    const linkMatch = item.match(/<link[^>]*href=["']([^"']+)["'][^>]*>/i);
    if (linkMatch) link = linkMatch[1];
  }
  if (!link || !title) return null;
  const guid = extractTag(item, 'guid') || extractTag(item, 'id');
  return {
    external_id: (guid || link).trim(),
    title: title.replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim(),
    url: link.trim(),
  };
}
