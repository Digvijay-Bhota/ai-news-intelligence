/**
 * One category per article or event, derived from its stored topics (or title
 * keywords when no topic matches).
 *
 * Topics are free text chosen by Gemini (about 2,800 distinct topics in
 * production on 2026-12-12, 1,900 of them used once), with several names for
 * the same subject ("AI", "Artificial Intelligence", "AI Agents"). Stored
 * topics are not rewritten: the category is computed from them each time an
 * article or event is served, so older items get a category too and every
 * topic stays readable as stored.
 *
 * A topic is matched by its key: lower-cased, with every run of characters
 * other than letters and digits turned into one space, so a topic name
 * ("Government & Policy") and its slug ("government---policy") give the same
 * key ("government policy"). An article's category is the first category in
 * CATEGORY_ORDER that any of its topics maps to, or 'tech' when none does
 * (every source is a technology outlet). Event titles without matching topics
 * use a narrower TITLE_KEYWORDS fallback and return null when uncertain.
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
    'ai drones', 'ai research', 'ai capabilities',
  ],
  security: [
    'security', 'cybersecurity', 'privacy', 'data privacy', 'data breach', 'data breaches', 'hacking', 'malware',
    'ransomware', 'vulnerability', 'vulnerabilities', 'encryption', 'surveillance', 'cybercrime', 'infosec',
  ],
  policy: [
    'policy', 'politics', 'policy and politics', 'government', 'government policy', 'government and policy', 'regulation', 'law', 'legal', 'antitrust', 'lawsuit',
    'lawsuits', 'courts', 'fcc', 'ftc', 'congress', 'eu', 'trade', 'tariffs', 'elections', 'censorship',
  ],
  business: [
    'business', 'startups', 'startup', 'fundraising', 'venture capital', 'funding', 'earnings', 'layoffs',
    'acquisitions', 'acquisition', 'mergers and acquisitions', 'merger', 'mergers', 'm a', 'ipo', 'bankruptcy',
    'ceo compensation', 'financial forecast', 'enterprise', 'finance', 'economy', 'markets', 'stock market',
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

/**
 * Narrower normalized keywords/phrases used only when falling back to an event
 * title (without matching topics). Excludes broad topic words such as "health",
 * "spacex", "satellites", bare "space", "energy", or "research" that caused
 * business/geopolitics headlines to misclassify as "science".
 */
export const TITLE_KEYWORDS: Record<Exclude<Category, 'tech'>, readonly string[]> = {
  ai: [
    'ai', 'artificial intelligence', 'generative ai', 'machine learning', 'deep learning',
    'llm', 'llms', 'large language model', 'large language models', 'chatbot', 'chatbots',
    'openai', 'anthropic', 'chatgpt', 'gpt', 'gemini', 'claude', 'deepmind', 'xai', 'grok',
    'copilot', 'neural network', 'neural networks',
  ],
  security: [
    'security', 'cybersecurity', 'data privacy', 'data breach', 'data breaches',
    'security breach', 'hacking', 'hacked', 'hacker', 'hackers', 'malware', 'ransomware',
    'vulnerability', 'vulnerabilities', 'exploit', 'exploits', 'zero day', 'phishing',
    'encryption', 'cyberattack', 'cybercrime', 'infosec', 'spyware', 'backdoor',
  ],
  policy: [
    'policy', 'politics', 'government', 'regulation', 'regulations', 'regulatory',
    'antitrust', 'lawsuit', 'lawsuits', 'court', 'courts', 'fcc', 'ftc', 'doj',
    'congress', 'senate', 'senator', 'senators', 'lobbies', 'lobbying', 'legislation',
    'lawmakers', 'tariff', 'tariffs', 'trade war', 'trade ban', 'election', 'elections',
    'censorship', 'fisa', 'ndaa',
  ],
  business: [
    'business', 'startup', 'startups', 'fundraising', 'venture capital', 'funding',
    'earnings', 'revenue', 'layoffs', 'laid off', 'acquisition', 'acquisitions', 'acquire',
    'acquires', 'acquired', 'merger', 'mergers', 'ipo', 'bankruptcy', 'chapter 11',
    'financial forecast', 'ceo compensation', 'nasdaq', 'nyse', 'stock market', 'stocks',
    'valuation', 'finance', 'economy', 'investment', 'retail', 'ecommerce', 'e commerce',
  ],
  science: [
    'science', 'scientific', 'nasa', 'astronomy', 'astrophysics', 'physics', 'biology',
    'biotech', 'vaccine', 'vaccines', 'clinical trial', 'clinical trials', 'measles', 'cdc',
    'climate change', 'global warming', 'quantum computing', 'quantum computer',
    'quantum computers', 'quantum processor', 'quantum processors', 'quantum physics',
    'quantum mechanics', 'quantum research', 'quantum breakthrough', 'quantum encryption',
    'quantum network', 'quantum chip', 'quantum chips', 'qubit', 'qubits', 'spaceflight',
    'spacecraft', 'space station', 'space telescope', 'deep space', 'outer space',
    'space exploration', 'space mission', 'space launch', 'rocket launch', 'orbital launch',
    'exoplanet', 'exoplanets', 'james webb', 'astronaut', 'astronauts', 'fusion energy',
  ],
  transportation: [
    'transportation', 'cars', 'electric vehicle', 'electric vehicles', 'evs', 'ev',
    'autonomous vehicle', 'autonomous vehicles', 'self driving', 'robotaxi', 'robotaxis',
    'tesla', 'waymo', 'aviation', 'delivery drone', 'delivery drones',
    'electric motorcycle', 'electric motorcycles',
  ],
  devices: [
    'gadgets', 'gadget', 'hardware', 'smartphone', 'smartphones', 'iphone', 'ipad',
    'android', 'wearable', 'wearables', 'smart home', 'smartwatch', 'smartwatches',
    'apple watch', 'laptop', 'laptops', 'tablet', 'tablets', 'headphone', 'headphones',
    'earbuds', 'camera', 'cameras', 'computer monitor', 'oled monitor', 'robotics', 'robot', 'robots',
    'vr', 'virtual reality', 'semiconductor', 'semiconductors', 'gpu', 'gpus',
    'chipmaker', 'chipmakers', 'microchip', 'microchips', 'chip', 'chips',
  ],
  software: [
    'apps', 'software', 'social media', 'operating system', 'operating systems',
    'windows', 'macos', 'ios', 'linux', 'browser', 'browsers', 'web browser', 'web browsers',
    'cloud computing', 'open source', 'programming', 'developer', 'developers',
    'data center', 'data centers', 'messaging app', 'messaging apps',
  ],
  gaming: [
    'gaming', 'video game', 'video games', 'pc gaming', 'xbox', 'playstation', 'nintendo',
    'nintendo switch', 'switch 2', 'steam deck', 'steam sale', 'valve steam', 'esports',
    'game console', 'game consoles',
  ],
  entertainment: [
    'entertainment', 'streaming service', 'streaming services', 'video streaming', 'music streaming',
    'box office', 'film festival', 'feature film', 'movie', 'movies', 'television', 'music',
    'comics', 'comic book', 'comic books', 'star wars', 'marvel', 'netflix', 'disney', 'youtube', 'hollywood',
  ],
};

/** Idioms containing "chip"/"quantum" that must not trigger devices or science in titles. */
const NON_TECH_TITLE_PHRASES = [
  'blue chip', 'blue chips', 'chip in', 'potato chip', 'potato chips',
  'chocolate chip', 'chocolate chips', 'poker chip', 'poker chips',
  'fish and chips', 'wood chip', 'wood chips', 'quantum leap', 'quantum of',
] as const;

function buildCategoryMap(table: Record<Exclude<Category, 'tech'>, readonly string[]>): Map<string, Category> {
  const map = new Map<string, Category>();
  for (const category of CATEGORY_ORDER) {
    if (category === 'tech') continue;
    for (const key of table[category]) {
      if (!map.has(key)) map.set(key, category);
    }
  }
  return map;
}

const TOPIC_TO_CATEGORY = buildCategoryMap(CATEGORY_TOPICS);
const TITLE_TO_CATEGORY = buildCategoryMap(TITLE_KEYWORDS);

function pickEarliestCategory(keys: readonly string[], map: Map<string, Category>): Category | null {
  let best: number | null = null;
  for (const key of keys) {
    const category = map.get(key);
    if (!category) continue;
    const rank = CATEGORY_ORDER.indexOf(category);
    if (best === null || rank < best) best = rank;
  }
  return best === null ? null : CATEGORY_ORDER[best];
}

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
  return pickEarliestCategory(topics.map(topicKey), TOPIC_TO_CATEGORY) ?? DEFAULT_CATEGORY;
}

function titleCategory(title: string): Category | null {
  let normalized = topicKey(title);
  if (!normalized) return null;
  for (const phrase of NON_TECH_TITLE_PHRASES) {
    normalized = normalized.replace(new RegExp(`\\b${phrase}\\b`, 'g'), ' ');
  }
  const words = normalized.split(' ').filter(Boolean);
  const candidates = [...words];
  for (let i = 0; i + 1 < words.length; i++) candidates.push(`${words[i]} ${words[i + 1]}`);
  for (let i = 0; i + 2 < words.length; i++) candidates.push(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return pickEarliestCategory(candidates, TITLE_TO_CATEGORY);
}

/**
 * The category of an event, or null when nothing maps. An event has no stored
 * topics of its own, so this uses what the caller already holds, with no query:
 * the topics of its articles when given (event detail), else a conservative
 * title-keyword fallback (event list).
 */
export function eventCategory(title: string, topics: readonly string[] = []): Category | null {
  const fromTopics = pickEarliestCategory(topics.map(topicKey), TOPIC_TO_CATEGORY);
  if (fromTopics !== null) return fromTopics;
  return titleCategory(title);
}
