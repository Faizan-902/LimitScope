import { BaseLimiter } from './base-limiter.js';
import {
  assertConfigObject,
  assertPositiveFinite,
  assertPositiveInteger,
  compactConsumedPrefix,
} from './validation.js';

export class SlidingLogLimiter extends BaseLimiter {
  constructor(parameters = {}) {
    assertConfigObject(parameters);
    const { limit, windowMs } = parameters;
    assertPositiveInteger(limit, 'limit');
    assertPositiveFinite(windowMs, 'windowMs');
    super('sliding-log', { limit, windowMs });

    this.acceptedTimestampsMs = [];
    this.firstActiveIndex = 0;
  }

  _evaluate(timestampMs) {
    const cutoffMs = timestampMs - this.parameters.windowMs;
    if (timestampMs > 0 && cutoffMs >= timestampMs) {
      throw new RangeError('Window cutoff cannot be represented as an earlier time');
    }
    while (
      this.firstActiveIndex < this.acceptedTimestampsMs.length
      && this.acceptedTimestampsMs[this.firstActiveIndex] <= cutoffMs
    ) {
      this.firstActiveIndex += 1;
    }
    this.firstActiveIndex = compactConsumedPrefix(this.acceptedTimestampsMs, this.firstActiveIndex);

    let activeCount = this.acceptedTimestampsMs.length - this.firstActiveIndex;
    const accepted = activeCount < this.parameters.limit;
    if (accepted) {
      this.acceptedTimestampsMs.push(timestampMs);
      activeCount += 1;
    }

    return {
      accepted,
      reason: accepted ? 'accepted' : 'limit-reached',
      cutoffExclusiveMs: cutoffMs,
      activeCount,
      remaining: this.parameters.limit - activeCount,
    };
  }
}
