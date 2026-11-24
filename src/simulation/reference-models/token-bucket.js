import { ReferenceLimiter } from './base.js';
import { requireConfigObject, requirePositiveFinite } from './validation.js';

export class ReferenceTokenBucket extends ReferenceLimiter {
  constructor(parameters = {}) {
    requireConfigObject(parameters);
    const { capacity, refillRatePerSecond } = parameters;
    requirePositiveFinite(capacity, 'capacity');
    requirePositiveFinite(refillRatePerSecond, 'refillRatePerSecond');
    if (capacity > Number.MAX_SAFE_INTEGER) throw new RangeError('capacity cannot exceed the largest safely representable token count');
    super('token-bucket', { capacity, refillRatePerSecond });
    this.available = capacity;
    this.refilledThroughMs = null;
  }

  decide(timestampMs) {
    if (this.refilledThroughMs !== null) {
      const elapsedMs = timestampMs - this.refilledThroughMs;
      const accruedTokens = elapsedMs * this.parameters.refillRatePerSecond / 1000;
      this.available = Math.min(this.parameters.capacity, this.available + accruedTokens);
    }
    this.refilledThroughMs = timestampMs;

    const roundingAllowance = Number.EPSILON * Math.max(1, this.available) * 4;
    const accepted = this.available + roundingAllowance >= 1;
    if (accepted) this.available = Math.max(0, this.available - 1);
    return {
      accepted,
      reason: accepted ? 'accepted' : 'insufficient-tokens',
      tokens: this.available,
      capacity: this.parameters.capacity,
    };
  }
}
