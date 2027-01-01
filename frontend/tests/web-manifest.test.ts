import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url));
// A PNG stores its width and height in bytes 16-23.
const pngSize = (path: string) => {
  const png = read(path);
  return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
};

const manifest = JSON.parse(read('public/manifest.webmanifest').toString()) as {
  name: string;
  start_url: string;
  display: string;
  icons: { src: string; sizes: string; purpose: string }[];
};

describe('add to home screen', () => {
  it('has what a browser needs to install the site', () => {
    expect(manifest).toMatchObject({ name: 'AI News Intelligence', start_url: '/', display: 'standalone' });
    expect(manifest.icons.map((icon) => icon.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
  });

  it('points at icons that exist at the stated size', () => {
    for (const icon of manifest.icons) expect(pngSize(`public${icon.src}`)).toBe(icon.sizes);
    expect(pngSize('public/apple-touch-icon.png')).toBe('180x180');
  });

  it('is linked from every page', () => {
    const layout = read('src/app/layout.tsx').toString();
    expect(layout).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(layout).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />');
  });
});
