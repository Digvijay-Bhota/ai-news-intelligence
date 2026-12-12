'use client';

import React, { useSyncExternalStore } from 'react';
import {
  THEME_OPTIONS,
  applyTheme,
  getThemeSnapshot,
  storeTheme,
  subscribeTheme,
  type ThemePreference,
} from '../lib/theme';

/** Auto / Light / Dark segmented control. The choice is remembered on this device. */
export function ThemeToggle() {
  // The pre-paint script already applied a stored choice to <html>; the control reads it from there.
  const preference = useSyncExternalStore(subscribeTheme, getThemeSnapshot, () => 'auto' as ThemePreference);

  const choose = (next: ThemePreference) => {
    storeTheme(next);
    applyTheme(next);
  };

  return (
    <div
      role="group"
      aria-label="Colour theme"
      className="inline-flex shrink-0 items-center rounded-full border border-divider bg-surface-subtle p-0.5 font-sans text-xs"
    >
      {THEME_OPTIONS.map(option => {
        const active = preference === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => choose(option.value)}
            className={`rounded-full px-2.5 py-1.5 font-medium transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
              active ? 'bg-surface text-ink shadow-sm' : 'text-slate hover:text-ink'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
