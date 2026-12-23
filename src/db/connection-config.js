import { isIP } from 'node:net';
import { DatabaseConfigurationError } from './errors.js';

export const DATABASE_LIMITS = Object.freeze({
  poolSize: 5,
  hostedPoolSize: 1,
  connectSeconds: 2,
  poolWaitSeconds: 2,
  statementMs: 5_000,
  querySeconds: 6,
});

export function databaseUrl(value, { nodeEnv, accessMode }) {
  if (typeof value !== 'string' || value.length === 0) throw new DatabaseConfigurationError('DATABASE_URL is required');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new DatabaseConfigurationError('DATABASE_URL must be a valid PostgreSQL connection URL');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new DatabaseConfigurationError('DATABASE_URL must use the PostgreSQL protocol');
  }
  if (!url.hostname || url.searchParams.has('host') || url.searchParams.has('hostaddr')) {
    throw new DatabaseConfigurationError('DATABASE_URL must specify its host in the URL authority without a host override');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const local = host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  const sslModes = url.searchParams.getAll('sslmode');
  const verified = sslModes.length === 1 && sslModes[0] === 'verify-full';
  if (sslModes.length > 1 || ((accessMode === 'hosted' || (nodeEnv === 'production' && !local)) && !verified)) {
    throw new DatabaseConfigurationError('DATABASE_URL must include exactly one sslmode=verify-full for hosted or remote production connections');
  }
  if (verified && url.searchParams.has('ssl')) throw new DatabaseConfigurationError('DATABASE_URL must not override verifying TLS with the ssl parameter');
  return { url, host, verified };
}
