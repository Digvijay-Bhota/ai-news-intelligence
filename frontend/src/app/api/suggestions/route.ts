import { NextRequest, NextResponse } from 'next/server';
import { env } from 'cloudflare:workers';
import { generateHmac } from '../../../utils/hmac';
import { getClientIpHeaders, withRateLimitHeaders } from '../../../utils/bff';

export const runtime = 'edge';

const BACKEND_PATH = '/api/v1/suggestions';
const MAX_ERROR_LENGTH = 200;

function shortBackendError(status: number, errorText: string): string {
  try {
    const parsed = JSON.parse(errorText) as { error?: unknown };
    if (typeof parsed?.error === 'string') {
      const trimmed = parsed.error.trim();
      if (trimmed) return trimmed.slice(0, MAX_ERROR_LENGTH);
    }
  } catch {
    // Non-JSON error body falls back to fixed status-specific message below.
  }

  if (status === 429) return 'Too many suggestions right now. Please try again later.';
  if (status === 400) return 'Please check your suggestion and try again.';
  return 'Unable to submit suggestion right now.';
}

export async function POST(request: NextRequest) {
  try {
    const secret = env.HMAC_SECRET;
    if (!secret) {
      return NextResponse.json({ error: 'Missing HMAC_SECRET' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
    }

    const backend = env.BACKEND_API;
    if (!backend || typeof backend.fetch !== 'function') {
      return NextResponse.json({ error: 'Missing BACKEND_API binding' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
    }

    let parsed: Record<string, unknown>;
    try {
      const rawText = await request.text();
      const value = JSON.parse(rawText) as unknown;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
      }
      parsed = value as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    }

    const forward: Record<string, unknown> = {};
    if ('message' in parsed) forward.message = parsed.message;
    if ('kind' in parsed) forward.kind = parsed.kind;
    const payloadBody = JSON.stringify(forward);

    const ts = Math.floor(Date.now() / 1000);
    const nonce = `nonce-${ts}-${Math.random().toString(36).substring(2, 9)}`;
    const signature = await generateHmac(
      { method: 'POST', path: BACKEND_PATH, timestamp: ts, nonce, body: payloadBody },
      secret,
    );

    const backendReq = new Request(`http://backend${BACKEND_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-HMAC-Signature': signature,
        'X-Nonce': nonce,
        'X-Timestamp': String(ts),
        ...getClientIpHeaders(request),
      },
      body: payloadBody,
    });

    const backendRes = await backend.fetch(backendReq);

    if (!backendRes.ok) {
      const errorText = await backendRes.text();
      const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
      const retryAfter = backendRes.headers.get('Retry-After');
      if (retryAfter) headers['Retry-After'] = retryAfter;
      return withRateLimitHeaders(
        NextResponse.json(
          { error: shortBackendError(backendRes.status, errorText) },
          { status: backendRes.status, headers },
        ),
        backendRes,
      );
    }

    const data = await backendRes.json();
    return withRateLimitHeaders(
      NextResponse.json(data, { status: backendRes.status, headers: { 'Cache-Control': 'no-store' } }),
      backendRes,
    );
  } catch (error: unknown) {
    // Log only the error name so suggestion message text can never reach logs.
    const name = error instanceof Error ? error.name : 'UnknownError';
    console.error('BFF POST /api/suggestions failed:', name);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
  }
}
