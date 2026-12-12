/**
 * Relevance filter for ingested feed items.
 *
 * Drops items that are clearly not technology or AI news, before they are
 * processed: shopping deals, gift and buying guides, and entertainment or
 * gaming items that are only about a trailer, an episode or a game review. The rule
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
 *   Boxing Day) together with a shopping word (deal, discount, bargain, save,
 *   savings, cheaper), or a consumer price-cut phrase ("% off", "$50 off",
 *   "half off", "lowest price ever", "best price of the year", "all-time low",
 *   "is on sale for", "cheaper than ever", "coupon", "promo code", "best
 *   deals", "deals we've found", "deals of the day"). Not enough on their own:
 *   "deal(s)" ("strikes deals for licensed data", "the biggest AI deals of
 *   2026"), a season name with sales or prices ("Shopify hits $9B in Black
 *   Friday sales", "FTC investigates Black Friday price hikes"), or a price
 *   ("Nvidia stock drops to $95", "the API is now just $3 per million tokens").
 * - 'buying_guide': gift guides, gift ideas and gift picks, "gifts under $25",
 *   stocking stuffers, and "best ... to buy" / "best ... to gift". Rankings
 *   such as "The 5 best AI coding models of 2026" are kept.
 * - 'entertainment': a trailer, teaser, episode, season, series or season
 *   finale, or box-office item, unless the title also names a technology,
 *   science or business subject (TECH_OR_BUSINESS: AI, devices, space,
 *   vehicles, companies, law, money...).
 * - 'gaming': a game review, DLC, expansion pack, patch notes, speedrun or
 *   walkthrough item, or a trailer or teaser for a game, with the same
 *   exception.
 */

export type RelevanceDropReason = 'deals' | 'buying_guide' | 'entertainment' | 'gaming';

const SHOPPING_SEASON = /\b(black friday|cyber monday|prime day|prime big deal days?|boxing day)\b/i;
const SHOPPING_WORD = /\b(deals?|discount(s|ed)?|bargains?|save|savings|cheaper)\b/i;
const DEAL_PHRASES: RegExp[] = [
  /\bbest deals\b/i,
  /\bdeals? (you can (get|buy|grab|shop)|we('ve| have)? found|we love|of the (day|week))\b/i,
  /\b\d{1,3} ?(%|percent) off\b/i,
  /\$\d[\d,]*(\.\d+)? off\b/i,
  /\bhalf (off|price)\b/i,
  /\b(lowest|best) price (ever|yet|of the year)\b/i,
  /\ball-time low\b/i,
  /\b(is|are|now|still|goes|go) on sale (for|at|during|today|right now)\b/i,
  /\b(is|are|now|still) on sale$/i,
  /\bcheaper than ever\b/i,
  /\b(coupon|promo) codes?\b/i,
];
const BUYING_GUIDE: RegExp[] = [
  /\bgift (guides?|ideas|picks)\b/i,
  /\bgifts? (that cost|under) \$\d/i,
  /\bstocking stuffers?\b/i,
  /\bbest\b[^.!?]{0,50}\b(to buy|you can buy|to gift)\b/i,
];
const ENTERTAINMENT_CUE = /\b(trailers?|teasers?|box office|season \d+|episode \d+|series finale|season finale)\b/i;
const GAMING_CUE = /\b(game review|dlc|expansion pack|patch notes|speedrun|walkthrough)\b/i;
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
      'amazon', 'meta', 'openai', 'nvidia', 'valve', 'sony', 'samsung', 'headsets?', 'vr', 'consoles?',
      'deepfakes?', 'unions?', 'smartphones?', 'phones?', 'foldables?', 'tri-fold', 'laptops?', 'desktops?',
      'tablets?', 'iphone', 'ipad', 'pixel', 'galaxy', 'gadgets?', 'devices?', 'hardware', 'wearables?',
      'spacex', 'starship', 'rockets?', 'nasa', 'satellites?', 'telescopes?', 'waymo', 'tesla', 'robotaxis?',
      'evs?', 'electric', 'self-driving', 'autonomous',
    ].join('|') +
    ')\\b',
  'i'
);

/** Why the item is not technology or AI news, or null to keep it. */
export function relevanceDropReason(title: string | null | undefined): RelevanceDropReason | null {
  const t = (title ?? '').replace(/[‘’]/g, "'").trim();
  if (!t) return null;
  if ((SHOPPING_SEASON.test(t) && SHOPPING_WORD.test(t)) || DEAL_PHRASES.some((re) => re.test(t))) return 'deals';
  if (BUYING_GUIDE.some((re) => re.test(t))) return 'buying_guide';
  if (ENTERTAINMENT_CUE.test(t) && !TECH_OR_BUSINESS.test(t) && !GAMING_SUBJECT.test(t)) return 'entertainment';
  if ((GAMING_CUE.test(t) || (ENTERTAINMENT_CUE.test(t) && GAMING_SUBJECT.test(t))) && !TECH_OR_BUSINESS.test(t)) return 'gaming';
  return null;
}
