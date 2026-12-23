import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseCapacityError, DatabaseConfigurationError } from '../src/db/errors.js';
import { createPool } from '../src/db/pool.js';
import { createRepositories } from '../src/db/repositories.js';

test('production PostgreSQL connections require certificate-verifying TLS for remote hosts', () => {
  class FakePool {
    constructor(options) { this.options = options; }
    on() {}
  }
  assert.throws(() => createPool({
    connectionString: 'postgresql://app:placeholder@db.example.test/limitscope',
    nodeEnv: 'production',
    PoolClass: FakePool,
  }), DatabaseConfigurationError);
  const pool = createPool({
    connectionString: 'postgresql://app:placeholder@db.example.test/limitscope?sslmode=verify-full',
    nodeEnv: 'production',
    PoolClass: FakePool,
  });
  assert.equal(pool.options.max, 5);
  assert.equal(pool.options.connectionTimeoutMillis, 2_000);
});

test('hosted direct pg requires verifying TLS even in development and rejects alternate host parameters', () => {
  const configure = (connectionString) => createPool({ connectionString, nodeEnv: 'development', accessMode: 'hosted' });
  assert.throws(() => configure('postgresql://app@db.example.test/limitscope'), /sslmode=verify-full/);
  assert.throws(() => configure('postgresql://app@localhost/limitscope?sslmode=verify-full&host=db.example.test'), /host override/);
  assert.throws(() => configure('postgresql://app@db.example.test/limitscope?sslmode=verify-full&sslmode=disable'), /sslmode=verify-full/);
});

test('repository refuses a new row at its local storage cap without deleting existing data', async () => {
  const statements = [];
  const client = {
    async query(statement) {
      statements.push(statement);
      if (statement.startsWith('SELECT count(*)')) return { rows: [{ count: 1 }] };
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } };
  const repository = createRepositories(pool, { storageLimits: { simulation_runs: 1 } });
  await assert.rejects(repository.createSimulation({
    id: '00000000-0000-4000-8000-000000000001',
    userId: '00000000-0000-4000-8000-000000000002',
    model: 'fixed-window',
    parameters: { limit: 1, windowMs: 100 },
    trace: { observations: [] },
  }), DatabaseCapacityError);
  assert.ok(statements.includes('ROLLBACK'));
  assert.equal(statements.some((statement) => statement.startsWith('INSERT')), false);
  assert.equal(statements.some((statement) => statement.startsWith('DELETE')), false);
});

test('database pool errors never include credentials', async () => {
  let listener;
  class FakePool {
    constructor() {}
    on(_event, callback) { listener = callback; }
  }
  createPool({ connectionString: 'postgresql://user:private-value@127.0.0.1:5432/db', PoolClass: FakePool });
  let message = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { message += chunk; return true; };
  try {
    listener(new Error('private-value password in driver details'));
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(message, 'PostgreSQL idle-client error\n');
});
