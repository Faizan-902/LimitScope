import { BaseLimiter } from './base-limiter.js';
import { assertConfigObject, assertPositiveFinite } from './validation.js';

export class TokenBucketLimiter extends BaseLimiter {
  constructor(parameters = {}) {
    assertConfigObject(parameters);
    const { capacity, refillRatePerSecond } = parameters;
    assertPositiveFinite(capacity, 'capacity');
    assertPositiveFinite(refillRatePerSecond, 'refillRatePerSecond');
    super('token-bucket', { capacity, refillRatePerSecond });

    this.tokens = capacity;
    this.lastRefillTimestampMs = null;
  }

  _evaluate(timestampMs) {
    if (this.lastRefillTimestampMs !== null) {
      const elapsedMs = timestampMs - this.lastRefillTimestampMs;
      const refill = (elapsedMs * this.parameters.refillRatePerSecond) / 1000;
      this.tokens = Math.min(this.parameters.capacity, this.tokens + refill);
    }
    this.lastRefillTimestampMs = timestampMs;

    // Tolerance covers arithmetic rounding at a one-token refill boundary only.
    const roundingTolerance = Number.EPSILON * Math.max(1, this.parameters.capacity, this.tokens) * 4;
    const accepted = this.tokens + roundingTolerance >= 1;
    if (accepted) this.tokens = Math.max(0, this.tokens - 1);

    return {
      accepted,
      reason: accepted ? 'accepted' : 'insufficient-tokens',
      tokens: this.tokens,
      capacity: this.parameters.capacity,
    };
  }
}
