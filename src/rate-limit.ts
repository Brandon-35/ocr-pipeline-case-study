// Anti-fraud layer 6 — per-customer scan rate limiting.
//
// Production uses a Postgres UPSERT so the check is ATOMIC under concurrency
// (two simultaneous scans share one bucket row instead of racing a read-then-
// write):
//
//   INSERT INTO rate_limit_buckets (key, window_start, count, updated_at)
//   VALUES ($key, $windowStart, 1, now())
//   ON CONFLICT (key, window_start) DO UPDATE
//     SET count = rate_limit_buckets.count + 1, updated_at = now()
//   RETURNING count
//
// The window is bucketed — windowStart = floor(now / windowMs) * windowMs — so
// every caller inside the same window computes the same row key. Old buckets
// are garbage-collected opportunistically by long-running jobs.
//
// This file ships an in-memory equivalent so the demo runs with no database;
// the semantics (bucketing, retryAfterMs) are identical.

type Bucket = { count: number };
const buckets = new Map<string, Bucket>();

export function checkRateLimit(
  key: string,
  max: number,
  windowMs: number,
  now: number = Date.now(),
): { ok: true; current: number } | { ok: false; retryAfterMs: number; current: number } {
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const bucketKey = `${key}:${windowStart}`;
  const bucket = buckets.get(bucketKey) ?? { count: 0 };
  bucket.count += 1;
  buckets.set(bucketKey, bucket);

  if (bucket.count > max) {
    return { ok: false, retryAfterMs: Math.max(0, windowStart + windowMs - now), current: bucket.count };
  }
  return { ok: true, current: bucket.count };
}
