import { requireTime } from './validation.js';

export class ReferenceLimiter {
  #lastTime = null;

  constructor(model, parameters) {
    this.model = model;
    this.parameters = Object.freeze({ ...parameters });
  }

  process(timestampMs) {
    requireTime(timestampMs);
    if (this.#lastTime !== null && timestampMs < this.#lastTime) {
      throw new RangeError('Reference limiter timestamps cannot move backwards');
    }

    const result = this.decide(timestampMs);
    this.#lastTime = timestampMs;
    return { model: this.model, timestampMs, ...result };
  }

  decide() {
    throw new Error('Reference limiter subclasses must implement decide(timestampMs)');
  }
}
