import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPool } from '../src/db/pool.js';
import { getPrismaClient } from '../src/db/prisma.js';
import { createRepositories } from '../src/db/repositories.js';
import { DatabaseOperationError } from '../src/db/errors.js';
import { requireTestDatabase } from './support/test-database.js';

const { Client } = pg;

function temporaryDatabaseName() {
  return `limitscope_test_readiness_${randomUUID().replaceAll('-', '')}`;
}

function withDatabase(url, databaseName) {
  const parsed = new URL(url);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

test('readiness: incomplete and fully migrated schemas are distinguished on PostgreSQL', async (t) => {
  const testUrl = requireTestDatabase(t);
  if (!testUrl) return;

  const adminUrl = new URL(testUrl);
  adminUrl.pathname = '/postgres';
  adminUrl.search = '';
  const admin = new Client({ connectionString: adminUrl.toString(), connectionTimeoutMillis: 3000 });
  const databaseName = temporaryDatabaseName();
  let pool;
  let prisma;

  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    const databaseUrl = withDatabase(testUrl, databaseName);
    pool = createPool({ connectionString: databaseUrl });
    prisma = getPrismaClient({ connectionString: databaseUrl, nodeEnv: 'test' });
    await pool.query(`
      CREATE TABLE _prisma_migrations (
        id TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        finished_at TIMESTAMPTZ,
        migration_name TEXT NOT NULL,
        logs TEXT,
        rolled_back_at TIMESTAMPTZ,
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        applied_steps_count INTEGER NOT NULL DEFAULT 0
      )
    `);
    await pool.query(
      `INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name)
       VALUES ('001', 'x', now(), '001_create_run_records'),
              ('002', 'x', now(), '002_api_observations')`,
    );

    await assert.rejects(createRepositories(pool).checkReady(), DatabaseOperationError);
    await assert.rejects(createRepositories(prisma).checkReady(), DatabaseOperationError);

    await pool.query(
      `INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name)
       VALUES ('003', 'x', now(), '003_auth_and_platform')`,
    );
    await assert.rejects(createRepositories(pool).checkReady(), DatabaseOperationError);
    await pool.query(
      `INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name)
       VALUES ('004', 'x', now(), '004_analysis_ownership')`,
    );
    await assert.rejects(createRepositories(pool).checkReady(), DatabaseOperationError);
    await pool.query(
      `INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name)
       VALUES ('005', 'x', now(), '005_session_activity')`,
    );
    await assert.rejects(createRepositories(pool).checkReady(), DatabaseOperationError);
    await pool.query(
      `INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name)
       VALUES ('006', 'x', now(), '006_lease_ownership')`,
    );
    await assert.rejects(createRepositories(pool).checkReady(), DatabaseOperationError);
    await assert.rejects(createRepositories(prisma).checkReady(), DatabaseOperationError);
    await pool.query(
      `INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name)
       VALUES ('007', 'x', now(), '007_schema_alignment')`,
    );
    assert.equal(await createRepositories(pool).checkReady(), true);
    assert.equal(await createRepositories(prisma).checkReady(), true);
  } finally {
    await prisma?.$disconnect().catch(() => {});
    await pool?.end().catch(() => {});
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`).catch(() => {});
      await admin.end().catch(() => {});
    }
  }
});
