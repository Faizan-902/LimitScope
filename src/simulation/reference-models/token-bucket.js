import { ReferenceLimiter } from './base.js';
import { requireConfigObject, requirePositiveFinite } from './validation.js';

export class ReferenceTokenBucket extends ReferenceLimiter {
  constructor(parameters = {}) {
    requireConfigObject(parameters);
    const { capacity, refillRatePerSecond } = parameters;
    requirePositiveFinite(capacity, 'capacity');
    requirePositiveFinite(refillRatePerSecond, 'refillRatePerSecond');
    if (capacity < 1) throw new RangeError('capacity must be at least one token');
    if (capacity > Number.MAX_SAFE_INTEGER) throw new RangeError('capacity cannot exceed the largest safely representable token count');
    super('token-bucket', { capacity, refillRatePerSecond });
    this.available = capacity;
    this.refilledThroughMs = null;
  }

  decide(timestampMs) {
    const { capacity, refillRatePerSecond } = this.parameters;
    const elapsedMs = this.refilledThroughMs === null ? 0 : timestampMs - this.refilledThroughMs;
    // Rejected requests do not change the refill baseline.
    const balance = Math.min(capacity, this.available + elapsedMs * refillRatePerSecond / 1000);
    // Account for subtraction of rounded timestamps at a refill boundary.
    const timestampRounding = elapsedMs > 0
      ? Math.min(1e-9, Number.EPSILON * timestampMs * refillRatePerSecond / 1000)
      : 0;
    const accepted = balance >= 1 || 1 - balance <= 4 * Number.EPSILON + timestampRounding;
    const remaining = accepted ? Math.max(0, balance - 1) : balance;
    if (accepted) {
      this.available = remaining;
      this.refilledThroughMs = timestampMs;
    }

    return {
      accepted,
      reason: accepted ? 'accepted' : 'insufficient-tokens',
      tokens: remaining,
      capacity: this.parameters.capacity,
    };
  }
}
