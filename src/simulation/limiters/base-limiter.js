import { assertTimestamp } from './validation.js';

export class BaseLimiter {
  #lastTimestampMs = null;

  constructor(model, parameters) {
    this.model = model;
    this.parameters = Object.freeze({ ...parameters });
  }

  process(timestampMs) {
    assertTimestamp(timestampMs);
    if (this.#lastTimestampMs !== null && timestampMs < this.#lastTimestampMs) {
      throw new RangeError('Limiter timestamps cannot move backwards');
    }

    const outcome = this._evaluate(timestampMs);
    this.#lastTimestampMs = timestampMs;

    return {
      model: this.model,
      timestampMs,
      ...outcome,
    };
  }

  _evaluate() {
    throw new Error('Limiter subclasses must implement _evaluate(timestampMs)');
  }
}
