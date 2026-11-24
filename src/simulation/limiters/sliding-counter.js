import { BaseLimiter } from './base-limiter.js';
import { assertConfigObject, assertPositiveFinite, assertPositiveInteger } from './validation.js';

export class SlidingCounterLimiter extends BaseLimiter {
  constructor(parameters = {}) {
    assertConfigObject(parameters);
    const { limit, windowMs } = parameters;
    assertPositiveInteger(limit, 'limit');
    assertPositiveFinite(windowMs, 'windowMs');
    super('sliding-counter', { limit, windowMs });

    this.windowIndex = null;
    this.currentWindowCount = 0;
    this.previousWindowCount = 0;
  }

  _evaluate(timestampMs) {
    const { windowMs } = this.parameters;
    const nextWindowIndex = Math.floor(timestampMs / windowMs);
    if (!Number.isFinite(nextWindowIndex)) {
      throw new RangeError('timestampMs and windowMs produce a non-finite window index');
    }

    if (this.windowIndex === null) {
      this.windowIndex = nextWindowIndex;
    } else if (nextWindowIndex > this.windowIndex) {
      this.previousWindowCount = nextWindowIndex === this.windowIndex + 1
        ? this.currentWindowCount
        : 0;
      this.currentWindowCount = 0;
      this.windowIndex = nextWindowIndex;
    }

    const elapsedInCurrentWindowMs = timestampMs - (this.windowIndex * windowMs);
    const previousWeight = Math.max(0, Math.min(1, 1 - (elapsedInCurrentWindowMs / windowMs)));
    const estimatedCount = this.currentWindowCount + (this.previousWindowCount * previousWeight);
    const accepted = estimatedCount + 1 <= this.parameters.limit;

    if (accepted) this.currentWindowCount += 1;

    return {
      accepted,
      reason: accepted ? 'accepted' : 'limit-reached',
      windowIndex: this.windowIndex,
      elapsedInCurrentWindowMs,
      currentWindowCount: this.currentWindowCount,
      previousWindowCount: this.previousWindowCount,
      estimatedCount,
      projectedCount: estimatedCount + 1,
      remaining: Math.max(0, this.parameters.limit - estimatedCount - (accepted ? 1 : 0)),
    };
  }
}
