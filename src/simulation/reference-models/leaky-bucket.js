import { ReferenceLimiter } from './base.js';
import { requireConfigObject, requirePositiveFinite, requirePositiveInteger, trimPrefix } from './validation.js';

export class ReferenceLeakyBucket extends ReferenceLimiter {
  constructor(parameters = {}) {
    requireConfigObject(parameters);
    const { maxQueueSize, leakRatePerSecond } = parameters;
    requirePositiveInteger(maxQueueSize, 'maxQueueSize');
    requirePositiveFinite(leakRatePerSecond, 'leakRatePerSecond');
    const spacingMs = 1000 / leakRatePerSecond;
    if (!Number.isFinite(spacingMs) || spacingMs <= 0) {
      throw new RangeError('leakRatePerSecond must produce a positive finite service interval');
    }
    super('leaky-bucket', { maxQueueSize, leakRatePerSecond });
    this.spacingMs = spacingMs;
    this.completions = [];
    this.firstOutstanding = 0;
  }

  decide(timestampMs) {
    let firstOutstanding = this.firstOutstanding;
    while (firstOutstanding < this.completions.length && this.completions[firstOutstanding] <= timestampMs) {
      firstOutstanding += 1;
    }

    const depth = this.completions.length - firstOutstanding;
    if (depth >= this.parameters.maxQueueSize) {
      this.firstOutstanding = trimPrefix(this.completions, firstOutstanding);
      return {
        accepted: false,
        reason: 'queue-full',
        queueDepth: depth,
        remainingSlots: 0,
        estimatedCompletionTimeMs: null,
        nextCompletionTimeMs: this.completions[this.firstOutstanding],
      };
    }

    const predecessorCompletion = depth === 0
      ? timestampMs
      : this.completions[this.completions.length - 1];
    const estimatedCompletionTimeMs = predecessorCompletion + this.spacingMs;
    if (!Number.isFinite(estimatedCompletionTimeMs) || estimatedCompletionTimeMs <= predecessorCompletion) {
      throw new RangeError('Request completion timestamp cannot be represented as a later finite time');
    }

    this.firstOutstanding = trimPrefix(this.completions, firstOutstanding);
    this.completions.push(estimatedCompletionTimeMs);
    return {
      accepted: true,
      reason: 'accepted',
      queueDepth: depth + 1,
      remainingSlots: this.parameters.maxQueueSize - depth - 1,
      estimatedCompletionTimeMs,
      nextCompletionTimeMs: this.completions[this.firstOutstanding],
    };
  }
}
