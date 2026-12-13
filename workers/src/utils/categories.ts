/**
 * One category per article, derived from its stored topics.
 *
 * Topics are free text chosen by Gemini (about 2,800 distinct topics in
 * production on 2026-12-12, 1,900 of them used once), with several names for
 * the same subject ("AI", "Artificial Intelligence", "AI Agents"). Stored
 * topics are not rewritten: the category is computed from them each time an
 * article is served, so older articles get a category too and every topic
 * stays readable as stored.
 *
 * A topic is matched by its key: lower-cased, with every run of characters
 * other than letters and digits turned into one space, so a topic name
 * ("Government & Policy") and its slug ("government---policy") give the same
 * key ("government policy"). The article's category is the first category in
 * CATEGORY_ORDER that any of its topics maps to, or 'tech' when none does
 * (every source is a technology outlet).
 */

export const CATEGORIES = [
  'ai',
  'security',
  'policy',
  'business',
  'science',
  'transportation',
  'devices',
  'software',
  'gaming',
  'entertainment',
  'tech',
] as const;
export type Category = (typeof CATEGORIES)[number];

/** When an article's topics map to several categories, the earliest here wins. */
export const CATEGORY_ORDER: readonly Category[] = CATEGORIES;
export const DEFAULT_CATEGORY: Category = 'tech';

/** Topic keys (see topicKey) for each category. */
export const CATEGORY_TOPICS: Record<Exclude<Category, 'tech'>, readonly string[]> = {
  ai: [
    'ai', 'artificial intelligence', 'generative ai', 'ai agents', 'ai agent', 'machine learning', 'llm', 'llms',
    'large language models', 'chatbots', 'chatbot', 'ai models', 'ai safety', 'ai regulation', 'ai policy',
    'openai', 'anthropic', 'chatgpt', 'gemini', 'claude', 'deepmind', 'xai', 'grok', 'copilot', 'deep learning',
    'ai drones',
  ],
  security: [
    'security', 'cybersecurity', 'privacy', 'data privacy', 'data breach', 'data breaches', 'hacking', 'malware',
    'ransomware', 'vulnerability', 'vulnerabilities', 'encryption', 'surveillance', 'cybercrime', 'infosec',
  ],
  policy: [
    'policy', 'politics', 'policy and politics', 'government', 'government policy', 'regulation', 'law', 'legal', 'antitrust', 'lawsuit',
    'lawsuits', 'courts', 'fcc', 'ftc', 'congress', 'eu', 'trade', 'tariffs', 'elections', 'censorship',
  ],
  business: [
    'business', 'startups', 'startup', 'fundraising', 'venture capital', 'funding', 'earnings', 'layoffs',
    'acquisitions', 'mergers and acquisitions', 'm a', 'ipo', 'enterprise', 'finance', 'economy', 'markets',
    'stocks', 'investment', 'retail', 'e commerce', 'ecommerce', 'jobs', 'labor',
  ],
  science: [
    'science', 'space', 'nasa', 'spacex', 'astronomy', 'physics', 'biology', 'health', 'medicine', 'climate',
    'climate change', 'energy', 'environment', 'research', 'quantum computing', 'biotech', 'satellites',
  ],
  transportation: [
    'transportation', 'cars', 'electric vehicles', 'evs', 'ev', 'autonomous vehicles', 'self driving cars',
    'robotaxis', 'robotaxi', 'tesla', 'waymo', 'aviation', 'drones', 'delivery drones',
  ],
  devices: [
    'gadgets', 'hardware', 'smartphones', 'smartphone', 'iphone', 'android', 'mobile', 'wearables', 'smart home',
    'laptops', 'tablets', 'ipad', 'headphones', 'cameras', 'tvs', 'pcs', 'chips', 'semiconductors', 'robotics',
    'robots', 'consumer electronics', 'smartwatches', 'apple watch', 'vr', 'ar', 'virtual reality', 'monitors',
  ],
  software: [
    'apps', 'software', 'social media', 'operating systems', 'windows', 'macos', 'ios', 'browsers', 'web',
    'internet', 'cloud', 'cloud computing', 'open source', 'developers', 'programming', 'data centers',
    'software development', 'web browsers', 'messaging apps',
  ],
  gaming: [
    'gaming', 'video games', 'games', 'pc gaming', 'xbox', 'playstation', 'nintendo', 'nintendo switch',
    'switch 2', 'steam', 'esports', 'consoles',
  ],
  entertainment: [
    'entertainment', 'media entertainment', 'media', 'streaming', 'streaming services', 'film', 'movies', 'tv', 'television', 'music',
    'culture', 'books', 'comics', 'star wars', 'marvel', 'netflix', 'disney', 'youtube',
  ],
};

const TOPIC_TO_CATEGORY: Map<string, Category> = (() => {
  const map = new Map<string, Category>();
  for (const category of CATEGORY_ORDER) {
    if (category === 'tech') continue;
    for (const key of CATEGORY_TOPICS[category]) {
      if (!map.has(key)) map.set(key, category);
    }
  }
  return map;
})();

/** The matching key of a topic name or slug. */
export function topicKey(topic: string): string {
  return topic.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** The category one topic maps to, or null. */
export function topicCategory(topic: string): Category | null {
  return TOPIC_TO_CATEGORY.get(topicKey(topic)) ?? null;
}

/** The category of an article with these topics (names or slugs). */
export function categoryForTopics(topics: readonly string[]): Category {
  let best: number | null = null;
  for (const topic of topics) {
    const category = topicCategory(topic);
    if (category === null) continue;
    const rank = CATEGORY_ORDER.indexOf(category);
    if (best === null || rank < best) best = rank;
  }
  return best === null ? DEFAULT_CATEGORY : CATEGORY_ORDER[best];
}

/**
 * The category of an event, or null when nothing maps. An event has no stored
 * topics of its own, so this uses what the caller already holds, with no query:
 * the topics of its articles when given (event detail), else the words and
 * adjacent word pairs of its title (event list).
 */
export function eventCategory(title: string, topics: readonly string[] = []): Category | null {
  if (topics.some((topic) => topicCategory(topic) !== null)) return categoryForTopics(topics);
  const words = topicKey(title).split(' ').filter(Boolean);
  const candidates = [...words];
  for (let i = 0; i + 1 < words.length; i++) candidates.push(`${words[i]} ${words[i + 1]}`);
  return candidates.some((candidate) => topicCategory(candidate) !== null) ? categoryForTopics(candidates) : null;
}
