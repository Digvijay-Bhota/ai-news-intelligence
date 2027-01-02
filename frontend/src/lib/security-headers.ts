/**
 * Security headers for every response of the frontend Worker.
 *
 * Pages rendered by the Worker get them through `headers()` in next.config.ts.
 * Static files (`/assets/*`, `public/`) are served by Workers Static Assets
 * without running the Worker, so `public/_headers` repeats the same list;
 * tests/security-headers.test.ts keeps the two in step.
 *
 * Content-Security-Policy is sent in Report-Only mode first: browsers log
 * violations to the console but block nothing. It allows inline scripts and
 * styles because the App Router inlines its RSC payload and React sets style
 * attributes. Images may come only from this site, data: URIs, the exact publisher
 * hosts approved in workers/src/utils/image-hosts.ts (story-card images), and the
 * Google favicon service that SourceChip uses (it redirects to t0-t3.gstatic.com).
 * The two cloudflareinsights.com hosts are for the visitor counter (lib/analytics.ts).
 * Keep IMAGE_HOSTS in step with image-hosts.ts. `frame-ancestors` is ignored in a
 * report-only policy, so framing is denied with X-Frame-Options instead.
 */
const IMAGE_HOSTS = [
  'platform.theverge.com',
  'media.thenextweb.com',
  'images.siliconangle.com',
  'the-decoder.com',
  'www.google.com',
  't0.gstatic.com',
  't1.gstatic.com',
  't2.gstatic.com',
  't3.gstatic.com',
];

export const CONTENT_SECURITY_POLICY_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: ${IMAGE_HOSTS.map((host) => `https://${host}`).join(' ')}`,
  "font-src 'self'",
  "connect-src 'self' https://cloudflareinsights.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

export const SECURITY_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Content-Security-Policy-Report-Only', value: CONTENT_SECURITY_POLICY_REPORT_ONLY },
];
