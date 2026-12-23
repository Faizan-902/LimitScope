import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPool } from '../../src/db/pool.js';
import { getPrismaClient } from '../../src/db/prisma.js';
import { REQUIRED_PRISMA_MIGRATIONS } from '../../src/db/readiness.js';
import { requireTestDatabase } from './test-database.js';

export async function createIsolatedTestSchema(t) {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return null;
  const pool = createPool({ connectionString });
  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  let prisma;
  t.after(async () => {
    try {
      await prisma?.$disconnect();
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  });
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    // A migration can commit its own transaction. Pin the schema to this connection.
    await client.query(`SET search_path TO ${schema}`);
    for (const migration of REQUIRED_PRISMA_MIGRATIONS) {
      const sql = await readFile(new URL(`../../prisma/migrations/${migration}/migration.sql`, import.meta.url), 'utf8');
      await client.query(sql);
      const { rows } = await client.query('SELECT current_schema() AS name');
      if (rows[0].name !== schema) throw new Error(`Test schema changed while applying ${migration}`);
    }
  } finally {
    client.release(true);
  }
  const url = new URL(connectionString);
  url.searchParams.set('schema', schema);
  prisma = getPrismaClient({ connectionString: url.href, nodeEnv: 'test' });
  return prisma;
}
