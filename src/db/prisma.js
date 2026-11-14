import { PrismaClient } from '@prisma/client';
import { DatabaseConfigurationError } from './errors.js';

const globalObj = typeof globalThis !== 'undefined' ? globalThis : global;

export function getPrismaClient({ connectionString, nodeEnv = process.env.NODE_ENV ?? 'development' } = {}) {
  const url = connectionString ?? process.env.DATABASE_URL;
  if (!url) {
    throw new DatabaseConfigurationError('DATABASE_URL is required to construct a database client');
  }

  if (nodeEnv === 'production') {
    try {
      const parsed = new URL(url);
      const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
      if (!isLoopback) {
        const sslmode = parsed.searchParams.get('sslmode');
        if (sslmode !== 'verify-full' && sslmode !== 'require') {
          throw new DatabaseConfigurationError('Production PostgreSQL connections to remote hosts must specify sslmode=require or sslmode=verify-full');
        }
      }
    } catch (error) {
      if (error instanceof DatabaseConfigurationError) throw error;
      throw new DatabaseConfigurationError('Invalid database connection URL');
    }
  }

  // If a custom connection string different from default DATABASE_URL is explicitly requested, return a separate instance
  if (connectionString && connectionString !== process.env.DATABASE_URL) {
    return new PrismaClient({
      datasources: {
        db: { url },
      },
      log: nodeEnv === 'development' ? ['warn', 'error'] : ['error'],
    });
  }

  if (!globalObj._limitscopePrisma) {
    globalObj._limitscopePrisma = new PrismaClient({
      datasources: {
        db: { url },
      },
      log: nodeEnv === 'development' ? ['warn', 'error'] : ['error'],
    });
  }

  return globalObj._limitscopePrisma;
}

export async function disconnectPrisma() {
  if (globalObj._limitscopePrisma) {
    await globalObj._limitscopePrisma.$disconnect().catch(() => {});
    globalObj._limitscopePrisma = null;
  }
}
