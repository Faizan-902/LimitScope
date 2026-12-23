import { ReferenceLimiter } from './base.js';
import { requireConfigObject, requirePositiveFinite, requirePositiveInteger, trimPrefix } from './validation.js';

export class ReferenceSlidingLog extends ReferenceLimiter {
  constructor(parameters = {}) {
    requireConfigObject(parameters);
    const { limit, windowMs } = parameters;
    requirePositiveInteger(limit, 'limit');
    requirePositiveFinite(windowMs, 'windowMs');
    super('sliding-log', { limit, windowMs });
    this.history = [];
    this.historyStart = 0;
  }

  decide(timestampMs) {
    const cutoff = timestampMs - this.parameters.windowMs;
    if (timestampMs > 0 && cutoff >= timestampMs) {
      throw new RangeError('Window cutoff cannot be represented as an earlier time');
    }
    while (this.historyStart < this.history.length && this.history[this.historyStart] <= cutoff) {
      this.historyStart += 1;
    }
    this.historyStart = trimPrefix(this.history, this.historyStart);

    let active = this.history.length - this.historyStart;
    const accepted = active < this.parameters.limit;
    if (accepted) {
      this.history.push(timestampMs);
      active += 1;
    }
    return {
      accepted,
      reason: accepted ? 'accepted' : 'limit-reached',
      cutoffExclusiveMs: cutoff,
      activeCount: active,
      remaining: this.parameters.limit - active,
    };
  }
}
