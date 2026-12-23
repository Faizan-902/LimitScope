import { PrismaClient } from '@prisma/client';
import { DatabaseConfigurationError } from './errors.js';
import { databaseUrl, DATABASE_LIMITS } from './connection-config.js';

const globalObj = typeof globalThis !== 'undefined' ? globalThis : global;

export function getPrismaClient({
  connectionString,
  nodeEnv = process.env.NODE_ENV ?? 'development',
  accessMode = process.env.LIMITSCOPE_ACCESS_MODE,
} = {}) {
  const { url, host, verified } = databaseUrl(connectionString ?? process.env.DATABASE_URL, { nodeEnv, accessMode });
  const poolerFlags = url.searchParams.getAll('pgbouncer');
  const pooled = poolerFlags.length === 1 && poolerFlags[0] === 'true';
  if (poolerFlags.length > 1 || (host.split('.')[0].endsWith('-pooler') && !pooled)) {
    throw new DatabaseConfigurationError('Pooled DATABASE_URL must specify pgbouncer=true once');
  }
  if (verified) {
    // Prisma 6 only recognizes prefer, disable and require. Explicit strict
    // certificate validation makes require match the configured verify-full.
    url.searchParams.set('sslmode', 'require');
    url.searchParams.set('sslaccept', 'strict');
  }
  url.searchParams.set('connection_limit', String(pooled || accessMode === 'hosted' ? DATABASE_LIMITS.hostedPoolSize : DATABASE_LIMITS.poolSize));
  url.searchParams.set('connect_timeout', String(DATABASE_LIMITS.connectSeconds));
  url.searchParams.set('pool_timeout', String(DATABASE_LIMITS.poolWaitSeconds));
  url.searchParams.set('socket_timeout', String(DATABASE_LIMITS.querySeconds));
  if (!pooled) {
    const options = url.searchParams.get('options') ?? '';
    url.searchParams.set('options', `${options} -c statement_timeout=${DATABASE_LIMITS.statementMs}`.trim());
  }

  const options = {
    datasources: { db: { url: url.href } },
    log: nodeEnv === 'development' ? ['warn', 'error'] : ['error'],
  };
  if (connectionString && connectionString !== process.env.DATABASE_URL) {
    return new PrismaClient(options);
  }
  globalObj._limitscopePrisma ??= new PrismaClient(options);
  return globalObj._limitscopePrisma;
}

export async function disconnectPrisma() {
  if (globalObj._limitscopePrisma) {
    await globalObj._limitscopePrisma.$disconnect().catch(() => {});
    globalObj._limitscopePrisma = null;
  }
}
