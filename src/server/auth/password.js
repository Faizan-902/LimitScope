import { hash, verify } from '@node-rs/argon2';

const ARGON2_OPTIONS = Object.freeze({
  memoryCost: 19456, // 19 MiB
  timeCost: 2,
  parallelism: 1,
});

export function validatePassword(password) {
  if (typeof password !== 'string') {
    throw new TypeError('Password must be a string');
  }
  if (password.length < 8) {
    throw new RangeError('Password must be at least 8 characters long');
  }
  if (password.length > 128) {
    throw new RangeError('Password cannot exceed 128 characters');
  }
  if (password.includes('\0')) {
    throw new RangeError('Password cannot contain a NUL character');
  }
  if (password.trim().length === 0) {
    throw new RangeError('Password cannot be only whitespace');
  }
}

export async function hashPassword(password) {
  validatePassword(password);
  return await hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(passwordHash, password) {
  if (!passwordHash || typeof password !== 'string') {
    return false;
  }
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}
