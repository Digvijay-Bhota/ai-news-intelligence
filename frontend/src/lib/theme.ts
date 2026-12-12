/**
 * Theme preference: "auto" follows the device setting (no data-theme attribute),
 * "light" and "dark" set data-theme on <html>. Storage is best effort: private
 * mode or blocked storage must never break the page.
 */
export type ThemePreference = 'auto' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'theme-preference';
export const THEME_OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export function parseThemePreference(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'auto';
}

export function storeTheme(preference: ThemePreference): void {
  try {
    if (preference === 'auto') window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage unavailable: the choice still applies until the page is closed.
  }
}

const listeners = new Set<() => void>();

/** For useSyncExternalStore: the <html> data-theme attribute is the source of truth. */
export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getThemeSnapshot(): ThemePreference {
  return parseThemePreference(document.documentElement.getAttribute('data-theme'));
}

export function applyTheme(preference: ThemePreference): void {
  const root = document.documentElement;
  if (preference === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', preference);
  listeners.forEach(listener => listener());
}

/**
 * Runs in <head> before first paint so a stored Light/Dark choice never flashes
 * the other theme. Auto needs no script: CSS follows prefers-color-scheme.
 * Keep the key and values in step with the helpers above.
 */
export const THEME_INIT_SCRIPT =
  `(function(){try{var t=localStorage.getItem('${THEME_STORAGE_KEY}');` +
  `if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t);}catch(e){}})();`;
