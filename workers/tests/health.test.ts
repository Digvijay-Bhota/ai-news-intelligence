import { describe, it, expect, vi, afterEach } from 'vitest';
import { route } from '../src/router';
import { DbClient } from '../src/db/client';
import { evaluateHealth, deploymentInfo, PIPELINE_STALE_SECONDS, type HealthSnapshot } from '../src/utils/health';
import { createMockEnv, createMockD1Database, createMockKVNamespace } from './setup';

const NOW = 1_800_000_000;
const FEED = 'https://feed.example/rss';
const healthy = { feed_url: FEED, status: 'healthy', consecutive_failures: 0, last_failure_at: null };
const openBreaker = { feed_url: FEED, status: 'down', consecutive_failures: 683, last_failure_at: NOW - 60 };
const probeDue = { feed_url: FEED, status: 'down', consecutive_failures: 683, last_failure_at: NOW - 7 * 3600 };

function snap(last: number | null, sources: HealthSnapshot['sources']): HealthSnapshot {
  return { last_success_at: last, sources };
}

describe('evaluateHealth', () => {
  it('is healthy with a recent completed run and at least one closed breaker', () => {
    const r = evaluateHealth(snap(NOW - 600, [healthy, healthy, openBreaker]), NOW);
    expect(r.status).toBe('healthy');
    expect(r.degraded_reasons).toEqual([]);
    expect(r.sources).toEqual({ active: 3, healthy: 2, breaker_open: 1 });
    expect(r.pipeline).toEqual({ last_success_at: NOW - 600, last_success_age_seconds: 600, stale_after_seconds: PIPELINE_STALE_SECONDS });
  });

  it('stays healthy at exactly 3 hours and degrades just after', () => {
    expect(evaluateHealth(snap(NOW - PIPELINE_STALE_SECONDS, [healthy]), NOW).status).toBe('healthy');
    const r = evaluateHealth(snap(NOW - PIPELINE_STALE_SECONDS - 1, [healthy]), NOW);
    expect(r.status).toBe('degraded');
    expect(r.degraded_reasons).toEqual(['pipeline_stale']);
  });

  it('degrades when no run has ever completed', () => {
    const r = evaluateHealth(snap(null, [healthy]), NOW);
    expect(r.degraded_reasons).toEqual(['pipeline_stale']);
    expect(r.pipeline.last_success_age_seconds).toBeNull();
  });

  it('degrades when every active source has its breaker open, including while a probe is due', () => {
    const r = evaluateHealth(snap(NOW - 60, [openBreaker, probeDue]), NOW);
    expect(r.status).toBe('degraded');
    expect(r.degraded_reasons).toEqual(['all_sources_breaker_open']);
    expect(r.sources).toEqual({ active: 2, healthy: 0, breaker_open: 2 });
  });

  it('does not count a source below the failure threshold as open', () => {
    const failingOnce = { feed_url: FEED, status: 'down', consecutive_failures: 1, last_failure_at: NOW - 60 };
    const r = evaluateHealth(snap(NOW - 60, [failingOnce]), NOW);
    expect(r.status).toBe('healthy');
    expect(r.sources).toEqual({ active: 1, healthy: 0, breaker_open: 0 });
  });

  it('counts a source without a health row as active but neither healthy nor open', () => {
    const fresh = { feed_url: FEED, status: null, consecutive_failures: null, last_failure_at: null };
    const r = evaluateHealth(snap(NOW - 60, [fresh, openBreaker]), NOW);
    expect(r.status).toBe('healthy');
    expect(r.sources).toEqual({ active: 2, healthy: 0, breaker_open: 1 });
  });

  it('ignores sources without a feed URL and degrades when none is left', () => {
    const noFeed = { feed_url: '  ', status: 'unconfigured', consecutive_failures: 0, last_failure_at: null };
    const r = evaluateHealth(snap(NOW - 60, [noFeed]), NOW);
    expect(r.degraded_reasons).toEqual(['no_active_sources']);
    expect(r.sources).toEqual({ active: 0, healthy: 0, breaker_open: 0 });
  });

  it('reports every reason that applies', () => {
    expect(evaluateHealth(snap(null, [openBreaker]), NOW).degraded_reasons).toEqual(['pipeline_stale', 'all_sources_breaker_open']);
  });

  it('degrades with database_unavailable and no counts when the snapshot could not be read', () => {
    const r = evaluateHealth(null, NOW);
    expect(r.status).toBe('degraded');
    expect(r.degraded_reasons).toEqual(['database_unavailable']);
    expect(r.sources).toBeNull();
  });
});

describe('deploymentInfo', () => {
  it('returns the version id and creation time', () => {
    expect(deploymentInfo({ id: '518198d1-0a36-4865-9c73-44806a6e686b', tag: '', timestamp: '2026-12-12T11:24:23.003Z' })).toEqual({
      version_id: '518198d1-0a36-4865-9c73-44806a6e686b',
      deployed_at: Date.parse('2026-12-12T11:24:23Z') / 1000,
    });
  });

  it('returns nulls when the binding is absent or malformed', () => {
    expect(deploymentInfo(undefined)).toEqual({ version_id: null, deployed_at: null });
    expect(deploymentInfo({ id: '<script>', timestamp: 'not a date' })).toEqual({ version_id: null, deployed_at: null });
  });
});

describe('GET /api/v1/health', () => {
  afterEach(() => vi.restoreAllMocks());

  function env(extra: Record<string, unknown> = {}) {
    return createMockEnv({ DB: createMockD1Database(true), CACHE: createMockKVNamespace(), ...extra });
  }
  const get = () => new Request('http://localhost/api/v1/health');

  it('answers an unsigned request with 200 and counts only', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    vi.spyOn(DbClient.prototype, 'getHealthSnapshot').mockResolvedValue(snap(nowS - 300, [healthy, openBreaker]));
    const res = await route(get(), env({ CF_VERSION_METADATA: { id: '518198d1-0a36-4865-9c73-44806a6e686b', timestamp: '2026-12-12T11:24:23Z' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-RateLimit-Limit')).toBeTruthy();
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('healthy');
    expect(body.data.sources).toEqual({ active: 2, healthy: 1, breaker_open: 1 });
    expect(body.data.pipeline.last_success_at).toBe(nowS - 300);
    expect(body.data.deployment.version_id).toBe('518198d1-0a36-4865-9c73-44806a6e686b');
    expect(Object.keys(body.data).sort()).toEqual(['degraded_reasons', 'deployment', 'environment', 'pipeline', 'sources', 'status', 'timestamp', 'version']);
    const text = JSON.stringify(body);
    expect(text).not.toContain('feed.example');
    expect(text).not.toContain('683');
  });

  it('answers 503 degraded when the last completed run is older than 3 hours', async () => {
    vi.spyOn(DbClient.prototype, 'getHealthSnapshot').mockResolvedValue(snap(Math.floor(Date.now() / 1000) - 4 * 3600, [healthy]));
    const res = await route(get(), env());
    expect(res.status).toBe(503);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.data.status).toBe('degraded');
    expect(body.data.degraded_reasons).toEqual(['pipeline_stale']);
  });

  it('answers 503 database_unavailable without error text when D1 fails, even if the rate-limit write fails too', async () => {
    const failing = {
      prepare: () => {
        throw new Error('D1_ERROR: daily read limit exceeded at secret-host');
      },
      batch: async () => {
        throw new Error('D1_ERROR');
      },
    } as unknown as D1Database;
    const res = await route(get(), env({ DB: failing }));
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).toContain('database_unavailable');
    expect(text).not.toContain('D1_ERROR');
    expect(text).not.toContain('secret-host');
  });
});
