import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { getPrismaClient } from '../src/db/prisma.js';
import { pruneExpiredRecords } from '../src/db/retention.js';
import { requireTestDatabase } from './support/test-database.js';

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

  // 2. Applied run: apply = true
  const applied = await pruneExpiredRecords(mockPrisma, { now, apply: true, batchSize: 2, maxBatches: 5 });
  assert.equal(applied.applied, true);
  assert.equal(applied.deleted.session, 2);
  assert.equal(applied.deleted.requestBudget, 1);
  assert.equal(applied.remaining.session, 0);
  assert.equal(applied.remaining.requestBudget, 0);
  assert.ok(deletedBatches.length >= 2);
});

test('retention previews and deletes only old ephemeral rows, preserving active leases', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const userId = randomUUID();
  const old = new Date('2019-01-01T00:00:00.000Z');
  const recent = new Date('2021-01-01T00:00:00.000Z');
  const now = new Date('2020-01-01T00:00:00.000Z');
  const sessionIds = [randomUUID(), randomUUID()];
  const verificationIds = [randomUUID(), randomUUID()];
  const resetIds = [randomUUID(), randomUUID()];
  const budgetIds = [randomUUID(), randomUUID(), randomUUID()];
  try {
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
  } finally {
    await prisma.session.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.verificationToken.deleteMany({ where: { id: { in: verificationIds } } });
    await prisma.passwordResetToken.deleteMany({ where: { id: { in: resetIds } } });
    await prisma.requestBudget.deleteMany({ where: { id: { in: budgetIds } } });
    await prisma.user.deleteMany({ where: { id: userId } });
  }
});
