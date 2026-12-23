import { getPrismaClient } from './prisma.js';
import { pruneExpiredRecords } from './retention.js';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--apply')) {
  process.stderr.write('Usage: npm run retention:prune -- [--apply]\n');
  process.exitCode = 2;
} else {
  let prisma;
  try {
    const connectionString = process.env.RETENTION_DATABASE_URL;
    const accessMode = process.env.LIMITSCOPE_ACCESS_MODE;
    if (accessMode === 'hosted' && (!connectionString || connectionString === process.env.DATABASE_URL)) {
      throw new Error('A separate retention database credential is required');
    }
    prisma = getPrismaClient({ connectionString, accessMode });
    const result = await pruneExpiredRecords(prisma, { apply: args[0] === '--apply' });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stderr.write('Retention cleanup failed; check database connectivity and privileges\n');
    process.exitCode = 1;
  } finally {
    await prisma?.$disconnect().catch(() => {
      process.stderr.write('Retention database disconnect failed\n');
      process.exitCode = 1;
    });
  }
}
