import { NextRequest, NextResponse } from 'next/server';
import { env } from 'cloudflare:workers';
import { generateHmac } from '../../../../../utils/hmac';
import { getClientIpHeaders, withRateLimitHeaders } from '../../../../../utils/bff';

export const runtime = 'edge';

export async function GET(request: NextRequest, { params }: { params: Promise<{ hash: string }> }) {
  const { hash } = await params;
  if (!/^[a-zA-Z0-9_-]+$/.test(hash)) {
    return NextResponse.json({ error: 'Invalid event' }, { status: 400 });
  }
  const secret = env.HMAC_SECRET;
  const backend = env.BACKEND_API;
  if (!secret || !backend || typeof backend.fetch !== 'function') {
    return NextResponse.json({ error: 'Related stories are unavailable' }, { status: 500 });
  }

  try {
    const path = `/api/v1/events/${hash}/related`;
    const ts = Math.floor(Date.now() / 1000);
    const nonce = `nonce-${ts}-${Math.random().toString(36).substring(2, 9)}`;
    const signature = await generateHmac({ method: 'GET', path, timestamp: ts, nonce, body: '' }, secret);

    const backendRes = await backend.fetch(
      new Request(`http://backend${path}`, {
        headers: {
          'X-HMAC-Signature': signature,
          'X-Nonce': nonce,
          'X-Timestamp': String(ts),
          ...getClientIpHeaders(request),
        },
      })
    );
    if (!backendRes.ok) {
      return withRateLimitHeaders(
        NextResponse.json({ error: 'Related stories are unavailable' }, { status: backendRes.status }),
        backendRes
      );
    }
    return withRateLimitHeaders(NextResponse.json(await backendRes.json()), backendRes);
  } catch (error: unknown) {
    console.error('BFF Error:', error instanceof Error ? error.message : String(error));
    return NextResponse.json({ error: 'Related stories are unavailable' }, { status: 500 });
  }
}
