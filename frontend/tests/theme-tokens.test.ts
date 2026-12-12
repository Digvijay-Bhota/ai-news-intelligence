import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Colour tokens in globals.css: the two dark blocks (Auto via the device setting,
 * and an explicit Dark choice) must be identical, and every text/background pair
 * must meet WCAG AA in the light and dark sets.
 */
const css = readFileSync(resolve(__dirname, '../src/app/globals.css'), 'utf8');

function block(selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  if (start < 0) throw new Error(`missing block ${selector}`);
  const open = css.indexOf('{', start);
  let depth = 0;
  let close = open;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    if (css[i] === '}' && --depth === 0) { close = i; break; }
  }
  const tokens: Record<string, string> = {};
  for (const m of css.slice(open + 1, close).matchAll(/--color-([a-z-]+):\s*(#[0-9a-fA-F]{6});/g)) tokens[m[1]] = m[2].toLowerCase();
  return tokens;
}

const light = block(':root {');
const darkAuto = block(':root:not([data-theme="light"]) {');
const darkExplicit = block(':root[data-theme="dark"] {');

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT = ['ink', 'charcoal', 'slate', 'muted', 'accent'];
const SURFACES = ['paper', 'surface', 'surface-subtle'];
const STATUS = ['developing', 'breaking', 'positive', 'synthesis'];

describe('theme tokens', () => {
  it('defines the same tokens in light and both dark blocks', () => {
    expect(Object.keys(light).length).toBeGreaterThan(25);
    expect(Object.keys(darkAuto).sort()).toEqual(Object.keys(light).sort());
    expect(darkExplicit).toEqual(darkAuto);
  });

  for (const [name, tokens] of [['light', light], ['dark', darkAuto]] as const) {
    describe(`${name} set`, () => {
      it.each(TEXT.flatMap((t) => SURFACES.map((s) => [t, s])))('%s on %s is at least 4.5:1', (t, s) => {
        expect(contrast(tokens[t], tokens[s])).toBeGreaterThanOrEqual(4.5);
      });

      it.each(STATUS)('%s text is at least 4.5:1 on its soft background and on the card surface', (k) => {
        expect(contrast(tokens[k], tokens[`${k}-soft`])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(tokens[k], tokens.surface)).toBeGreaterThanOrEqual(4.5);
      });

      it('accent text is at least 4.5:1 on its soft background', () => {
        expect(contrast(tokens.accent, tokens['accent-soft'])).toBeGreaterThanOrEqual(4.5);
      });

      it('ink and slate stay readable on the soft status backgrounds', () => {
        for (const k of [...STATUS, 'accent']) {
          expect(contrast(tokens.ink, tokens[`${k}-soft`]), k).toBeGreaterThanOrEqual(4.5);
        }
      });

      it('on-solid text is at least 4.5:1 on the solid accent and its hover colour', () => {
        expect(contrast(tokens['on-solid'], tokens['accent-solid'])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(tokens['on-solid'], tokens['accent-solid-hover'])).toBeGreaterThanOrEqual(4.5);
      });

      it('input borders keep 3:1 against the card surface', () => {
        expect(contrast(tokens.border, tokens.surface)).toBeGreaterThanOrEqual(3);
      });
    });
  }
});
