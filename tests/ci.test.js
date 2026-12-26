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
  assert.match(ci, /npx prisma migrate diff[\s\S]*--from-url '[^']*limitscope_ci_fresh'[\s\S]*--to-schema-datamodel prisma\/schema\.prisma --exit-code/);
});

test('CI generates Prisma explicitly and rejects skipped backend and integration tests', () => {
  const npmrc = readFileSync('.npmrc', 'utf8');
  assert.match(npmrc, /^ignore-scripts=true$/m);
  assert.match(ci, /npm ci\n\s+- run: npx prisma generate/);
  assert.match(ci, /npm test \| tee (\S+)\n\s+grep -qx '# skipped 0' \1/);
  assert.match(ci, /npm run test:integration \| tee (\S+)\n\s+grep -qx '# skipped 0' \1/);
  assert.match(ci, /- run: npm run test:e2e/);
});

test('backup and restore clients come from the PostgreSQL service image, not the runner', () => {
  assert.match(ci, /docker exec[^\n]*job\.services\.postgres\.id[^\n]*\n\s+pg_dump/);
  assert.match(ci, /docker exec -i[^\n]*job\.services\.postgres\.id[^\n]*\n\s+pg_restore/);
  assert.match(ci, /--exit-on-error --no-owner/);
  assert.match(ci, /SELECT count\(\*\) FROM users WHERE email = 'recovery-marker@example\.test'/);
});

test('CI pins actions and fetch-blob uses the native DOMException adapter', async () => {
  const refs = [...ci.matchAll(/uses: (actions\/[^@]+)@(\S+)/g)];
  assert.ok(refs.length >= 2);
  for (const [, , ref] of refs) assert.match(ref, /^[a-f0-9]{40}$/);
  const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.deepEqual(packages['node_modules/node-domexception'], { resolved: 'packages/native-domexception', link: true });
  assert.equal(packages['node_modules/fetch-blob/node_modules/node-domexception'], undefined);
  assert.equal((await import('../packages/native-domexception/index.cjs')).default, globalThis.DOMException);
  assert.equal((await import('node-domexception')).default, globalThis.DOMException);
  assert.equal(typeof (await import('fetch-blob/from.js')).blobFromSync, 'function');
});
