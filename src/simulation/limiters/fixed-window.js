import { BaseLimiter } from './base-limiter.js';
import { assertConfigObject, assertPositiveFinite, assertPositiveInteger } from './validation.js';

export class FixedWindowLimiter extends BaseLimiter {
  constructor(parameters = {}) {
    assertConfigObject(parameters);
    const { limit, windowMs } = parameters;
    assertPositiveInteger(limit, 'limit');
    assertPositiveFinite(windowMs, 'windowMs');
    super('fixed-window', { limit, windowMs });

    this.windowIndex = null;
    this.requestCount = 0;
  }

  _evaluate(timestampMs) {
    const nextWindowIndex = Math.floor(timestampMs / this.parameters.windowMs);
    if (!Number.isSafeInteger(nextWindowIndex)) {
      throw new RangeError('timestampMs and windowMs produce an unsafe window index');
    }
    if (nextWindowIndex !== this.windowIndex) {
      this.windowIndex = nextWindowIndex;
      this.requestCount = 0;
    }

    const accepted = this.requestCount < this.parameters.limit;
    if (accepted) this.requestCount += 1;

    return {
      accepted,
      reason: accepted ? 'accepted' : 'limit-reached',
      windowIndex: this.windowIndex,
      count: this.requestCount,
      remaining: this.parameters.limit - this.requestCount,
    };
  }
}
