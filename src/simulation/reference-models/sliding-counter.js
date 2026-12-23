import { ReferenceLimiter } from './base.js';
import { requireConfigObject, requirePositiveFinite, requirePositiveInteger } from './validation.js';

export class ReferenceSlidingCounter extends ReferenceLimiter {
  constructor(parameters = {}) {
    requireConfigObject(parameters);
    const { limit, windowMs } = parameters;
    requirePositiveInteger(limit, 'limit');
    requirePositiveFinite(windowMs, 'windowMs');
    super('sliding-counter', { limit, windowMs });
    this.epoch = null;
    this.current = 0;
    this.previous = 0;
  }

  decide(timestampMs) {
    const { windowMs } = this.parameters;
    const epoch = Math.floor(timestampMs / windowMs);
    if (!Number.isSafeInteger(epoch)) {
      throw new RangeError('timestampMs and windowMs produce an unsafe window index');
    }

    if (this.epoch === null) {
      this.epoch = epoch;
    } else if (epoch > this.epoch) {
      this.previous = epoch === this.epoch + 1 ? this.current : 0;
      this.current = 0;
      this.epoch = epoch;
    }

    const epochStart = this.epoch * windowMs;
    const elapsed = Math.max(0, timestampMs - epochStart);
    const previousWeight = Math.max(0, Math.min(1, 1 - (elapsed / windowMs)));
    const estimate = this.current + (this.previous * previousWeight);
    const headroom = this.parameters.limit - this.current - 1;
    const accepted = headroom >= 0 && (headroom >= this.previous
      || (timestampMs > epochStart && timestampMs >= epochStart
        + ((this.previous - headroom) / this.previous) * windowMs));
    if (accepted) this.current += 1;

    return {
      accepted,
      reason: accepted ? 'accepted' : 'limit-reached',
      windowIndex: this.epoch,
      elapsedInCurrentWindowMs: elapsed,
      currentWindowCount: this.current,
      previousWindowCount: this.previous,
      estimatedCount: estimate,
      projectedCount: estimate + 1,
      remaining: Math.max(0, this.parameters.limit - estimate - (accepted ? 1 : 0)),
    };
  }
}
