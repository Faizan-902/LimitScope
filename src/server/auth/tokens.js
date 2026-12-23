import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

export function normalizeEmail(email) {
  if (typeof email !== 'string') {
    throw new TypeError('Email must be a string');
  }
  if ([...email].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
    throw new RangeError('Invalid email format');
  }
  const trimmed = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) || trimmed.length > 254) {
    throw new RangeError('Invalid email format');
  }
  return trimmed;
}

export function generateSecureToken() {
  return randomBytes(32).toString('hex');
}

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

// Constant-time comparison for short-lived OAuth values (state, nonce).
// Length is not secret: both values are generated with a fixed length.
export function safeCompare(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}
