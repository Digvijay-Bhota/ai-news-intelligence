/**
 * Share metadata (Open Graph / Twitter), robots.txt and the sitemap.
 * In the UI suite because the sitemap and event page import cloudflare:workers,
 * which this suite aliases to a stub.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { socialMetadata, eventShareDescription, shortDescription, SITE_URL, MAX_SHARE_DESCRIPTION, SHARE_IMAGE } from '../src/lib/social-metadata';
import robots from '../src/app/robots';
import sitemap, { LIVE_PATHS, INFO_PATHS } from '../src/app/sitemap';
import { metadata as homeMetadata } from '../src/app/page';
import { metadata as intelligenceMetadata } from '../src/app/intelligence/page';
import { generateMetadata as eventMetadata } from '../src/app/events/[hash]/page';

vi.mock('next/font/google', () => ({ Inter: () => ({ variable: 'a' }), Lora: () => ({ variable: 'b' }) }));

const stubEnv = env as Record<string, unknown>;
function backendReturning(body: unknown, status = 200) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  stubEnv.HMAC_SECRET = 'test-secret';
  stubEnv.BACKEND_API = { fetch };
  return fetch;
}

beforeEach(() => {
  delete stubEnv.HMAC_SECRET;
  delete stubEnv.BACKEND_API;
});

describe('socialMetadata', () => {
  it('points the share tags at a picture that exists and has the stated size', () => {
    const png = readFileSync(join(process.cwd(), 'public', SHARE_IMAGE.url));
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([SHARE_IMAGE.width, SHARE_IMAGE.height]);
    const m = socialMetadata({ title: 'Event Intelligence', description: 'Ranked events.', path: '/intelligence' });
    expect(m.openGraph?.images).toEqual([SHARE_IMAGE]);
    expect(m.twitter?.images).toEqual([SHARE_IMAGE]);
  });

  it('sets title, description, canonical, Open Graph and a large-image Twitter card', () => {
    const m = socialMetadata({ title: 'Event Intelligence', description: 'Ranked events.', path: '/intelligence' });
    expect(m.title).toBe('Event Intelligence - AI News Intelligence');
    expect(m.alternates?.canonical).toBe('/intelligence');
    expect(m.openGraph).toMatchObject({ type: 'website', siteName: 'AI News Intelligence', url: '/intelligence', description: 'Ranked events.' });
    expect(m.twitter).toMatchObject({ card: 'summary_large_image', title: 'Event Intelligence - AI News Intelligence' });
  });

  it('keeps descriptions short, cutting at a word', () => {
    const long = 'word '.repeat(100);
    const d = shortDescription(long);
    expect(d.length).toBeLessThanOrEqual(MAX_SHARE_DESCRIPTION);
    expect(d.endsWith('word…')).toBe(true);
  });

  it('home and /intelligence have their own share tags', () => {
    expect(homeMetadata.openGraph).toMatchObject({ url: '/', title: 'AI News Intelligence' });
    expect(intelligenceMetadata.openGraph).toMatchObject({ url: '/intelligence' });
  });
});

describe('event page metadata', () => {
  const params = Promise.resolve({ hash: 'abc123' });

  it('uses the event title and coverage counts only, never article or brief text', async () => {
    backendReturning({
      success: true,
      data: {
        event: { hash: 'abc123', title: 'Chipmaker unveils accelerator', description: 'AI-written description' },
        coverage: { total_articles: 3, total_sources: 2, sources: [] },
        articles: [{ title: 'Publisher headline', summary: 'PUBLISHER SUMMARY TEXT' }],
        brief: { content: { summary: 'BRIEF TEXT' } },
      },
    });
    const m = await eventMetadata({ params });
    expect(m.title).toBe('Chipmaker unveils accelerator - AI News Intelligence');
    expect(m.description).toBe(eventShareDescription(3, 2));
    expect(m.openGraph).toMatchObject({ url: '/events/abc123' });
    const text = JSON.stringify(m);
    expect(text).not.toMatch(/PUBLISHER SUMMARY TEXT|BRIEF TEXT|Publisher headline|AI-written description/);
    expect(m.robots).toBeUndefined();
  });

  it('falls back to generic tags and noindex when the event cannot be loaded', async () => {
    backendReturning({ success: false }, 404);
    const m = await eventMetadata({ params });
    expect(m.title).toBe('Event - AI News Intelligence');
    expect(m.robots).toEqual({ index: false });
  });
});

describe('robots.txt', () => {
  it('allows public pages, keeps out personal pages, the API and article pages, and names the sitemap', () => {
    const r = robots();
    expect(r.rules).toEqual([{ userAgent: '*', allow: '/', disallow: ['/api/', '/article/', '/foryou', '/saved', '/settings'] }]);
    expect(r.sitemap).toBe(`${SITE_URL}/sitemap.xml`);
  });
});

describe('sitemap', () => {
  it('lists the public pages and the active events', async () => {
    const fetch = backendReturning({
      success: true,
      data: { items: [{ hash: 'abc123', last_published_at: 1797080000 }, { hash: 'bad/hash', last_published_at: null }] },
    });
    const entries = await sitemap();
    const urls = entries.map((e) => e.url);
    expect(urls).toEqual([
      ...LIVE_PATHS.map((p) => `${SITE_URL}${p}`),
      ...INFO_PATHS.map((p) => `${SITE_URL}${p}`),
      `${SITE_URL}/events/abc123`,
    ]);
    expect(entries.at(-1)?.lastModified).toEqual(new Date(1797080000 * 1000));
    expect(urls.some((u) => /foryou|saved|settings|article/.test(u))).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('still lists the public pages when the backend fails', async () => {
    backendReturning({}, 500);
    const urls = (await sitemap()).map((e) => e.url);
    expect(urls).toHaveLength(LIVE_PATHS.length + INFO_PATHS.length);
  });
});
