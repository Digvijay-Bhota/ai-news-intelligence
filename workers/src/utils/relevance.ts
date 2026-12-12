/**
 * Relevance filter for ingested feed items.
 *
 * Drops items that are clearly not technology or AI news, before they are
 * processed: shopping deals, gift and buying guides, and entertainment or
 * gaming items that are only about a trailer, an episode or a review. The rule
 * reads the item's title only, so it is predictable and easy to check.
 *
 * It is deliberately conservative: an item is dropped only when a "not news"
 * pattern matches, and entertainment and gaming items are kept whenever the
 * title also names a technology or business subject (AI, a platform company,
 * a lawsuit, a price change...). When unsure, the item is kept.
 *
 * Dropped items are stored with status 'filtered' (no Gemini call, not
 * listed anywhere), so deduplication still knows them and each is counted once.
 *
 * Rules, in order (the first that matches is the reason):
 * - 'deals': a shopping-season name (Black Friday, Cyber Monday, Prime Day,
 *   Boxing Day) together with a price word (deal, sale, discount, off, price,
 *   bargain, savings, save, cheaper, low), or a deal or price-cut phrase
 *   ("best deals", "deals on", "% off", "$50 off", "half off", "down to $55",
 *   "is just $280", "lowest price", "all-time low", "is on sale for",
 *   "cheaper than ever", "price drop", "coupon", "promo code"). "deal" alone
 *   is not enough ("merger deal" is news), nor is a season name alone ("Meta's
 *   assistant can now do your Black Friday shopping" is kept).
 * - 'buying_guide': gift guides, gift lists and picks, "gifts under $25",
 *   stocking stuffers, "the N best
 *   ...", and "best ... to buy" / "best ... for <year>".
 * - 'entertainment': a trailer, teaser, episode, season, box-office or
 *   premiere item, unless the title also names a technology or business subject.
 * - 'gaming': a game review, trailer, DLC, expansion or patch-notes item,
 *   unless the title also names a technology or business subject.
 */

export type RelevanceDropReason = 'deals' | 'buying_guide' | 'entertainment' | 'gaming';

const SHOPPING_SEASON = /\b(black friday|cyber monday|prime day|prime big deal days?|boxing day)\b/i;
const BUYING_WORD = /\b(deals?|sales?|discount(s|ed)?|off|prices?|bargains?|savings?|save|cheaper|low)\b/i;
const DEAL_PHRASES: RegExp[] = [
  /\b(best|top|great|early|biggest|favorite|favourite)\b[^.!?]{0,40}\bdeals?\b/i,
  /\bdeals? (on|for|under|you can|we|of the (day|week))\b/i,
  /\b\d{1,3} ?(%|percent) off\b/i,
  /\$\d[\d,]*(\.\d+)? off\b/i,
  /\b(lowest|best) price (ever|yet)\b/i,
  /\ball-time low\b/i,
  /\b(is|are|now|still|goes|go) on sale (for|at|during|today|right now)\b/i,
  /\b(is|are|now|still) on sale$/i,
  /\bcheaper than ever\b/i,
  /\bhalf (off|price)\b/i,
  /\b(down|dropped|drops) to (just |only )?\$\d/i,
  /\b(is|are) (now )?(just|only) \$\d/i,
  /\bprice drops?\b/i,
  /\b(coupon|promo) codes?\b/i,
];
const BUYING_GUIDE: RegExp[] = [
  /\bgift (guides?|ideas)\b/i,
  /\bgifts? for\b/i,
  /\bgifts? (that cost|under) \$\d/i,
  /\bgift picks\b/i,
  /\bstocking stuffers?\b/i,
  /^(the )?\d+ best\b/i,
  /\bbest\b[^.!?]{0,50}\b(to buy|you can buy|for (19|20)\d\d)\b/i,
];
const ENTERTAINMENT_CUE = /\b(trailers?|teasers?|box office|season \d+|episode \d+|series finale|season finale|premieres?|first look)\b/i;
const GAMING_CUE = /\b(game review|review:|dlc|expansion pack|patch notes|speedrun|walkthrough)\b/i;
const GAMING_SUBJECT = /\b(games?|gaming|playstation|ps5|xbox|nintendo|switch 2|steam|zelda|pok[eé]mon|mario|fortnite|minecraft)\b/i;
/** A title naming one of these is kept even with an entertainment or gaming cue. */
const TECH_OR_BUSINESS = new RegExp(
  '\\b(' +
    [
      'ai', 'a\\.i\\.', 'artificial intelligence', 'machine learning', 'chatbots?', 'llms?', 'generative',
      'apps?', 'software', 'chips?', 'gpus?', 'cpus?', 'robots?', 'robotics', 'data', 'privacy', 'security',
      'hack(s|ed|ers?)?', 'breach', 'lawsuits?', 'sues?', 'sued', 'courts?', 'ftc', 'fcc', 'doj', 'regulat\\w*',
      'antitrust', 'layoffs?', 'acqui\\w*', 'merger', 'earnings', 'revenue', 'subscribers?', 'price (hike|increase)s?',
      'streaming', 'netflix', 'disney', 'hbo', 'spotify', 'youtube', 'tiktok', 'apple', 'google', 'microsoft',
      'amazon', 'meta', 'openai', 'nvidia', 'valve', 'sony', 'headsets?', 'vr', 'consoles?', 'deepfakes?', 'unions?',
    ].join('|') +
    ')\\b',
  'i'
);

/** Why the item is not technology or AI news, or null to keep it. */
export function relevanceDropReason(title: string | null | undefined): RelevanceDropReason | null {
  const t = (title ?? '').replace(/[‘’]/g, "'").trim();
  if (!t) return null;
  if ((SHOPPING_SEASON.test(t) && BUYING_WORD.test(t)) || DEAL_PHRASES.some((re) => re.test(t))) return 'deals';
  if (BUYING_GUIDE.some((re) => re.test(t))) return 'buying_guide';
  if (ENTERTAINMENT_CUE.test(t) && !TECH_OR_BUSINESS.test(t) && !GAMING_SUBJECT.test(t)) return 'entertainment';
  if ((GAMING_CUE.test(t) || (ENTERTAINMENT_CUE.test(t) && GAMING_SUBJECT.test(t))) && !TECH_OR_BUSINESS.test(t)) return 'gaming';
  return null;
}
