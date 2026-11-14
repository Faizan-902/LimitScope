export function assertConfigObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Limiter configuration must be an object');
  }
}

export function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

export function assertPositiveFinite(value, name) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
}

export function assertTimestamp(value) {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError('timestampMs must be a finite, non-negative number');
  }
}

export function compactConsumedPrefix(items, startIndex) {
  if (startIndex >= 1024 && startIndex * 2 >= items.length) {
    items.splice(0, startIndex);
    return 0;
  }

  return startIndex;
}
