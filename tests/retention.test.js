import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { pruneExpiredRecords } from '../src/db/retention.js';
import { createRetentionHandler, RETENTION_PATH } from '../src/server/retention-handler.js';
import apiHandler from '../api/index.js';
import { createIsolatedTestSchema } from './support/isolated-test-schema.js';

test('retention options reject unbounded or invalid cleanup requests', async () => {
  for (const options of [{ batchSize: 0 }, { batchSize: 1001 }, { maxBatches: 0 }, { maxBatches: 101 }, { now: new Date('invalid') }, { apply: 'yes' }]) {
    await assert.rejects(pruneExpiredRecords({}, options), TypeError);
  }
});

test('retention unit test: protects concurrency leases and performs batched deletion', async () => {
  const whereFiltersCaptured = {};
  const deletedBatches = [];
  let findManyCalled = 0;

  let sessionRows = [{ id: 's1' }, { id: 's2' }];
  let budgetRows = [{ id: 'b1' }];

  const mockPrisma = {
    session: {
      async count({ where }) { whereFiltersCaptured.session = where; return sessionRows.length; },
      async findMany({ take }) {
        findManyCalled += 1;
        return sessionRows.slice(0, take);
      },
      async deleteMany({ where }) {
        deletedBatches.push({ model: 'session', where });
        const idsToDelete = new Set(where.AND[1].id.in);
        const count = sessionRows.filter((r) => idsToDelete.has(r.id)).length;
        sessionRows = sessionRows.filter((r) => !idsToDelete.has(r.id));
        return { count };
      },
    },
    verificationToken: {
      async count({ where }) { whereFiltersCaptured.verificationToken = where; return 0; },
      async findMany() { return []; },
      async deleteMany() { return { count: 0 }; },
    },
    passwordResetToken: {
      async count({ where }) { whereFiltersCaptured.passwordResetToken = where; return 0; },
      async findMany() { return []; },
      async deleteMany() { return { count: 0 }; },
    },
    auditEvent: {
      async findFirst() { return null; },
      async count({ where }) { whereFiltersCaptured.auditEvent = where; return 0; },
      async findMany() { return []; },
      async deleteMany() { return { count: 0 }; },
    },
    requestBudget: {
      async count({ where }) { whereFiltersCaptured.requestBudget = where; return budgetRows.length; },
      async findMany({ take }) {
        findManyCalled += 1;
        return budgetRows.slice(0, take);
      },
      async deleteMany({ where }) {
        deletedBatches.push({ model: 'requestBudget', where });
        const idsToDelete = new Set(where.AND[1].id.in);
        const count = budgetRows.filter((r) => idsToDelete.has(r.id)).length;
        budgetRows = budgetRows.filter((r) => !idsToDelete.has(r.id));
        return { count };
      },
    },
  };

  const now = new Date('2026-01-15T00:00:00.000Z');

  // 1. Dry run: apply = false
  const preview = await pruneExpiredRecords(mockPrisma, { now, apply: false });
  assert.equal(preview.applied, false);
  assert.equal(preview.eligible.session, 2);
  assert.equal(preview.eligible.requestBudget, 1);
  assert.equal(preview.deleted.session, 0);
  assert.equal(preview.deleted.requestBudget, 0);
  assert.equal(findManyCalled, 0, 'findMany must not be called during preview');
  assert.equal(deletedBatches.length, 0, 'deleteMany must not be called during preview');

  // Verify concurrency leases are strictly excluded
  assert.deepEqual(whereFiltersCaptured.requestBudget.scopeType, { not: 'concurrency_lease' });
  assert.deepEqual(whereFiltersCaptured.auditEvent, { createdAt: { lt: new Date('2025-10-17T00:00:00.000Z') } });

  // 2. Applied run: apply = true
  const applied = await pruneExpiredRecords(mockPrisma, { now, apply: true, batchSize: 2, maxBatches: 5 });
  assert.equal(applied.applied, true);
  assert.equal(applied.deleted.session, 2);
  assert.equal(applied.deleted.requestBudget, 1);
  assert.equal(applied.remaining.session, 0);
  assert.equal(applied.remaining.requestBudget, 0);
  assert.ok(deletedBatches.length >= 2);
});

test('the audit retention ceiling marks only rows older than the last retained record', async () => {
  const boundary = { id: randomUUID(), createdAt: new Date('2026-01-14T00:00:00Z') };
  let filter;
  const empty = { async count() { return 0; } };
  await pruneExpiredRecords({
    verificationToken: empty, passwordResetToken: empty, session: empty, requestBudget: empty,
    auditEvent: {
      async findFirst({ skip }) { assert.equal(skip, 1); return boundary; },
      async count({ where }) { filter = where; return 0; },
    },
  }, { now: new Date('2026-01-15T00:00:00Z'), maxAuditEvents: 2 });
  assert.deepEqual(filter, { OR: [
    { createdAt: { lt: new Date('2025-10-17T00:00:00Z') } },
    { createdAt: { lt: boundary.createdAt } },
    { createdAt: boundary.createdAt, id: { lt: boundary.id } },
  ] });
});

test('scheduled retention authenticates before work and awaits the cleanup result', async () => {
  const secret = randomUUID();
  const expected = { applied: true, deleted: { auditEvent: 1 } };
  let calls = 0;
  const handler = createRetentionHandler({
    environment: { CRON_SECRET: secret },
    async run() { calls += 1; return expected; },
  });
  const server = createServer(handler);
  const unconfigured = createServer(apiHandler);
  const listen = async (instance) => {
    await new Promise((resolve) => instance.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${instance.address().port}${RETENTION_PATH}`;
  };
  const close = (instance) => new Promise((resolve, reject) => instance.close((error) => error ? reject(error) : resolve()));
  const endpoint = await listen(server);
  const apiEndpoint = await listen(unconfigured);
  try {
    assert.equal((await fetch(apiEndpoint)).status, 401);
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: `Bearer ${secret}` } })).status, 405);
    assert.equal((await fetch(endpoint, { headers: { authorization: `Bearer ${randomUUID()}` } })).status, 401);
    assert.equal(calls, 0);
    const response = await fetch(endpoint, { headers: { authorization: `Bearer ${secret}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), expected);
    assert.equal(calls, 1);
  } finally {
    await Promise.all([close(server), close(unconfigured)]);
  }
});

test('retention prunes old audit and ephemeral rows in an isolated schema while preserving leases', async (t) => {
  const prisma = await createIsolatedTestSchema(t);
  if (!prisma) return;
  const userId = randomUUID();
  const old = new Date('2019-01-01T00:00:00.000Z');
  const recent = new Date('2021-01-01T00:00:00.000Z');
  const now = new Date('2020-01-01T00:00:00.000Z');
  const sessionIds = [randomUUID(), randomUUID()];
  const verificationIds = [randomUUID(), randomUUID()];
  const resetIds = [randomUUID(), randomUUID()];
  const auditIds = [randomUUID(), randomUUID(), randomUUID()];
  const budgetIds = [randomUUID(), randomUUID(), randomUUID()];
  await prisma.user.create({ data: { id: userId, email: `${userId}@example.test` } });
  for (const [index, id] of sessionIds.entries()) {
    await prisma.session.create({ data: { id, userId, sessionTokenHash: randomUUID(), expiresAt: index === 0 ? old : recent } });
  }
  for (const [index, id] of verificationIds.entries()) {
    await prisma.verificationToken.create({ data: { id, tokenHash: randomUUID(), email: `${id}@example.test`, expiresAt: index === 0 ? old : recent } });
  }
  for (const [index, id] of resetIds.entries()) {
    await prisma.passwordResetToken.create({ data: { id, tokenHash: randomUUID(), email: `${id}@example.test`, expiresAt: index === 0 ? old : recent } });
  }
  for (const [index, id] of budgetIds.entries()) {
    await prisma.requestBudget.create({ data: {
      id, scopeType: index === 2 ? 'concurrency_lease' : 'auth', scopeKey: id,
      windowType: index === 2 ? 'active_lease' : 'hour', windowStart: index === 1 ? recent : old, requestCount: 1,
      ownerToken: index === 2 ? randomUUID() : null,
    } });
  }
  for (const [index, id] of auditIds.entries()) {
    await prisma.auditEvent.create({ data: { id, action: 'retention.fixture', details: {}, createdAt: index === 2 ? recent : old } });
  }

  const preview = await pruneExpiredRecords(prisma, { now });
  assert.equal(preview.applied, false);
  for (const model of ['session', 'verificationToken', 'passwordResetToken', 'requestBudget']) {
    assert.ok(preview.eligible[model] >= 1);
    assert.equal(preview.deleted[model], 0);
  }
  assert.equal(await prisma.session.count({ where: { id: sessionIds[0] } }), 1);

  const applied = await pruneExpiredRecords(prisma, { now, apply: true, batchSize: 1, maxBatches: 2 });
  for (const model of ['session', 'verificationToken', 'passwordResetToken', 'requestBudget']) {
    assert.ok(applied.deleted[model] >= 1);
  }
  for (const [model, ids] of [['session', sessionIds], ['verificationToken', verificationIds], ['passwordResetToken', resetIds]]) {
    assert.equal(await prisma[model].count({ where: { id: ids[0] } }), 0);
    assert.equal(await prisma[model].count({ where: { id: ids[1] } }), 1);
  }
  assert.equal(await prisma.requestBudget.count({ where: { id: budgetIds[0] } }), 0);
  assert.equal(await prisma.requestBudget.count({ where: { id: budgetIds[1] } }), 1);
  assert.equal(await prisma.requestBudget.count({ where: { id: budgetIds[2] } }), 1);
  assert.equal(preview.eligible.auditEvent, 2);
  assert.equal(applied.deleted.auditEvent, 2);
  assert.deepEqual(await prisma.auditEvent.findMany({ select: { id: true } }), [{ id: auditIds[2] }]);
  await prisma.auditEvent.createMany({ data: [
    { id: '00000000-0000-4000-8000-000000000001', action: 'retention.ceiling', details: {}, createdAt: recent },
    { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', action: 'retention.ceiling', details: {}, createdAt: recent },
  ] });
  const capped = await pruneExpiredRecords(prisma, { now, apply: true, maxAuditEvents: 2 });
  assert.equal(capped.deleted.auditEvent, 1);
  assert.equal(await prisma.auditEvent.count(), 2);
  assert.equal(await prisma.auditEvent.count({ where: { id: '00000000-0000-4000-8000-000000000001' } }), 0);
});
