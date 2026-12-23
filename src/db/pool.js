import pg from 'pg';
import { databaseUrl, DATABASE_LIMITS } from './connection-config.js';

const { Pool } = pg;

export function createPool({ connectionString = process.env.DATABASE_URL, nodeEnv = process.env.NODE_ENV,
  accessMode = process.env.LIMITSCOPE_ACCESS_MODE, PoolClass = Pool } = {}) {
  const { url } = databaseUrl(connectionString, { nodeEnv, accessMode });
  for (const name of ['statement_timeout', 'query_timeout', 'connectionTimeoutMillis']) url.searchParams.delete(name);

  const pool = new PoolClass({
    connectionString: url.href,
    max: accessMode === 'hosted' ? DATABASE_LIMITS.hostedPoolSize : DATABASE_LIMITS.poolSize,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: DATABASE_LIMITS.connectSeconds * 1000,
    statement_timeout: DATABASE_LIMITS.statementMs,
    query_timeout: DATABASE_LIMITS.querySeconds * 1000,
  });
  pool.on('error', () => {
    // Keep credentials, connection strings, and server details out of logs.
    process.stderr.write('PostgreSQL idle-client error\n');
  });
  return pool;
}
