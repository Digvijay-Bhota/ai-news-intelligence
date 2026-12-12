/**
 * Pure, single-pass HTML entity decoder and tag stripper for plain-text feed
 * fields (title, summary).
 *
 * Unknown, malformed, and out-of-range/control numeric entities are preserved verbatim
 * so plain text (e.g. "AT&T", "&foo;") is never corrupted and double-encoded text
 * (e.g. "&amp;lt;", "&amp;#8217;") is only unwrapped by one layer.
 */

export const HTML_NAMED_ENTITIES: ReadonlyMap<string, string> = new Map<string, string>([
  // Core XML / HTML entities (preserve exact case distinction for Latin letters below)
  ['amp', '&'],
  ['AMP', '&'],
  ['lt', '<'],
  ['LT', '<'],
  ['gt', '>'],
  ['GT', '>'],
  ['quot', '"'],
  ['QUOT', '"'],
  ['apos', "'"],
  // Whitespace
  ['nbsp', ' '],
  ['ensp', '\u2002'],
  ['emsp', '\u2003'],
  ['thinsp', '\u2009'],
  // Typographic punctuation
  ['hellip', '\u2026'],
  ['ndash', '\u2013'],
  ['mdash', '\u2014'],
  ['minus', '\u2212'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['sbquo', '\u201a'],
  ['ldquo', '\u201c'],
  ['rdquo', '\u201d'],
  ['bdquo', '\u201e'],
  ['laquo', '\u00ab'],
  ['raquo', '\u00bb'],
  ['lsaquo', '\u2039'],
  ['rsaquo', '\u203a'],
  ['bull', '\u2022'],
  ['middot', '\u00b7'],
  ['sect', '\u00a7'],
  ['para', '\u00b6'],
  ['dagger', '\u2020'],
  ['Dagger', '\u2021'],
  ['prime', '\u2032'],
  ['Prime', '\u2033'],
  ['iexcl', '\u00a1'],
  ['iquest', '\u00bf'],
  // Legal, currency, math & symbols
  ['copy', '\u00a9'],
  ['COPY', '\u00a9'],
  ['reg', '\u00ae'],
  ['REG', '\u00ae'],
  ['trade', '\u2122'],
  ['TRADE', '\u2122'],
  ['euro', '\u20ac'],
  ['pound', '\u00a3'],
  ['yen', '\u00a5'],
  ['cent', '\u00a2'],
  ['curren', '\u00a4'],
  ['deg', '\u00b0'],
  ['plusmn', '\u00b1'],
  ['times', '\u00d7'],
  ['divide', '\u00f7'],
  ['micro', '\u00b5'],
  ['permil', '\u2030'],
  ['frac14', '\u00bc'],
  ['frac12', '\u00bd'],
  ['frac34', '\u00be'],
  ['le', '\u2264'],
  ['ge', '\u2265'],
  ['ne', '\u2260'],
  ['approx', '\u2248'],
  ['larr', '\u2190'],
  ['uarr', '\u2191'],
  ['rarr', '\u2192'],
  ['darr', '\u2193'],
  // Common Latin letters with diacritics
  ['Agrave', '\u00c0'],
  ['Aacute', '\u00c1'],
  ['Auml', '\u00c4'],
  ['Ccedil', '\u00c7'],
  ['Egrave', '\u00c8'],
  ['Eacute', '\u00c9'],
  ['Ntilde', '\u00d1'],
  ['Ouml', '\u00d6'],
  ['Uuml', '\u00dc'],
  ['szlig', '\u00df'],
  ['agrave', '\u00e0'],
  ['aacute', '\u00e1'],
  ['acirc', '\u00e2'],
  ['auml', '\u00e4'],
  ['aring', '\u00e5'],
  ['aelig', '\u00e6'],
  ['ccedil', '\u00e7'],
  ['egrave', '\u00e8'],
  ['eacute', '\u00e9'],
  ['ecirc', '\u00ea'],
  ['euml', '\u00eb'],
  ['iacute', '\u00ed'],
  ['icirc', '\u00ee'],
  ['iuml', '\u00ef'],
  ['ntilde', '\u00f1'],
  ['oacute', '\u00f3'],
  ['ocirc', '\u00f4'],
  ['ouml', '\u00f6'],
  ['oslash', '\u00f8'],
  ['uacute', '\u00fa'],
  ['ucirc', '\u00fb'],
  ['uuml', '\u00fc'],
  ['yacute', '\u00fd'],
  ['yuml', '\u00ff'],
]);

const ENTITY_PATTERN = /&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g;

function isValidDecodedCodePoint(cp: number): boolean {
  if (!Number.isSafeInteger(cp) || cp <= 0 || cp > 0x10ffff) return false;
  // Reject C0 controls other than tab/LF/CR, plus DEL and C1 controls.
  if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) return false;
  if (cp >= 0x7f && cp <= 0x9f) return false;
  // Reject UTF-16 surrogates.
  if (cp >= 0xd800 && cp <= 0xdfff) return false;
  return true;
}

/**
 * Decode common HTML named entities and decimal/hex numeric entities in a single pass.
 * Non-entity text, unknown entities, malformed entities, and disallowed code points
 * are preserved untouched.
 */
export function decodeHtmlEntities(value: string): string {
  if (!value || !value.includes('&')) return value;

  return value.replace(
    ENTITY_PATTERN,
    (match, decDigits?: string, hexDigits?: string, named?: string): string => {
      if (named !== undefined) {
        return HTML_NAMED_ENTITIES.get(named) ?? match;
      }

      const digits = decDigits ?? hexDigits!;
      const cp = Number.parseInt(digits, decDigits !== undefined ? 10 : 16);
      if (!isValidDecodedCodePoint(cp)) {
        return match;
      }

      return String.fromCodePoint(cp);
    },
  );
}

const SCRIPT_STYLE_PATTERN = /<(script|style)(?=[\s/>])[^>]*>[\s\S]*?<\/\1\s*>/gi;
const COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const BLOCK_OR_MEDIA_TAG_PATTERN =
  /^<\/?(?:address|article|aside|blockquote|br|caption|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|iframe|img|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?=[\s/>])/i;
const HTML_TAG_PATTERN = /<[a-zA-Z/!][^>]*>/g;

/**
 * Remove `<script>`/`<style>` contents, comments, and well-formed HTML tags
 * (`<[a-zA-Z/!][^>]*>`), collapse whitespace, and trim without decoding entities.
 * Plain `<` comparisons such as `"a < b"` stay unchanged.
 */
export function stripHtmlTags(value: string): string {
  if (!value) return value;
  let cleaned = value;
  if (cleaned.includes('<')) {
    cleaned = cleaned
      .replace(SCRIPT_STYLE_PATTERN, ' ')
      .replace(COMMENT_PATTERN, '')
      .replace(HTML_TAG_PATTERN, (tag) => (BLOCK_OR_MEDIA_TAG_PATTERN.test(tag) ? ' ' : ''));
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

/**
 * Decode common HTML entities once, then drop `<script>`/`<style>` contents and
 * well-formed HTML tags, collapse whitespace, and trim. Never decodes twice.
 */
export function stripHtml(value: string): string {
  return stripHtmlTags(decodeHtmlEntities(value));
}

/**
 * Decode HTML entities and strip HTML tags in plain-text article fields (`title`
 * and `summary`) once at the API response serialization boundary without mutating
 * the input row or touching URLs, IDs, `raw_content`, or any other keys.
 */
export function decodeArticleTextFields<T extends { title: string; summary?: string | null }>(
  article: T,
): T {
  const title = typeof article.title === 'string' ? stripHtml(article.title) : article.title;
  const summary = typeof article.summary === 'string' ? stripHtml(article.summary) : article.summary;

  if (title === article.title && summary === article.summary) {
    return article;
  }

  return {
    ...article,
    ...(title !== article.title ? { title } : {}),
    ...(summary !== article.summary ? { summary } : {}),
  } as T;
}
