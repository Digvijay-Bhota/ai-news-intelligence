/**
 * Security headers on every HTTP response of this Worker. It serves JSON only,
 * so the policy allows nothing to load. The Content-Security-Policy is sent in
 * Report-Only mode first, as on the frontend; framing is denied with
 * X-Frame-Options, because `frame-ancestors` is ignored in a report-only policy.
 */
export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy-Report-Only': "default-src 'none'",
};

/** The response with the security headers set (a copy, so immutable headers are fine). */
export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(API_SECURITY_HEADERS)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
