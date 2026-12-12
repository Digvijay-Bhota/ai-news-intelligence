/**
 * Story categories as the API serves them on articles (`category`). The names
 * mirror workers/src/utils/categories.ts; an unknown or missing value falls back
 * to "tech", as the Worker does. Each category has a hue for its placeholder tile.
 */
export const CATEGORY_STYLES: Record<string, { label: string; hue: number }> = {
  ai: { label: 'AI', hue: 215 },
  security: { label: 'Security', hue: 265 },
  policy: { label: 'Policy', hue: 38 },
  business: { label: 'Business', hue: 145 },
  science: { label: 'Science', hue: 172 },
  transportation: { label: 'Transport', hue: 18 },
  devices: { label: 'Devices', hue: 235 },
  software: { label: 'Software', hue: 192 },
  gaming: { label: 'Gaming', hue: 295 },
  entertainment: { label: 'Entertainment', hue: 335 },
  tech: { label: 'Tech', hue: 85 },
};

export const MAIN_CATEGORIES = [
  'ai',
  'security',
  'policy',
  'business',
  'science',
  'transportation',
  'devices',
  'software',
] as const;

export const DEFAULT_CATEGORY = 'tech';

export function categoryKey(category: string | null | undefined): string {
  return category && Object.prototype.hasOwnProperty.call(CATEGORY_STYLES, category) ? category : DEFAULT_CATEGORY;
}

export function categoryStyle(category: string | null | undefined) {
  return CATEGORY_STYLES[categoryKey(category)];
}
