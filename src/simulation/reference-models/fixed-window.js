import { ReferenceLimiter } from './base.js';
import { requireConfigObject, requirePositiveFinite, requirePositiveInteger } from './validation.js';

export class ReferenceFixedWindow extends ReferenceLimiter {
  constructor(parameters = {}) {
    requireConfigObject(parameters);
    const { limit, windowMs } = parameters;
    requirePositiveInteger(limit, 'limit');
    requirePositiveFinite(windowMs, 'windowMs');
    super('fixed-window', { limit, windowMs });
    this.activeEpoch = null;
    this.usedSlots = 0;
  }

  decide(timestampMs) {
    const epoch = Math.floor(timestampMs / this.parameters.windowMs);
    if (!Number.isSafeInteger(epoch)) {
      throw new RangeError('timestampMs and windowMs produce an unsafe window index');
    }
    if (epoch !== this.activeEpoch) {
      this.activeEpoch = epoch;
      this.usedSlots = 0;
    }

    const accepted = this.usedSlots < this.parameters.limit;
    if (accepted) this.usedSlots += 1;
    return {
      accepted,
      reason: accepted ? 'accepted' : 'limit-reached',
      windowIndex: this.activeEpoch,
      count: this.usedSlots,
      remaining: this.parameters.limit - this.usedSlots,
    };
  }
}
