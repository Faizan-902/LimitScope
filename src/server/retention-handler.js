import { getPrismaClient } from '../db/prisma.js';
import { createRepositories } from '../db/repositories.js';
import { pruneExpiredRecords } from '../db/retention.js';
import { safeCompare } from './auth/tokens.js';

export const RETENTION_PATH = '/api/internal/retention';

async function runScheduledRetention(environment) {
  const connectionString = environment.RETENTION_DATABASE_URL;
  if (!connectionString || connectionString === environment.DATABASE_URL) {
    throw new Error('A separate retention database credential is required');
  }
  const prisma = getPrismaClient({ connectionString, accessMode: 'hosted' });
  try {
    await createRepositories(prisma).checkReady();
    return await pruneExpiredRecords(prisma, { apply: true, batchSize: 500, maxBatches: 4 });
  } finally {
    await prisma.$disconnect();
  }
}

export function createRetentionHandler({ environment = process.env, run = runScheduledRetention } = {}) {
  return async (request, response) => {
    const send = (status, body) => {
      response.statusCode = status;
      response.end(JSON.stringify(body));
    };
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Cache-Control', 'no-store');
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      return send(405, { error: 'Method not allowed' });
    }
    const secret = environment.CRON_SECRET;
    if (typeof secret !== 'string' || secret.length < 32 || !safeCompare(request.headers?.authorization, `Bearer ${secret}`)) {
      return send(401, { error: 'Unauthorized' });
    }
    try {
      send(200, await run(environment));
    } catch {
      process.stderr.write('Scheduled retention failed\n');
      send(503, { error: 'Retention unavailable' });
    }
  };
}
