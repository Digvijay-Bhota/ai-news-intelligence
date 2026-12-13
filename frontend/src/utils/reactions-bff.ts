import { NextRequest, NextResponse } from 'next/server';
import { env } from 'cloudflare:workers';
import { getOrCreateUserId, readUserId } from '../lib/session';
import { generateHmac } from './hmac';
import { getClientIpHeaders, withRateLimitHeaders } from './bff';

const BACKEND_BASE = '/api/v1/reactions';
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;
const PRIVATE_NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const PUBLIC_COUNTS_HEADERS = { 'Cache-Control': 'public, s-maxage=60' } as const;

const GENERIC_BACKEND_ERROR = 'Something went wrong. Please try again later.';
const RATE_LIMIT_ERROR = 'Too many reactions right now. Please try again later.';
const BAD_REQUEST_ERROR = 'Please check your reaction and try again.';

const TARGET_PATTERN = /^(story|post):[a-zA-Z0-9_-]{1,128}$/;

function fixedErrorForStatus(status: number): string | null {
  if (status === 400) return BAD_REQUEST_ERROR;
  if (status === 429) return RATE_LIMIT_ERROR;
  return null;
}

type BackendApi = { fetch(input: Request): Promise<Response> };

function checkBindings(): NextResponse | { secret: string; backend: BackendApi } {
  const secret = env.HMAC_SECRET;
  if (!secret) {
    return NextResponse.json({ error: 'Missing HMAC_SECRET' }, { status: 500, headers: NO_STORE_HEADERS });
  }
  const backend = env.BACKEND_API as BackendApi | undefined;
  if (!backend || typeof backend.fetch !== 'function') {
    return NextResponse.json({ error: 'Missing BACKEND_API binding' }, { status: 500, headers: NO_STORE_HEADERS });
  }
  return { secret, backend };
}

async function mapBackendError(backendRes: Response): Promise<NextResponse> {
  await backendRes.body?.cancel?.().catch(() => {});
  const fixedMessage = fixedErrorForStatus(backendRes.status);
  if (fixedMessage !== null) {
    const headers: Record<string, string> = { ...NO_STORE_HEADERS };
    const retryAfter = backendRes.headers.get('Retry-After');
    if (retryAfter) headers['Retry-After'] = retryAfter;
    return withRateLimitHeaders(
      NextResponse.json({ error: fixedMessage }, { status: backendRes.status, headers }),
      backendRes,
    );
  }
  return NextResponse.json({ error: GENERIC_BACKEND_ERROR }, { status: 502, headers: NO_STORE_HEADERS });
}

async function signedFetch(
  request: NextRequest,
  method: 'GET' | 'PUT' | 'DELETE',
  backendPath: string,
  payloadBody: string,
  userId: string | null,
  secret: string,
  backend: BackendApi,
): Promise<Response> {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = `nonce-${ts}-${Math.random().toString(36).substring(2, 9)}`;
  const signature = await generateHmac(
    {
      method,
      path: backendPath,
      timestamp: ts,
      nonce,
      body: payloadBody,
      ...(userId ? { userId } : {}),
    },
    secret,
  );

  return backend.fetch(
    new Request(`http://backend${backendPath}`, {
      method,
      headers: {
        ...(payloadBody ? { 'Content-Type': 'application/json' } : {}),
        'X-HMAC-Signature': signature,
        'X-Nonce': nonce,
        'X-Timestamp': String(ts),
        ...(userId ? { 'X-Authenticated-User-Id': userId } : {}),
        ...getClientIpHeaders(request),
      },
      body: payloadBody || undefined,
    }),
  );
}

/** Proxies PUT and DELETE /api/v1/reactions, minting the visitor cookie when needed. */
export async function handleReactionsMutation(request: NextRequest, method: 'PUT' | 'DELETE'): Promise<NextResponse> {
  try {
    const bindings = checkBindings();
    if (bindings instanceof NextResponse) return bindings;

    let parsed: Record<string, unknown>;
    try {
      const rawText = await request.text();
      const value = JSON.parse(rawText) as unknown;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400, headers: NO_STORE_HEADERS });
      }
      parsed = value as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const forward: Record<string, unknown> = {};
    if ('target_type' in parsed) forward.target_type = parsed.target_type;
    if ('target_id' in parsed) forward.target_id = parsed.target_id;
    if (method === 'PUT' && 'reaction' in parsed) forward.reaction = parsed.reaction;
    const payloadBody = JSON.stringify(forward);

    const userId = await getOrCreateUserId(request);
    const backendRes = await signedFetch(
      request,
      method,
      BACKEND_BASE,
      payloadBody,
      userId,
      bindings.secret,
      bindings.backend,
    );

    if (!backendRes.ok) return await mapBackendError(backendRes);

    const data = await backendRes.json();
    return withRateLimitHeaders(
      NextResponse.json(data, { status: backendRes.status, headers: PRIVATE_NO_STORE_HEADERS }),
      backendRes,
    );
  } catch (error: unknown) {
    // Log only the error name so request payload text never reaches logs.
    const name = error instanceof Error ? error.name : 'UnknownError';
    console.error(`BFF ${method} /api/reactions failed:`, name);
    return NextResponse.json({ error: GENERIC_BACKEND_ERROR }, { status: 502, headers: NO_STORE_HEADERS });
  }
}

/** Proxies GET /api/v1/reactions/counts or /mine, reading the cookie without ever minting one. */
export async function handleReactionsRead(request: NextRequest, mode: 'counts' | 'mine'): Promise<NextResponse> {
  try {
    const bindings = checkBindings();
    if (bindings instanceof NextResponse) return bindings;

    const values = request.nextUrl.searchParams.getAll('targets');
    const rawTargets = values.length === 1 ? values[0].trim() : '';
    if (!rawTargets) {
      return NextResponse.json({ error: BAD_REQUEST_ERROR }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const parts = rawTargets.split(',');
    const maxTargets = mode === 'mine' ? 50 : 100;
    const distinct = new Set<string>();
    for (const part of parts) {
      const token = part.trim();
      if (!TARGET_PATTERN.test(token)) {
        return NextResponse.json({ error: BAD_REQUEST_ERROR }, { status: 400, headers: NO_STORE_HEADERS });
      }
      distinct.add(token);
      if (distinct.size > maxTargets) {
        return NextResponse.json({ error: BAD_REQUEST_ERROR }, { status: 400, headers: NO_STORE_HEADERS });
      }
    }

    const userId = await readUserId();
    if (mode === 'mine' && !userId) {
      return NextResponse.json({ success: true, data: { reactions: {} } }, { status: 200, headers: PRIVATE_NO_STORE_HEADERS });
    }

    const backendPath = `${BACKEND_BASE}/${mode}?targets=${encodeURIComponent([...distinct].join(','))}`;
    const backendRes = await signedFetch(
      request,
      'GET',
      backendPath,
      '',
      userId,
      bindings.secret,
      bindings.backend,
    );

    if (!backendRes.ok) return await mapBackendError(backendRes);

    const data = await backendRes.json();
    const okHeaders = mode === 'counts' ? PUBLIC_COUNTS_HEADERS : PRIVATE_NO_STORE_HEADERS;
    return withRateLimitHeaders(
      NextResponse.json(data, { status: backendRes.status, headers: okHeaders }),
      backendRes,
    );
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : 'UnknownError';
    console.error(`BFF GET /api/reactions/${mode} failed:`, name);
    return NextResponse.json({ error: GENERIC_BACKEND_ERROR }, { status: 502, headers: NO_STORE_HEADERS });
  }
}
