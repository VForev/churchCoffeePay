import 'server-only';

/**
 * A small in-memory "N tries per window" counter, keyed by client IP.
 *
 * BEST-EFFORT, and the comments elsewhere say so on purpose. On Netlify every function
 * instance has its own memory, and instances come and go. Someone determined, spread
 * over many instances, gets more tries than the number here. It is still worth having:
 * it turns "guess a code 1,000 times a second" into "a few dozen a minute, per
 * instance", and it costs nothing. Anything that must hold exactly (the spam-order
 * limit, a code's max uses, the card-testing limit) is counted in the database instead.
 */

interface Bucket {
  count: number;
  resetAt: number;
}

export interface Limiter {
  /** Counts one attempt. True if it's within the limit, false if this one is over. */
  hit(key: string, now?: number): boolean;
  /** How many attempts are left before the limit, without counting one. */
  remaining(key: string, now?: number): number;
  /** Forget a key, e.g. after a correct PIN. */
  reset(key: string): void;
}

/** Stops the map growing forever on a long-lived instance. */
const MAX_KEYS = 5_000;

export function createLimiter(max: number, windowMs: number): Limiter {
  const buckets = new Map<string, Bucket>();

  function current(key: string, now: number): Bucket | null {
    const b = buckets.get(key);
    if (!b) return null;
    if (b.resetAt <= now) {
      buckets.delete(key);
      return null;
    }
    return b;
  }

  function prune(now: number) {
    if (buckets.size < MAX_KEYS) return;
    for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
    // Still full of live keys: drop the oldest. A forgotten counter only means someone
    // gets a fresh allowance, which is the safe way for this to fail.
    while (buckets.size >= MAX_KEYS) {
      const first = buckets.keys().next().value;
      if (first === undefined) break;
      buckets.delete(first);
    }
  }

  return {
    hit(key, now = Date.now()) {
      const b = current(key, now);
      if (b) {
        b.count += 1;
        return b.count <= max;
      }
      prune(now);
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return 1 <= max;
    },
    remaining(key, now = Date.now()) {
      const b = current(key, now);
      return Math.max(0, max - (b?.count ?? 0));
    },
    reset(key) {
      buckets.delete(key);
    },
  };
}
