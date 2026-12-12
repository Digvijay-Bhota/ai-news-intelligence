/**
 * Candidate events for matching a newly extracted event.
 *
 * Before the Gemini `event_match` step, candidates are narrowed in two steps:
 * 1. Time window: active events with an article published in the
 *    MATCH_WINDOW_SECONDS before the new article (DbClient.getEventMatchCandidates).
 *    Before this, only the 30 most recently active events were offered, about a
 *    day of news, so a story covered by a second outlet a day or two later
 *    could never be matched.
 * 2. Word overlap: each candidate's title, description and recent headlines
 *    are compared with the new event's title and description and the new
 *    article's headline. Only candidates sharing at least MIN_SHARED_TERMS
 *    content words, with an overlap score of at least MIN_OVERLAP_SCORE, are
 *    kept (at most MAX_MATCH_CANDIDATES, best first).
 *
 * The pre-filter never decides a match on its own: Gemini still decides among
 * the candidates it keeps. When none is kept, no Gemini call is made and the
 * article starts a new event, exactly as when there were no candidates before.
 * The pre-filter is deterministic and makes no network or D1 call.
 */

/** Events whose latest article is older than this, relative to the new article, are not candidates. */
export const MATCH_WINDOW_SECONDS = 72 * 3600;
/** At most this many events are fetched from the window (most recently active first). */
export const MATCH_WINDOW_EVENT_LIMIT = 300;
/** At most this many candidates are sent to Gemini. */
export const MAX_MATCH_CANDIDATES = 8;
/** Overlap score (shared words / words in the smaller set) a candidate needs. */
export const MIN_OVERLAP_SCORE = 0.25;
/** Content words a candidate must share with the new event. */
export const MIN_SHARED_TERMS = 2;

export interface MatchCandidateEvent {
  id: number;
  event_hash: string;
  title: string;
  description: string | null;
  severity: string;
  /** Titles of up to five of the event's articles in the window (may be empty). */
  headlines: string[];
}

export interface NewEventForMatching {
  title: string;
  description: string | null;
  /** Title of the article the event was extracted from. */
  articleTitle: string | null;
}

export interface ScoredCandidate {
  event: MatchCandidateEvent;
  score: number;
  shared: number;
}

const STOP_WORDS = new Set(
  (
    'a an the and or of to in on for with from by at as is are was were be been being its it this that these those ' +
    'new how why what who whom which when where after before over under into about up out more most than not no vs via ' +
    'just says say said your you we our their they them his her has have had will can could would should may might ' +
    'amid against also all any but if so do does did get gets got now one two first last next year years week day ' +
    'here there some other report reports reportedly according'
  ).split(' ')
);

/**
 * Content words of `text`: lower-cased letters and digits, apostrophe-s and
 * stop words removed, words shorter than three letters dropped (numbers kept),
 * and a simple plural ending folded ("secrets" -> "secret", "batteries" -> "battery").
 */
export function contentTerms(text: string | null | undefined): Set<string> {
  const terms = new Set<string>();
  if (!text) return terms;
  const normalized = text.toLowerCase().replace(/[‘’]/g, "'").replace(/'s\b/g, '');
  for (const raw of normalized.match(/[\p{L}\p{N}]+/gu) ?? []) {
    let word = raw;
    const isNumber = /^\p{N}+$/u.test(word);
    if (!isNumber && (word.length < 3 || STOP_WORDS.has(word))) continue;
    if (!isNumber) {
      if (word.length > 4 && word.endsWith('ies')) word = word.slice(0, -3) + 'y';
      else if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1);
    }
    terms.add(word);
  }
  return terms;
}

/** Shared words divided by the size of the smaller set; 0 when fewer than MIN_SHARED_TERMS are shared. */
export function overlapScore(a: Set<string>, b: Set<string>): { score: number; shared: number } {
  if (a.size === 0 || b.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  for (const term of a) if (b.has(term)) shared++;
  if (shared < MIN_SHARED_TERMS) return { score: 0, shared };
  return { score: shared / Math.min(a.size, b.size), shared };
}

function union(...sets: Set<string>[]): Set<string> {
  const out = new Set<string>();
  for (const s of sets) for (const t of s) out.add(t);
  return out;
}

/** The candidates worth asking Gemini about, best first; empty when none passes. */
export function selectMatchCandidates(
  newEvent: NewEventForMatching,
  candidates: MatchCandidateEvent[],
  limit: number = MAX_MATCH_CANDIDATES
): ScoredCandidate[] {
  const query = union(contentTerms(newEvent.title), contentTerms(newEvent.description), contentTerms(newEvent.articleTitle));
  const scored: ScoredCandidate[] = [];
  for (const event of candidates) {
    const terms = union(contentTerms(event.title), contentTerms(event.description), ...event.headlines.map((h) => contentTerms(h)));
    const { score, shared } = overlapScore(query, terms);
    if (score >= MIN_OVERLAP_SCORE) scored.push({ event, score, shared });
  }
  // Best score first; ties keep the input order (most recently active first).
  return scored
    .map((s, i) => ({ s, i }))
    .sort((x, y) => y.s.score - x.s.score || y.s.shared - x.s.shared || x.i - y.i)
    .slice(0, Math.max(0, limit))
    .map(({ s }) => s);
}
