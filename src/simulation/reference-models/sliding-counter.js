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
    if (!Number.isFinite(epoch)) {
      throw new RangeError('timestampMs and windowMs produce a non-finite window index');
    }

    if (this.epoch === null) {
      this.epoch = epoch;
    } else if (epoch > this.epoch) {
      this.previous = epoch === this.epoch + 1 ? this.current : 0;
      this.current = 0;
      this.epoch = epoch;
    }

    const elapsed = timestampMs - (this.epoch * windowMs);
    const previousWeight = Math.max(0, Math.min(1, 1 - (elapsed / windowMs)));
    const estimate = this.current + (this.previous * previousWeight);
    const accepted = estimate + 1 <= this.parameters.limit;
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
