import pg from 'pg';
import { isIP } from 'node:net';
import { DatabaseConfigurationError } from './errors.js';

const { Pool } = pg;

function isLocalDatabase(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === '' || host === 'localhost' || host.endsWith('.localhost') || host === '::1'
    || (isIP(host) === 4 && host.startsWith('127.'));
}

export function createPool({ connectionString = process.env.DATABASE_URL, nodeEnv = process.env.NODE_ENV, PoolClass = Pool } = {}) {
  if (typeof connectionString !== 'string' || connectionString.length === 0) {
    throw new DatabaseConfigurationError('DATABASE_URL is required');
  }
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new DatabaseConfigurationError('DATABASE_URL must be a valid PostgreSQL connection URL');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new DatabaseConfigurationError('DATABASE_URL must use the PostgreSQL protocol');
  }
  if (nodeEnv === 'production' && !isLocalDatabase(parsed.hostname)
    && parsed.searchParams.get('sslmode') !== 'verify-full') {
    throw new DatabaseConfigurationError('Production DATABASE_URL for a remote database must include sslmode=verify-full');
  }

  const pool = new PoolClass({
    connectionString,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 2_000,
    statement_timeout: 5_000,
    query_timeout: 6_000,
  });
  pool.on('error', () => {
    // Keep credentials, connection strings, and server details out of logs.
    process.stderr.write('PostgreSQL idle-client error\n');
  });
  return pool;
}
