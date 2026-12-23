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
// single-window reservation updates one row atomically across all instances.
export function createSharedRateLimitStore({
  repository,
  now = Date.now,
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
      return {
        allowed: result?.allowed === true,
        limit,
        remaining: Math.max(0, limit - (result?.current ?? limit)),
        resetAt: windowStartMs + windowMs,
      };
    },
  });
}
