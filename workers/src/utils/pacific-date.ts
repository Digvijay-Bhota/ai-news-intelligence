/**
 * Pacific calendar date (YYYY-MM-DD). Gemini per-day quotas reset at midnight
 * Pacific time, so daily Gemini buckets (the escalation budget, attempt
 * telemetry) use this date rather than a UTC one.
 */
export function pacificBucketDate(nowMs: number): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(nowMs));
  } catch {
    // Conservative fallback: still a real calendar date, just not Pacific-shifted.
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}
