/**
 * CORS Configuration Utilities
 */

import type { Env } from '../types';

export interface CorsConfig {
  origin: string | string[];
  methods: string[];
  allowedHeaders: string[];
  exposedHeaders: string[];
  credentials: boolean;
  maxAge: number;
}

/**
 * CORS covers only the public, unsigned, read-only endpoints. The frontend
 * reaches this Worker through a service binding (server to server, no CORS),
 * and every other route needs an HMAC signature that a browser cannot make,
 * so CORS headers there would only widen what other sites may try. Requests
 * that a browser sends without a preflight need no allowed request headers.
 */
const DEFAULT_CONFIG: CorsConfig = {
  origin: '*',
  methods: ['GET', 'OPTIONS'],
  allowedHeaders: [],
  exposedHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
  credentials: false,
  maxAge: 86400,
};

/** Public GET routes that answer unsigned requests (see router.ts). */
const PUBLIC_READ_PATHS: RegExp[] = [
  /^\/api\/v1\/health$/,
  /^\/api\/v1\/articles\/\d+$/,
  /^\/api\/v1\/events$/,
  /^\/api\/v1\/events\/[a-zA-Z0-9_-]+$/,
  /^\/api\/v1\/events\/[a-zA-Z0-9_-]+\/community$/,
  /^\/api\/v1\/events\/[a-zA-Z0-9_-]+\/community\/intelligence$/,
  /^\/api\/v1\/community\/posts\/[a-zA-Z0-9_-]+\/replies$/,
  /^\/api\/v1\/topics$/,
  /^\/api\/v1\/sources$/,
];

/**
 * Whether a request may get CORS headers: a GET (or its preflight) to a public
 * read-only route.
 */
export function isCorsEligible(request: Request): boolean {
  const method = (request.method === 'OPTIONS' ? request.headers.get('Access-Control-Request-Method') ?? 'GET' : request.method).toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  const { pathname } = new URL(request.url);
  return PUBLIC_READ_PATHS.some((re) => re.test(pathname));
}

/**
 * Build CORS config from environment.
 */
export function buildCorsConfig(env: Env): CorsConfig {
  const origin = env.CORS_ORIGIN || '*';
  return {
    ...DEFAULT_CONFIG,
    origin: origin === '*' ? '*' : origin.split(',').map((o) => o.trim()),
  };
}

/**
 * Check if an origin is allowed.
 */
export function isOriginAllowed(
  requestOrigin: string | null,
  config: CorsConfig
): boolean {
  if (!requestOrigin) return true;
  if (config.origin === '*') return true;
  if (Array.isArray(config.origin)) {
    return config.origin.includes(requestOrigin);
  }
  return config.origin === requestOrigin;
}

/**
 * Build CORS headers for a response.
 */
export function buildCorsHeaders(
  request: Request,
  config: CorsConfig
): Record<string, string> {
  if (!isCorsEligible(request)) return {};
  const requestOrigin = request.headers.get('Origin');
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': config.methods.join(', '),
    'Access-Control-Expose-Headers': config.exposedHeaders.join(', '),
    'Access-Control-Max-Age': String(config.maxAge),
  };
  if (config.allowedHeaders.length > 0) headers['Access-Control-Allow-Headers'] = config.allowedHeaders.join(', ');

  if (config.origin === '*') {
    headers['Access-Control-Allow-Origin'] = '*';
  } else if (requestOrigin && isOriginAllowed(requestOrigin, config)) {
    headers['Access-Control-Allow-Origin'] = requestOrigin;
    if (config.credentials) {
      headers['Access-Control-Allow-Credentials'] = 'true';
    }
  }

  return headers;
}

/**
 * Handle preflight OPTIONS request.
 */
export function handlePreflight(request: Request, config: CorsConfig): Response {
  const headers = buildCorsHeaders(request, config);
  return new Response(null, {
    status: 204,
    headers,
  });
}
