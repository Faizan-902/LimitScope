import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const ci = readFileSync('.github/workflows/ci.yml', 'utf8');

test('CI uses PostgreSQL 16 with both Prisma URLs and a dedicated test database', () => {
  assert.match(ci, /image: postgres:16/);
  assert.match(ci, /LIMITSCOPE_TEST_DATABASE_URL:/);
  assert.match(ci, /DATABASE_URL:.*limitscope_test/);
  assert.match(ci, /DIRECT_URL:.*limitscope_test/);
  assert.match(ci, /npx prisma migrate deploy/);
  assert.match(ci, /npx prisma migrate status/);
});

test('CI proves a fresh PostgreSQL database can deploy every Prisma migration', () => {
  assert.match(ci, /limitscope_ci_fresh/);
  assert.match(ci, /CREATE DATABASE limitscope_ci_fresh/);
  assert.match(ci, /DIRECT_URL=.*limitscope_ci_fresh/);
});

test('backup and restore clients come from the PostgreSQL service image, not the runner', () => {
  assert.match(ci, /docker exec[^\n]*job\.services\.postgres\.id[^\n]*\n\s+pg_dump/);
  assert.match(ci, /docker exec -i[^\n]*job\.services\.postgres\.id[^\n]*\n\s+pg_restore/);
  assert.match(ci, /--exit-on-error --no-owner/);
  assert.match(ci, /SELECT count\(\*\) FROM users WHERE email = 'recovery-marker@example\.test'/);
});
