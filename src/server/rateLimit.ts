const WINDOW_MS = 60_000;

/** In-memory sliding one-minute window per key (token id, user id, client IP…). */
export function createRateLimiter(limit: number, now: () => number) {
  const hits = new Map<string, number[]>();
  let calls = 0;
  return {
    /** Records a request; false when the key is over its limit (the refused request is not counted). */
    take(key: string): { ok: true } | { ok: false; retryAfterSec: number } {
      const t = now();
      if (++calls % 1000 === 0) {
        for (const [k, list] of hits) if (!list.length || list[list.length - 1] <= t - WINDOW_MS) hits.delete(k);
      }
      const list = (hits.get(key) ?? []).filter((x) => x > t - WINDOW_MS);
      if (list.length >= limit) {
        hits.set(key, list);
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((list[0] + WINDOW_MS - t) / 1000)) };
      }
      list.push(t);
      hits.set(key, list);
      return { ok: true };
    },
  };
}
