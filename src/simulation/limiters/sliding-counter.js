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
    if (!Number.isSafeInteger(nextWindowIndex)) {
      throw new RangeError('timestampMs and windowMs produce an unsafe window index');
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

    const windowStartMs = this.windowIndex * windowMs;
    const elapsedInCurrentWindowMs = Math.max(0, timestampMs - windowStartMs);
    const previousWeight = Math.max(0, Math.min(1, 1 - (elapsedInCurrentWindowMs / windowMs)));
    const estimatedCount = this.currentWindowCount + (this.previousWindowCount * previousWeight);
    const headroom = this.parameters.limit - this.currentWindowCount - 1;
    // Compare against the timestamp at which enough of the old count decays.
    const accepted = headroom >= 0 && (headroom >= this.previousWindowCount
      || (timestampMs > windowStartMs && timestampMs >= windowStartMs
        + ((this.previousWindowCount - headroom) / this.previousWindowCount) * windowMs));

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
