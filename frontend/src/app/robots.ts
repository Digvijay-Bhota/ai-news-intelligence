import type { MetadataRoute } from 'next';
import { SITE_URL } from '../lib/social-metadata';

/**
 * Crawlers may read the public pages. Personal pages (For You, Saved,
 * Settings), the API proxy and the article pages, which show publishers'
 * feed text, are left out.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: ['/api/', '/article/', '/foryou', '/saved', '/settings'] }],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
