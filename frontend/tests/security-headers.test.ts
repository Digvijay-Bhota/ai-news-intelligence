import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import nextConfig from '../next.config';
import { SECURITY_HEADERS, CONTENT_SECURITY_POLICY_REPORT_ONLY } from '../src/lib/security-headers';

function parseHeadersFile(text: string): Map<string, Map<string, string>> {
  const rules = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      current = new Map();
      rules.set(line.trim(), current);
      continue;
    }
    const i = line.indexOf(':');
    current?.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  return rules;
}

describe('security headers', () => {
  it('applies every header to every page through next.config headers()', async () => {
    const rules = await nextConfig.headers!();
    expect(rules).toEqual([
      { source: '/', headers: [...SECURITY_HEADERS] },
      { source: '/:path*', headers: [...SECURITY_HEADERS] },
    ]);
  });

  it('matches the home page and nested routes with vinext\'s matcher', async () => {
    // vinext does not export its matcher; load the locked version's file directly.
    const matcherFile = pathToFileURL(resolve(__dirname, '../node_modules/vinext/dist/config/config-matchers.js')).href;
    const { matchHeaders } = await import(/* @vite-ignore */ matcherFile);
    const rules = await nextConfig.headers!();
    const ctx = { headers: new Headers(), cookies: {}, query: new URLSearchParams(), host: 'localhost' };
    for (const path of ['/', '/events', '/events/abc', '/api/feed']) {
      const keys = new Set((matchHeaders(path, rules, ctx) as { key: string }[]).map((h) => h.key));
      expect([...keys].sort(), path).toEqual(SECURITY_HEADERS.map((h) => h.key).sort());
    }
  });

  it('repeats the same headers for static files in public/_headers', () => {
    const rules = parseHeadersFile(readFileSync(resolve(__dirname, '../public/_headers'), 'utf8'));
    expect([...rules.keys()]).toEqual(['/*', '/_next/static/*']);
    expect(Object.fromEntries(rules.get('/*')!)).toEqual(Object.fromEntries(SECURITY_HEADERS.map((h) => [h.key, h.value])));
  });

  it('keeps the immutable cache rule that vinext writes only when public/_headers is absent', () => {
    const rules = parseHeadersFile(readFileSync(resolve(__dirname, '../public/_headers'), 'utf8'));
    expect(Object.fromEntries(rules.get('/_next/static/*')!)).toEqual({ 'Cache-Control': 'public, max-age=31536000, immutable' });
  });

  it('only reports CSP violations, and denies framing with X-Frame-Options', () => {
    const keys = SECURITY_HEADERS.map((h) => h.key);
    expect(keys).toContain('Content-Security-Policy-Report-Only');
    expect(keys).not.toContain('Content-Security-Policy');
    expect(SECURITY_HEADERS.find((h) => h.key === 'X-Frame-Options')?.value).toBe('DENY');
    // Browsers ignore (and warn about) these directives in a report-only policy.
    expect(CONTENT_SECURITY_POLICY_REPORT_ONLY).not.toMatch(/frame-ancestors|upgrade-insecure-requests|sandbox/);
  });

  it('uses only Permissions-Policy features that browsers recognise, so none logs a console error', () => {
    const value = SECURITY_HEADERS.find((h) => h.key === 'Permissions-Policy')!.value;
    const features = value.split(',').map((p) => p.trim().split('=')[0]);
    expect(features).toEqual(['camera', 'microphone', 'geolocation', 'payment', 'usb']);
    expect(value).not.toContain('interest-cohort');
  });
});
