/// <reference types="vite/client" />
/**
 * The precomputed events views (utils/events-cache.ts, derived in memory from one
 * stats statement) must equal what DbClient.getActiveEvents returns from SQL for
 * every precomputed shape. Runs against a real local D1 (Miniflare).
 */
import { describe, it, expect, beforeAll } from 'vitest';
// @ts-expect-error -- untyped pool runtime module (see pipeline-run-summary.test.ts)
import { env as workerEnv } from 'cloudflare:test-internal';
import schemaSql from '../../d1/schema.sql?raw';
import { DbClient } from '../src/db/client';
import { PRECOMPUTED_SHAPES, selectEvents } from '../src/utils/events-cache';

const DB = (workerEnv as unknown as { DB: D1Database }).DB;
const NOW = 1_800_000_000;
const SEVERITIES = ['critical', 'high', 'warning', 'medium', 'info', 'low'];

function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^PRAGMA\b/i.test(s));
}

describe('precomputed events == getActiveEvents (local D1)', () => {
  beforeAll(async () => {
    for (const stmt of splitSql(schemaSql)) await DB.prepare(stmt).run();
    await DB.prepare('DELETE FROM sources').run();
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let s = 1; s <= 3; s++) {
      await DB.prepare("INSERT INTO sources (id, name, base_url, source_type, active) VALUES (?1, ?2, 'https://x.test', 'rss', 1)").bind(s, `S${s}`).run();
    }
    let article = 0;
    for (let e = 1; e <= 120; e++) {
      const status = e % 15 === 0 ? 'resolved' : 'active';
      await DB.prepare('INSERT INTO events (id, event_hash, title, severity, status, started_at) VALUES (?1, ?2, ?3, ?4, ?5, 1)')
        .bind(e, `hash-${e}`, `Event ${e}`, SEVERITIES[rnd(6)], status).run();
      const count = rnd(5); // 0..4 articles; 0 gives a NULL last_published_at
      for (let a = 0; a < count; a++) {
        article++;
        // Spread over 0..100h, hitting the 24h and 48h boundaries exactly now and then.
        const hoursAgo = [0, 5, 24, 30, 48, 49, 70, 100][rnd(8)];
        await DB.prepare("INSERT INTO articles_raw (id, external_id, source_id, title, url, published_at, status) VALUES (?1, ?2, ?3, 't', 'https://x.test/a', ?4, 'processed')")
          .bind(article, `ext-${article}`, 1 + rnd(3), NOW - hoursAgo * 3600).run();
        await DB.prepare('INSERT INTO article_events (article_raw_id, event_id) VALUES (?1, ?2)').bind(article, e).run();
      }
    }
  });

  it('matches the SQL list and summary for all 18 shapes', async () => {
    const client = new DbClient(DB);
    const rows = await client.getActiveEventStats();
    expect(rows.length).toBeGreaterThan(100);
    for (const shape of PRECOMPUTED_SHAPES) {
      const sql = await client.getActiveEvents(NOW, { freshness: shape.freshness, severity: shape.severity, sort: shape.sort });
      const mem = selectEvents(rows, NOW, shape);
      expect(mem.summary, JSON.stringify(shape)).toEqual(sql.summary);
      expect(mem.items.map((i) => i.hash), JSON.stringify(shape)).toEqual(sql.items.map((i) => i.hash));
      expect(mem.items.length).toBeLessThanOrEqual(50);
    }
  });
});
