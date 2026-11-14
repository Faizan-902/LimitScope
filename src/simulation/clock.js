function assertTimestamp(value, name) {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite, non-negative number of milliseconds`);
  }
}

export class VirtualClock {
  #currentTimeMs;

  constructor(initialTimeMs = 0) {
    assertTimestamp(initialTimeMs, 'initialTimeMs');
    this.#currentTimeMs = initialTimeMs;
  }

  now() {
    return this.#currentTimeMs;
  }

  advanceBy(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new RangeError('durationMs must be a finite, non-negative number');
    }

    return this.advanceTo(this.#currentTimeMs + durationMs);
  }

  advanceTo(timestampMs) {
    assertTimestamp(timestampMs, 'timestampMs');
    if (timestampMs < this.#currentTimeMs) {
      throw new RangeError('Virtual time cannot move backwards');
    }

    this.#currentTimeMs = timestampMs;
    return this.#currentTimeMs;
  }
}
