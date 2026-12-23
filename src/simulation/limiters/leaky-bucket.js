import { BaseLimiter } from './base-limiter.js';
import {
  assertConfigObject,
  assertPositiveFinite,
  assertPositiveInteger,
  compactConsumedPrefix,
} from './validation.js';

export class LeakyBucketLimiter extends BaseLimiter {
  constructor(parameters = {}) {
    assertConfigObject(parameters);
    const { maxQueueSize, leakRatePerSecond } = parameters;
    assertPositiveInteger(maxQueueSize, 'maxQueueSize');
    assertPositiveFinite(leakRatePerSecond, 'leakRatePerSecond');
    const serviceIntervalMs = 1000 / leakRatePerSecond;
    if (!Number.isFinite(serviceIntervalMs) || serviceIntervalMs <= 0) {
      throw new RangeError('leakRatePerSecond must produce a positive finite service interval');
    }
    super('leaky-bucket', { maxQueueSize, leakRatePerSecond });

    this.serviceIntervalMs = serviceIntervalMs;
    this.queueOriginMs = null;
    this.scheduledCount = 0;
    this.completionTimesMs = [];
    this.firstQueuedIndex = 0;
  }

  _evaluate(timestampMs) {
    let firstActiveIndex = this.firstQueuedIndex;
    while (
      firstActiveIndex < this.completionTimesMs.length
      && this.completionTimesMs[firstActiveIndex] <= timestampMs
    ) {
      firstActiveIndex += 1;
    }

    const queueDepth = this.completionTimesMs.length - firstActiveIndex;
    if (queueDepth >= this.parameters.maxQueueSize) {
      this.firstQueuedIndex = compactConsumedPrefix(this.completionTimesMs, firstActiveIndex);
      return {
        accepted: false,
        reason: 'queue-full',
        queueDepth,
        remainingSlots: 0,
        estimatedCompletionTimeMs: null,
        nextCompletionTimeMs: this.completionTimesMs[this.firstQueuedIndex],
      };
    }

    const lastCompletionMs = queueDepth === 0
      ? timestampMs
      : this.completionTimesMs[this.completionTimesMs.length - 1];
    const originMs = queueDepth === 0 ? timestampMs : this.queueOriginMs;
    const position = queueDepth === 0 ? 1 : this.scheduledCount + 1;
    const estimatedCompletionTimeMs = originMs + position * 1000 / this.parameters.leakRatePerSecond;
    if (!Number.isSafeInteger(position) || !Number.isFinite(estimatedCompletionTimeMs) || estimatedCompletionTimeMs <= lastCompletionMs) {
      throw new RangeError('Request completion timestamp cannot be represented as a later finite time');
    }

    this.firstQueuedIndex = compactConsumedPrefix(this.completionTimesMs, firstActiveIndex);
    this.queueOriginMs = originMs;
    this.scheduledCount = position;
    this.completionTimesMs.push(estimatedCompletionTimeMs);
    return {
      accepted: true,
      reason: 'accepted',
      queueDepth: queueDepth + 1,
      remainingSlots: this.parameters.maxQueueSize - queueDepth - 1,
      estimatedCompletionTimeMs,
      nextCompletionTimeMs: this.completionTimesMs[this.firstQueuedIndex],
    };
  }
}
