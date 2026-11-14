import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getTestDatabaseUrl,
  isTestDatabaseName,
  requireTestDatabase,
  validateTestDatabaseUrl,
} from './support/test-database.js';

test('test database guard: only clearly named test databases are accepted', () => {
  for (const name of ['limitscope_test', 'limitscope_test_phase2', 'test_limitscope', 'limitscope-ci-test']) {
    assert.equal(isTestDatabaseName(name), true, `${name} should be accepted`);
  }
  for (const name of ['limitscope', 'limitscope_dev', 'limitscope_production', 'postgres', '']) {
    assert.equal(isTestDatabaseName(name), false, `${name} should be rejected`);
  }
});

test('test database guard: validates protocol, name, and explicit allowlist', () => {
  assert.equal(
    validateTestDatabaseUrl('postgresql://postgres@127.0.0.1:55432/limitscope_test_phase2'),
    'postgresql://postgres@127.0.0.1:55432/limitscope_test_phase2',
  );
  assert.equal(
    validateTestDatabaseUrl('postgres://user:placeholder@db.example.test/limitscope_acceptance', {
      allowlist: ['limitscope_acceptance'],
    }),
    'postgres://user:placeholder@db.example.test/limitscope_acceptance',
  );

  assert.throws(() => validateTestDatabaseUrl(''), /LIMITSCOPE_TEST_DATABASE_URL/);
  assert.throws(() => validateTestDatabaseUrl('mysql://localhost/limitscope_test'), /PostgreSQL/);
  assert.throws(() => validateTestDatabaseUrl('not a url'), /valid PostgreSQL/);
  assert.throws(
    () => validateTestDatabaseUrl('postgresql://postgres@127.0.0.1:5432/limitscope_dev'),
    /Refusing to use database "limitscope_dev"/,
  );
  assert.throws(
    () => validateTestDatabaseUrl('postgresql://postgres@127.0.0.1:5432/limitscope_acceptance'),
    /Refusing to use database "limitscope_acceptance"/,
  );
});

test('test database guard: absent test URL skips instead of falling back to DATABASE_URL', (t) => {
  let skipped = false;
  const fakeTest = { skip(message) { skipped = true; assert.match(message, /LIMITSCOPE_TEST_DATABASE_URL/); } };
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const previousDirectUrl = process.env.DIRECT_URL;
  try {
    delete process.env.LIMITSCOPE_TEST_DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://postgres@127.0.0.1:5432/limitscope_dev';
    assert.equal(getTestDatabaseUrl(process.env), null);
    assert.equal(requireTestDatabase(fakeTest), null);
    assert.equal(skipped, true);
    assert.equal(process.env.DATABASE_URL, 'postgresql://postgres@127.0.0.1:5432/limitscope_dev');
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousDirectUrl === undefined) delete process.env.DIRECT_URL;
    else process.env.DIRECT_URL = previousDirectUrl;
  }
  assert.equal(typeof t.skip, 'function');
});

test('test database guard: explicit test URL is installed for Prisma without using the development URL', () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const previousDirectUrl = process.env.DIRECT_URL;
  const previousTestUrl = process.env.LIMITSCOPE_TEST_DATABASE_URL;
  const url = 'postgresql://postgres@127.0.0.1:55432/limitscope_test_phase2';
  try {
    process.env.DATABASE_URL = 'postgresql://postgres@127.0.0.1:5432/limitscope_dev';
    process.env.LIMITSCOPE_TEST_DATABASE_URL = url;
    assert.equal(requireTestDatabase({ skip() {} }), url);
    assert.equal(process.env.DATABASE_URL, url);
    assert.equal(process.env.DIRECT_URL, url);
  } finally {
    for (const [key, value] of [
      ['DATABASE_URL', previousDatabaseUrl],
      ['DIRECT_URL', previousDirectUrl],
      ['LIMITSCOPE_TEST_DATABASE_URL', previousTestUrl],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
