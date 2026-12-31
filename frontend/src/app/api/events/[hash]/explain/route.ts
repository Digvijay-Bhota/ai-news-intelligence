import { NextRequest, NextResponse } from 'next/server';
import { env } from 'cloudflare:workers';
import { generateHmac } from '../../../../../utils/hmac';
import { getClientIpHeaders } from '../../../../../utils/bff';

export const runtime = 'edge';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;
const GENERIC_ERROR = 'Could not explain this story right now. Please try again later.';
const FIXED_ERRORS: Record<number, string> = {
  404: 'There is nothing to explain for this story yet.',
  429: 'The explanation limit has been reached. Please try again later.',
  503: 'The AI is busy right now. Please try again later.',
};

/** Signs the reader's request for the backend. No cookie is read or set. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ hash: string }> }) {
  try {
    const { hash } = await params;
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(hash)) {
      return NextResponse.json({ error: FIXED_ERRORS[404] }, { status: 404, headers: NO_STORE_HEADERS });
    }

    const secret = env.HMAC_SECRET;
    const backend = env.BACKEND_API;
    if (!secret || !backend || typeof backend.fetch !== 'function') {
      return NextResponse.json({ error: GENERIC_ERROR }, { status: 500, headers: NO_STORE_HEADERS });
    }

    const path = `/api/v1/events/${hash}/explain`;
    const ts = Math.floor(Date.now() / 1000);
    const nonce = `nonce-${ts}-${crypto.randomUUID()}`;
    const signature = await generateHmac({ method: 'POST', path, timestamp: ts, nonce, body: '' }, secret);

    const backendRes = await backend.fetch(
      new Request(`http://backend${path}`, {
        method: 'POST',
        headers: {
          'X-HMAC-Signature': signature,
          'X-Nonce': nonce,
          'X-Timestamp': String(ts),
          ...getClientIpHeaders(request),
        },
      }),
    );

    if (!backendRes.ok) {
      await backendRes.body?.cancel?.().catch(() => {});
      const fixed = FIXED_ERRORS[backendRes.status];
      return NextResponse.json(
        { error: fixed ?? GENERIC_ERROR },
        { status: fixed ? backendRes.status : 502, headers: NO_STORE_HEADERS },
      );
    }

    return NextResponse.json(await backendRes.json(), { headers: NO_STORE_HEADERS });
  } catch (error: unknown) {
    console.error('BFF POST /api/events/[hash]/explain failed:', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: GENERIC_ERROR }, { status: 502, headers: NO_STORE_HEADERS });
  }
}
