/// <reference types="vite/client" />
/** POST /api/v1/events/:hash/explain against a real local D1, with Gemini mocked. */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-run-summary.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { route } from '../src/router';
import { buildSignedRequest } from '../src/utils/hmac';
import { resetModelRouterMemory } from '../src/tasks/model-router';
import { parseExplanation, EXPLAIN_CLIENT_MAX, EXPLAIN_DAILY_MAX } from '../src/tasks/explain-generator';
import { createMockEnv, createMockKVNamespace, TEST_SECRET } from './setup';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

const BRIEF = {
  summary: 'An attacker copied model code from a Google testing environment.',
  why_it_matters: 'It raises security questions for AI companies.',
  key_developments: ['An employee credential was exploited.'],
  key_entities: [{ name: 'Google', type: 'organization', relevance: 'Owner of the model.' }],
  uncertainties: ['How much code was taken is unconfirmed.'],
  source_references: [{ article_id: 1, claim_context: 'Code was copied.' }],
};

const ANSWER = {
  explanation: 'Someone broke into a Google test system and copied some AI code. How much they took is unconfirmed.',
  terms: [
    { term: 'credential', meaning: 'A login detail such as a password.' },
    { term: 'ransomware', meaning: 'Not in the brief, so it must be dropped.' },
  ],
};

const geminiReply = (body: unknown) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(body) }] } }] }), { status: 200 });

let nonce = 0;
async function ask(env: ReturnType<typeof createMockEnv>, hash = 'hash-1', ip = '203.0.113.9', signed = true) {
  const req = new Request(`http://localhost/api/v1/events/${hash}/explain`, {
    method: 'POST',
    headers: { 'CF-Connecting-IP': ip },
  });
  const res = await route(
    signed ? await buildSignedRequest(req, TEST_SECRET, `explain-nonce-${Date.now()}-${++nonce}`, Math.floor(Date.now() / 1000)) : req,
    env,
  );
  return { status: res.status, body: (await res.json()) as any };
}

describe('explain this event', () => {
  let env: ReturnType<typeof createMockEnv>;

  beforeAll(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    for (const id of [1, 2]) {
      await DB.prepare("INSERT INTO events (id, event_hash, title, severity, status, started_at) VALUES (?1, ?2, 'Model code theft', 'high', 'active', 1)")
        .bind(id, `hash-${id}`).run();
    }
    // Event 1 has a brief; event 2 does not.
    await DB.prepare("INSERT INTO event_briefs (event_id, content, article_fingerprint, article_ids, status) VALUES (1, ?1, 'fp-1', '[1]', 'completed')")
      .bind(JSON.stringify(BRIEF)).run();
  });

  beforeEach(async () => {
    await DB.prepare('DELETE FROM rate_limit_logs').run();
    resetModelRouterMemory();
    env = createMockEnv({ DB, CACHE: createMockKVNamespace() });
  });

  afterEach(() => vi.restoreAllMocks());

  it('calls Gemini once, then serves the cached answer', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => geminiReply(ANSWER));

    const first = await ask(env);
    const second = await ask(env);

    expect(first.status).toBe(200);
    expect(first.body.data.cached).toBe(false);
    expect(first.body.data.terms).toEqual([ANSWER.terms[0]]);
    expect(second.body.data).toEqual({ ...first.body.data, cached: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects an unsigned request without calling Gemini', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await ask(env, 'hash-1', '203.0.113.9', false);
    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown event and for an event with no brief', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect((await ask(env, 'nope')).status).toBe(404);
    expect((await ask(env, 'hash-2')).status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('limits how often one visitor can cause a generation', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => geminiReply(ANSWER));
    for (let i = 0; i < EXPLAIN_CLIENT_MAX; i++) {
      env.CACHE = createMockKVNamespace(); // force a miss each time
      expect((await ask(env)).status).toBe(200);
    }
    env.CACHE = createMockKVNamespace();
    expect((await ask(env)).status).toBe(429);
  });

  it('caps generations across all visitors per day', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => geminiReply(ANSWER));
    const day = Math.floor(Date.now() / 1000 / 86400) * 86400;
    await DB.prepare("INSERT INTO rate_limit_logs (identifier, endpoint, window_start, request_count) VALUES ('global', 'explain:generate', ?1, ?2)")
      .bind(day, EXPLAIN_DAILY_MAX).run();
    expect((await ask(env)).status).toBe(429);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns 502 and caches nothing when the model output is invalid', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => geminiReply({ explanation: 'short' }));
    expect((await ask(env)).status).toBe(502);
    const calls = fetchSpy.mock.calls.length;
    expect((await ask(env)).status).toBe(502);
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(calls);
  });

  it('keeps at most three grounded terms', () => {
    const terms = ['alpha', 'beta', 'gamma', 'delta'].map((term) => ({ term, meaning: 'x' }));
    const parsed = parseExplanation(JSON.stringify({ explanation: ANSWER.explanation, terms }), 'alpha beta gamma delta');
    expect(parsed.terms.map((t) => t.term)).toEqual(['alpha', 'beta', 'gamma']);
  });
});
