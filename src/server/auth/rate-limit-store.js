import { createFixedWindowLimiter } from '../security.js';

export const AUTH_RATE_LIMIT_SCOPE = 'auth_rate_limit';
export const AUTH_RATE_LIMIT_WINDOW_TYPE = 'fixed_window';

// Local development and tests use process-local buckets. They are not a
// cross-instance control, which is why hosted mode selects the shared store.
export function createMemoryRateLimitStore({ now = Date.now, maxClients = 4096 } = {}) {
  const limiters = new Map();
  return Object.freeze({
    async consume(key, { limit, windowMs }) {
      const limiterKey = `${limit}:${windowMs}`;
      let limiter = limiters.get(limiterKey);
      if (!limiter) {
        limiter = createFixedWindowLimiter({ maxRequests: limit, windowMs, maxClients, now });
        limiters.set(limiterKey, limiter);
      }
      return limiter(key);
    },
  });
}

// Durable fixed-window limiter built on the existing RequestBudget table. The
// reservation is transactional and advisory-locked, so every instance (and
// every concurrent request) observes the same counter.
export function createSharedRateLimitStore({
  repository,
  now = Date.now,
  pruneIntervalMs = 60 * 60 * 1000,
  // Auth windows are at most one hour; two hours keeps a boundary margin
  // without letting an attack with many source addresses grow the table.
  retentionMs = 2 * 60 * 60 * 1000,
  scopeType = AUTH_RATE_LIMIT_SCOPE,
} = {}) {
  if (!repository || typeof repository.checkAndReserveBudgetBatch !== 'function') {
    // Fail closed rather than silently falling back to per-instance buckets.
    return Object.freeze({
      async consume() {
        throw new Error('Shared rate limit store is unavailable');
      },
    });
  }

  let lastPruneAt = 0;
  let pruneInFlight = false;

  function pruneExpiredWindows(timestamp) {
    if (timestamp - lastPruneAt < pruneIntervalMs) return;
    // Do not consume the interval if another prune is still running or the
    // repository cannot prune; otherwise a skipped prune delays the next try.
    if (pruneInFlight || typeof repository.pruneRequestBudgets !== 'function') return;
    lastPruneAt = timestamp;
    pruneInFlight = true;
    Promise.resolve()
      .then(() => repository.pruneRequestBudgets({ scopeType, before: new Date(timestamp - retentionMs) }))
      .catch(() => {})
      .finally(() => {
        pruneInFlight = false;
      });
  }

  return Object.freeze({
    async consume(key, { limit, windowMs, now: requestedNow } = {}) {
      const timestamp = typeof requestedNow === 'number' ? requestedNow : now();
      const windowStartMs = Math.floor(timestamp / windowMs) * windowMs;
      const windowStart = new Date(windowStartMs);
      const result = await repository.checkAndReserveBudgetBatch([
        {
          scopeType,
          scopeKey: key,
          windowType: AUTH_RATE_LIMIT_WINDOW_TYPE,
          windowStart,
          limit,
        },
      ], 1);
      pruneExpiredWindows(timestamp);
      return {
        allowed: result?.allowed === true,
        limit,
        remaining: Math.max(0, limit - (result?.current ?? limit)),
        resetAt: windowStartMs + windowMs,
      };
    },
  });
}
