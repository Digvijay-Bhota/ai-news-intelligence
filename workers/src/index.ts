/**
 * AI News Intelligence — Cloudflare Workers Entry Point
 *
 * Phase 0 Foundation
 */

import type { Env } from './types';
import { route } from './router';
import { runPipeline } from './tasks/orchestrator';
import { createGeminiTelemetryScope } from './tasks/gemini-telemetry';

// Gemini attempt telemetry: rows are buffered for the whole request or run and
// written once by flush(), which waits for the main work, never rejects, and
// makes no D1 call when nothing was captured. See tasks/gemini-telemetry.ts.
export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const telemetry = ctx ? createGeminiTelemetryScope(env) : null;
    if (!ctx || !telemetry) return route(request, env);
    const response = telemetry.run(() => route(request, env));
    ctx.waitUntil(telemetry.flush());
    return response;
  },
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const telemetry = createGeminiTelemetryScope(env);
    if (!telemetry) {
      ctx.waitUntil(runPipeline(env));
      return;
    }
    ctx.waitUntil(telemetry.run(() => runPipeline(env)));
    ctx.waitUntil(telemetry.flush());
  },
};
