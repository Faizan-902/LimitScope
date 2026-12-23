import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUIRED_PRISMA_MIGRATIONS, assertRequiredMigrations } from '../src/db/readiness.js';
import { runMigrations } from '../src/db/migrate.js';

test('readiness requires every authoritative Prisma migration, including auth/platform', () => {
  assert.deepEqual(
    [...REQUIRED_PRISMA_MIGRATIONS],
    ['001_create_run_records', '002_api_observations', '003_auth_and_platform', '004_analysis_ownership', '005_session_activity', '006_lease_ownership', '007_schema_alignment'],
  );
  assert.doesNotThrow(() => assertRequiredMigrations([
    { migration_name: '001_create_run_records', finished_at: new Date(), rolled_back_at: null },
    { migration_name: '002_api_observations', finished_at: new Date(), rolled_back_at: null },
    { migration_name: '003_auth_and_platform', finished_at: new Date(), rolled_back_at: null },
    { migration_name: '004_analysis_ownership', finished_at: new Date(), rolled_back_at: null },
    { migration_name: '005_session_activity', finished_at: new Date(), rolled_back_at: null },
    { migration_name: '006_lease_ownership', finished_at: new Date(), rolled_back_at: null },
    { migration_name: '007_schema_alignment', finished_at: new Date(), rolled_back_at: null },
  ]));
  assert.throws(
    () => assertRequiredMigrations([
      { migration_name: '001_create_run_records', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '002_api_observations', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '003_auth_and_platform', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '004_analysis_ownership', finished_at: new Date(), rolled_back_at: null },
    ]),
    /005_session_activity/,
  );
  assert.throws(
    () => assertRequiredMigrations([
      { migration_name: '001_create_run_records', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '002_api_observations', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '003_auth_and_platform', finished_at: new Date(), rolled_back_at: null },
    ]),
    /004_analysis_ownership/,
  );
  assert.throws(
    () => assertRequiredMigrations([
      { migration_name: '001_create_run_records', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '002_api_observations', finished_at: new Date(), rolled_back_at: null },
    ]),
    /003_auth_and_platform/,
  );
  assert.throws(
    () => assertRequiredMigrations([
      { migration_name: '001_create_run_records', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '002_api_observations', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '003_auth_and_platform', finished_at: new Date(), rolled_back_at: new Date() },
    ]),
    /003_auth_and_platform/,
  );
  assert.throws(
    () => assertRequiredMigrations([
      { migration_name: '001_create_run_records', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '002_api_observations', finished_at: new Date(), rolled_back_at: null },
      { migration_name: '003_auth_and_platform', finished_at: null, rolled_back_at: null },
    ]),
    /003_auth_and_platform/,
  );
});

test('legacy SQL migration runner is retired and cannot modify a Prisma-managed database', async () => {
  let queries = 0;
  const fakePool = {
    async query() {
      queries += 1;
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      queries += 1;
      throw new Error('legacy runner must not connect');
    },
  };

  await assert.rejects(
    runMigrations(fakePool),
    /Prisma migrations are authoritative/,
  );
  assert.equal(queries, 0, 'the retired runner must not touch the database');
});
