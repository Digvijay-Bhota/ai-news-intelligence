/**
 * Ingestion Fetcher — RSS/API Support
 */

import type { Env, Source } from '../types';
import { createDbClient, type DbClient } from '../db/client';
import { generateArticleHash } from './normalization';
import { extractArticleImageFields } from '../utils/article-image';
import { decodeHtmlEntities, stripHtmlTags } from '../utils/html-entities';
import { CDATA_PATTERN, parseAttributes, xmlTextContent } from '../utils/image-extraction';
import { noteExternalSubrequest } from './run-budget';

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
  /** Items stored as new articles; the rest were already known or held back. */
  inserted: number;
  /**
   * New items not stored in this run because the source reached
   * MAX_NEW_ARTICLES_PER_SOURCE_PER_RUN. The feed still lists them, so a later
   * run stores them.
   */
  held_back: number;
  /** Newest parseable publication time among the parsed items, or null. */
  newest_published_at: number | null;
}

/**
 * At most this many new articles are stored per source in one run. A source
 * added with a full feed (or a feed that suddenly lists a long backlog) is
 * stored over several hourly runs instead of one, which bounds the D1 writes
 * and the processing backlog a single run can create. Items are taken in
 * feed order, which is newest first for the feeds in use.
 */
export const MAX_NEW_ARTICLES_PER_SOURCE_PER_RUN = 15;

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
  /** Overrides MAX_NEW_ARTICLES_PER_SOURCE_PER_RUN (tests). */
  maxNewArticles?: number;
}

export async function fetchAndIngest(env: Env, source: Source, options: FetchAndIngestOptions = {}): Promise<IngestResult> {
  if (!hasFeedUrl(source)) return { parsed: 0, inserted: 0, held_back: 0, newest_published_at: null };

  const text = await fetchFeedText(source.feed_url, options);
  const articles = parseRss(text);
  const db = createDbClient(env);
  let ingested = 0;

  const items: DedupItem[] = [];
  for (const article of articles) {
    items.push({
      article,
      hash: await generateArticleHash(article.title, article.url),
      legacyHash: article.legacy ? await generateArticleHash(article.legacy.title, article.legacy.url) : null,
      xmlHash: article.xml_title ? await generateArticleHash(article.xml_title, article.url) : null,
    });
  }
  const lookup = hasBatchedDedupLookups(db) ? await batchedDedupLookup(db, items) : perItemDedupLookup(db);

  const cap = Math.max(0, options.maxNewArticles ?? MAX_NEW_ARTICLES_PER_SOURCE_PER_RUN);
  let heldBack = 0;
  // New items past the cap are not stored; these keys stop a repeated item being counted twice.
  const heldBackKeys = new Set<string>();

  // Items are checked and stored in feed order, as before; feeds list the newest first.
  for (const item of items) {
    const { article, hash } = item;
    if (await isKnownArticle(lookup, item)) continue;
    if (ingested >= cap) {
      const hashKey = `h:${hash}`;
      const idKey = `e:${article.external_id}`;
      if (!heldBackKeys.has(hashKey) && !heldBackKeys.has(idKey)) heldBack++;
      heldBackKeys.add(hashKey);
      heldBackKeys.add(idKey);
      continue;
    }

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
    lookup.recordInserted(hash, article.external_id);
    ingested++;
  }

  const published = articles.map(a => a.published_at).filter((t): t is number => t !== null);
  return {
    parsed: articles.length,
    inserted: ingested,
    held_back: heldBack,
    newest_published_at: published.length > 0 ? Math.max(...published) : null,
  };
}

/** A parsed item with every hash its dedupe checks may need (hashing makes no D1 call). */
interface DedupItem {
  article: IngestedArticle;
  hash: string;
  /** Hash of the pre-decoding parser's title and URL, when `article.legacy` is set. */
  legacyHash: string | null;
  /** Hash of the XML-only parser's title, when `article.xml_title` is set. */
  xmlHash: string | null;
}

/** Answers "is this already stored?" for one feed's dedupe checks. */
interface DedupLookup {
  hasDedupHash(hash: string): Promise<boolean>;
  hasExternalId(externalId: string): Promise<boolean>;
  /** An article stored in this run, so later items of the same feed see it (as the database would). */
  recordInserted(hash: string, externalId: string): void;
}

/**
 * Whether an item is already stored. The checks, their order and their
 * short-circuits are those of the per-item lookups this replaced:
 * hash, external_id, then (for items with a legacy identity or an XML-only
 * title) the legacy external_id, the legacy hash and the XML-title hash.
 */
async function isKnownArticle(lookup: DedupLookup, item: DedupItem): Promise<boolean> {
  const { article, hash } = item;
  if (await lookup.hasDedupHash(hash)) return true;
  // An edited title changes the hash but keeps the guid; external_id is unique.
  if (await lookup.hasExternalId(article.external_id)) return true;
  if (article.legacy || article.xml_title) return isLegacyDuplicate(lookup, item);
  return false;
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
    noteExternalSubrequest();
    const response = await fetch(url);
    // Each redirect hop is a subrequest too; at least one happened if the response says so.
    if (response.redirected) noteExternalSubrequest();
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
async function isLegacyDuplicate(lookup: DedupLookup, item: DedupItem): Promise<boolean> {
  const { article, hash, legacyHash, xmlHash } = item;
  const legacy = article.legacy;
  if (legacy) {
    if (legacy.external_id !== article.external_id && await lookup.hasExternalId(legacy.external_id)) return true;
    if (legacyHash !== null && legacyHash !== hash && await lookup.hasDedupHash(legacyHash)) return true;
  }
  if (xmlHash !== null && xmlHash !== hash && xmlHash !== legacyHash && await lookup.hasDedupHash(xmlHash)) return true;
  return false;
}

/** One D1 query per check, as before. Used when the client has no batch lookups. */
function perItemDedupLookup(db: Pick<DbClient, 'getDedupHash' | 'getArticleByExternalId'>): DedupLookup {
  return {
    hasDedupHash: async (hash) => Boolean(await db.getDedupHash(hash)),
    hasExternalId: async (externalId) => Boolean(await db.getArticleByExternalId(externalId)),
    recordInserted: () => {}, // the next lookup reads the database, which already has the row
  };
}

type BatchDedupClient = Pick<DbClient, 'getDedupHash' | 'getArticleByExternalId' | 'findExistingDedupHashes' | 'findExistingExternalIds'>;

function hasBatchedDedupLookups(db: object): db is BatchDedupClient {
  const c = db as Partial<BatchDedupClient>;
  return typeof c.findExistingDedupHashes === 'function' && typeof c.findExistingExternalIds === 'function';
}

/**
 * Prefetches, in two rounds of chunked IN-list queries, every key the checks
 * can ask about, then answers from memory: first all items' hashes; then, only
 * for items whose hash is not stored, their external_ids (current and legacy)
 * and their legacy and XML-title hashes. Rows stored later in this run are
 * added through recordInserted. A key outside the prefetched sets (which the
 * check order should never produce) falls back to a per-item query, so an
 * answer is never guessed.
 */
async function batchedDedupLookup(db: BatchDedupClient, items: DedupItem[]): Promise<DedupLookup> {
  const hashUniverse = new Set(items.map((i) => i.hash));
  const storedHashes = await db.findExistingDedupHashes([...hashUniverse]);

  const unresolved = items.filter((i) => !storedHashes.has(i.hash));
  const idUniverse = new Set<string>();
  const variantHashes = new Set<string>();
  for (const i of unresolved) {
    idUniverse.add(i.article.external_id);
    if (i.article.legacy) idUniverse.add(i.article.legacy.external_id);
    if (i.legacyHash !== null && !hashUniverse.has(i.legacyHash)) variantHashes.add(i.legacyHash);
    if (i.xmlHash !== null && !hashUniverse.has(i.xmlHash)) variantHashes.add(i.xmlHash);
  }
  const [storedIds, storedVariants] = await Promise.all([
    db.findExistingExternalIds([...idUniverse]),
    db.findExistingDedupHashes([...variantHashes]),
  ]);
  for (const h of variantHashes) hashUniverse.add(h);
  for (const h of storedVariants) storedHashes.add(h);

  const insertedHashes = new Set<string>();
  const insertedIds = new Set<string>();
  return {
    async hasDedupHash(hash) {
      if (insertedHashes.has(hash)) return true;
      if (hashUniverse.has(hash)) return storedHashes.has(hash);
      return Boolean(await db.getDedupHash(hash));
    },
    async hasExternalId(externalId) {
      if (insertedIds.has(externalId)) return true;
      if (idUniverse.has(externalId)) return storedIds.has(externalId);
      return Boolean(await db.getArticleByExternalId(externalId));
    },
    recordInserted(hash, externalId) {
      insertedHashes.add(hash);
      insertedIds.add(externalId);
    },
  };
}

/**
 * Minimal RSS/Atom parser without extra dependencies.
 * Extracts: title, link, description/summary, pubDate/published
 *
 * Plain-text fields (title, summary) decode common HTML entities once per segment
 * (both XML text and CDATA) and strip HTML tags; Atom type="xhtml", links, guids
 * and raw_content keep XML-level behavior unchanged.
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
  return stripHtmlTags(text + decodeHtmlEntities(raw.slice(last)));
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
