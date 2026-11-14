export function requireConfigObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Reference limiter configuration must be an object');
  }
}

export function requirePositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

export function requirePositiveFinite(value, name) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
}

export function requireTime(value) {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError('timestampMs must be a finite, non-negative number');
  }
}

export function trimPrefix(values, offset) {
  if (offset >= 1024 && offset * 2 >= values.length) {
    values.splice(0, offset);
    return 0;
  }
  return offset;
}
