import type { MetadataRoute } from 'next';
import { env } from 'cloudflare:workers';
import { generateHmac } from '../utils/hmac';
import { SITE_URL } from '../lib/social-metadata';

/** Public pages that list current events. */
export const LIVE_PATHS = ['/', '/intelligence', '/events', '/topics'];
/** Public information pages. */
export const INFO_PATHS = ['/about', '/sources', '/privacy', '/terms'];

interface EventsListResponse {
  success: boolean;
  data?: { items?: { hash: string; last_published_at: number | null }[] };
}

/** Active events from the backend (the same cached list the events page uses); [] on any failure. */
async function activeEvents(): Promise<{ hash: string; last_published_at: number | null }[]> {
  try {
    const secret = env.HMAC_SECRET;
    const backend = env.BACKEND_API;
    if (!secret || !backend || typeof backend.fetch !== 'function') return [];
    const ts = Math.floor(Date.now() / 1000);
    const nonce = `nonce-${ts}-${Math.random().toString(36).substring(2, 9)}`;
    const path = '/api/v1/events';
    const signature = await generateHmac({ method: 'GET', path, timestamp: ts, nonce, body: '' }, secret);
    const res = await backend.fetch(
      new Request(`http://backend${path}`, {
        method: 'GET',
        headers: { 'X-HMAC-Signature': signature, 'X-Nonce': nonce, 'X-Timestamp': String(ts) },
      })
    );
    if (!res.ok) return [];
    const body = (await res.json()) as EventsListResponse;
    return (body.data?.items ?? []).filter((e) => typeof e.hash === 'string' && /^[a-zA-Z0-9_-]+$/.test(e.hash));
  } catch {
    return [];
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const events = await activeEvents();
  return [
    ...LIVE_PATHS.map((path) => ({ url: `${SITE_URL}${path}`, changeFrequency: 'hourly' as const })),
    ...INFO_PATHS.map((path) => ({ url: `${SITE_URL}${path}`, changeFrequency: 'monthly' as const })),
    ...events.map((e) => ({
      url: `${SITE_URL}/events/${e.hash}`,
      ...(e.last_published_at ? { lastModified: new Date(e.last_published_at * 1000) } : {}),
      changeFrequency: 'hourly' as const,
    })),
  ];
}
