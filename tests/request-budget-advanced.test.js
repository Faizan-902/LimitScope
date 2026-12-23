import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  getHourWindowStart,
  getDayWindowStart,
  reserveOutboundBudget,
  acquireOutboundSlot,
  getOutboundConcurrencyState,
  resetOutboundConcurrencyState,
} from '../src/server/inspection/budget-guard.js';
import { ApiError } from '../src/server/errors.js';
import { getPrismaClient, disconnectPrisma } from '../src/db/prisma.js';
import { createRepositories } from '../src/db/repositories.js';
import { requireTestDatabase } from './support/test-database.js';
import { createSharedRateLimitStore } from '../src/server/auth/rate-limit-store.js';

test('Budget Windows: Exact hourly and daily boundary calculations', () => {
  // 1. Hourly boundaries
  const timeA = new Date('2026-10-21T14:15:30.500Z');
  const timeB = new Date('2026-10-21T14:59:59.999Z');
  const timeNextHour = new Date('2026-10-21T15:00:00.000Z');

  const hourA = getHourWindowStart(timeA);
  const hourB = getHourWindowStart(timeB);
  const hourNext = getHourWindowStart(timeNextHour);

  assert.equal(hourA.toISOString(), '2026-10-21T14:00:00.000Z');
  assert.equal(hourB.toISOString(), '2026-10-21T14:00:00.000Z');
  assert.equal(hourNext.toISOString(), '2026-10-21T15:00:00.000Z');
  assert.equal(hourA.getTime(), hourB.getTime());
  assert.notEqual(hourA.getTime(), hourNext.getTime());

  // 2. Daily boundaries
  const dayA = getDayWindowStart(timeA);
  const dayB = getDayWindowStart(new Date('2026-10-21T23:59:59.999Z'));
  const dayNext = getDayWindowStart(new Date('2026-10-22T00:00:00.000Z'));

  assert.equal(dayA.toISOString(), '2026-10-21T00:00:00.000Z');
  assert.equal(dayB.toISOString(), '2026-10-21T00:00:00.000Z');
  assert.equal(dayNext.toISOString(), '2026-10-22T00:00:00.000Z');
  assert.equal(dayA.getTime(), dayB.getTime());
  assert.notEqual(dayA.getTime(), dayNext.getTime());
});

test('shared API rate limit counters persist across PostgreSQL-backed instances', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const key = `api:general:${randomUUID()}`;
  const first = createSharedRateLimitStore({ repository, scopeType: 'api_rate_limit' });
  const second = createSharedRateLimitStore({ repository, scopeType: 'api_rate_limit' });
  try {
    assert.equal((await first.consume(key, { limit: 1, windowMs: 60_000 })).allowed, true);
    const denied = await second.consume(key, { limit: 1, windowMs: 60_000 });
    assert.equal(denied.allowed, false);
    assert.equal(denied.remaining, 0);
  } finally {
    await prisma.requestBudget.deleteMany({ where: { scopeType: 'api_rate_limit', scopeKey: key } });
  }
});

test('Concurrency Guard: Global concurrency 1, observation runs 1, and queue overflow rejection', async () => {
  resetOutboundConcurrencyState();
  assert.deepEqual(getOutboundConcurrencyState(), {
    activeOutboundJobs: 0,
    activeObservationRuns: 0,
    queuedJobs: 0,
  });

  // 1. Acquire primary outbound slot
  const releaseSlot1 = await acquireOutboundSlot();
  assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 1);
  assert.equal(getOutboundConcurrencyState().queuedJobs, 0);

  // 2. Queue job 2 (queue size: 1)
  let slot2Acquired = false;
  const promiseSlot2 = acquireOutboundSlot().then((release) => {
    slot2Acquired = true;
    return release;
  });

  // Give a brief tick to allow promiseSlot2 to reach queue wait
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getOutboundConcurrencyState().queuedJobs, 1);
  assert.equal(slot2Acquired, false);

  // 3. Queue job 3 (queue size: 2 - at maximum)
  let slot3Acquired = false;
  const promiseSlot3 = acquireOutboundSlot().then((release) => {
    slot3Acquired = true;
    return release;
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getOutboundConcurrencyState().queuedJobs, 2);
  assert.equal(slot3Acquired, false);

  // 4. Queue overflow: 4th job must be immediately rejected with 429 CONCURRENCY_LIMIT_EXCEEDED
  await assert.rejects(
    acquireOutboundSlot(),
    (err) => err instanceof ApiError && err.status === 429 && err.code === 'CONCURRENCY_LIMIT_EXCEEDED',
  );

  // Queue remains bounded at 2
  assert.equal(getOutboundConcurrencyState().queuedJobs, 2);

  // 5. Release slot 1 -> slot 2 acquires
  await releaseSlot1();
  const releaseSlot2 = await promiseSlot2;
  assert.equal(slot2Acquired, true);
  assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 1);
  assert.equal(getOutboundConcurrencyState().queuedJobs, 1);

  // 6. Release slot 2 -> slot 3 acquires
  await releaseSlot2();
  const releaseSlot3 = await promiseSlot3;
  assert.equal(slot3Acquired, true);
  assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 1);
  assert.equal(getOutboundConcurrencyState().queuedJobs, 0);

  // 7. Release slot 3 -> idle
  await releaseSlot3();
  assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 0);
  assert.equal(getOutboundConcurrencyState().queuedJobs, 0);
});

test('Concurrency Guard: Queue wait timeout rejects after threshold', async () => {
  resetOutboundConcurrencyState();
  const releaseSlot1 = await acquireOutboundSlot();

  // Try acquiring with 50ms timeout while slot1 remains held
  await assert.rejects(
    acquireOutboundSlot({ timeoutMs: 50 }),
    (err) => err instanceof ApiError && err.status === 429 && err.code === 'QUEUE_TIMEOUT',
  );

  await releaseSlot1();
  assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 0);
});

test('local outbound slot remains exclusive while a durable lease is pending', async () => {
  resetOutboundConcurrencyState();
  let releaseLease;
  let leaseStarted;
  const pendingLease = new Promise((resolve) => { releaseLease = resolve; });
  const atLease = new Promise((resolve) => { leaseStarted = resolve; });
  let acquisitionCalls = 0;
  const repository = {
    async acquireConcurrencyLease() {
      acquisitionCalls += 1;
      leaseStarted();
      await pendingLease;
      return { allowed: true, ownerToken: `owner-${acquisitionCalls}` };
    },
    async releaseConcurrencyLease() {},
    async renewConcurrencyLease() { return true; },
  };
  const first = acquireOutboundSlot({ repository, ttlMs: 30000 });
  await atLease;
  const second = acquireOutboundSlot({ repository, ttlMs: 30000, timeoutMs: 1000 });
  try {
    assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 1);
    assert.equal(getOutboundConcurrencyState().queuedJobs, 1);
    assert.equal(acquisitionCalls, 1);
    releaseLease();
    const releaseFirst = await first;
    await releaseFirst();
    const releaseSecond = await second;
    assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 1);
    await releaseSecond();
    assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 0);
  } finally {
    releaseLease();
    await Promise.allSettled([first, second]);
    resetOutboundConcurrencyState();
  }
});

test('distributed slot renews long work and releases global lease when second acquisition fails', async () => {
  resetOutboundConcurrencyState();
  const held = new Map();
  let renewals = 0;
  const repository = {
    async acquireConcurrencyLease({ leaseKey }) {
      if (leaseKey === 'observation_run') throw new Error('database unavailable');
      held.set(leaseKey, 'owner');
      return { allowed: true, ownerToken: 'owner' };
    },
    async renewConcurrencyLease({ leaseKey, ownerToken }) {
      renewals += 1;
      return held.get(leaseKey) === ownerToken;
    },
    async releaseConcurrencyLease({ leaseKey, ownerToken }) {
      if (held.get(leaseKey) === ownerToken) held.delete(leaseKey);
    },
  };
  await assert.rejects(acquireOutboundSlot({ isObservationRun: true, repository, ttlMs: 60 }), /database unavailable/);
  assert.equal(held.size, 0);
  const release = await acquireOutboundSlot({ repository, ttlMs: 60 });
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.ok(renewals >= 1);
  await release.assertValid();
  await release();
  assert.equal(held.size, 0);
  assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 0);
});

test('Budget Accounting: In-memory simulation of batch atomicity, rollover, and profile duplication', async () => {
  // Lightweight mock database representing persistent table `request_budgets`
  const budgetTable = new Map();

  function makeKey(check) {
    return `${check.scopeType}:${check.scopeKey}:${check.windowType}:${check.windowStart.toISOString()}`;
  }

  const mockRepo = {
    async checkAndReserveBudgetBatch(checks, increment) {
      // 1. Verify bounds on all checks before updating
      for (const check of checks) {
        const key = makeKey(check);
        const current = budgetTable.get(key) ?? 0;
        if (current + increment > check.limit) {
          return {
            allowed: false,
            failedCheck: check,
            current,
            limit: check.limit,
          };
        }
      }

      // 2. All checks passed: atomically upsert all rows
      for (const check of checks) {
        const key = makeKey(check);
        const current = budgetTable.get(key) ?? 0;
        budgetTable.set(key, current + increment);
      }

      return { allowed: true };
    },
  };

  const profileA = 'profile-a-1111';
  const profileB = 'profile-b-2222';
  const sharedHost = 'API.Gateway.Test:443'; // Normalized to api.gateway.test:443
  const now = new Date('2026-10-21T10:15:00.000Z');

  // 1. Profile A reserves 20 requests
  const res1 = await reserveOutboundBudget(mockRepo, {
    profileId: profileA,
    userId: profileA,
    host: sharedHost,
    count: 20,
    now,
  });
  assert.equal(res1.success, true);

  // 2. Profile Duplication: Profile B tries to reserve 15 for the same host
  // Host limit is 30/hr. 20 + 15 = 35 > 30 -> Rejected!
  await assert.rejects(
    reserveOutboundBudget(mockRepo, {
      profileId: profileB,
      userId: profileB,
      host: 'api.gateway.test:443', // lowercase variant
      count: 15,
      now,
    }),
    /Outbound request quota exhausted for target host api.gateway.test:443 \(20\/30 in current hour\)/,
  );

  // 3. Atomicity check: because Profile B's reservation failed on host limit,
  // Profile B's profile counter was NOT incremented!
  const hourStart = getHourWindowStart(now);
  const profileBKey = `profile:${profileB}:hour:${hourStart.toISOString()}`;
  assert.equal(budgetTable.get(profileBKey), undefined);

  // 4. Profile B can still reserve 10 (which brings host exactly to 30)
  const res2 = await reserveOutboundBudget(mockRepo, {
    profileId: profileB,
    userId: profileB,
    host: sharedHost,
    count: 10,
    now,
  });
  assert.equal(res2.success, true);
  assert.equal(budgetTable.get(profileBKey), 10);

  // Host is now at 30/30. Any further request in hour 10 is rejected
  await assert.rejects(
    reserveOutboundBudget(mockRepo, {
      profileId: profileA,
      userId: profileA,
      host: sharedHost,
      count: 1,
      now,
    }),
    /Outbound request quota exhausted for target host api.gateway.test:443 \(30\/30 in current hour\)/,
  );

  // 5. Hourly Rollover: At hour 11 (same day), hourly quota resets
  const nextHour = new Date('2026-10-21T11:05:00.000Z');
  const res3 = await reserveOutboundBudget(mockRepo, {
    profileId: profileA,
    userId: profileA,
    host: sharedHost,
    count: 5,
    now: nextHour,
  });
  assert.equal(res3.success, true);

  // 6. Fail-closed on Database Failure
  const failingRepo = {
    async checkAndReserveBudgetBatch() {
      throw new Error('PostgreSQL connection dropped');
    },
  };
  await assert.rejects(
    reserveOutboundBudget(failingRepo, {
      profileId: profileA,
      userId: profileA,
      host: sharedHost,
      count: 1,
      now,
    }),
    /PostgreSQL connection dropped/,
  );
});

test('outbound quota refuses repositories without atomic batch reservations', async () => {
  let partialWrites = 0;
  const repository = {
    async checkAndReserveBudget() {
      partialWrites += 1;
      return { allowed: true };
    },
  };
  await assert.rejects(
    reserveOutboundBudget(repository, { profileId: 'profile-1', userId: 'account-1', host: 'example.test', count: 1 }),
    { code: 'BUDGET_STORE_UNAVAILABLE', status: 503 },
  );
  assert.equal(partialWrites, 0);
});

test('outbound budget checks account windows in the same atomic reservation', async () => {
  let checked;
  const repository = {
    async checkAndReserveBudgetBatch(checks, count) {
      checked = checks.filter((check) => check.scopeType === 'user');
      assert.equal(count, 20);
      return { allowed: true };
    },
  };
  await reserveOutboundBudget(repository, { userId: 'account-1', profileId: 'profile-1', host: 'example.test', count: 20 });
  assert.deepEqual(checked.map(({ scopeKey, windowType, limit }) => ({ scopeKey, windowType, limit })), [
    { scopeKey: 'account-1', windowType: 'hour', limit: 30 },
    { scopeKey: 'account-1', windowType: 'day', limit: 100 },
  ]);
});

test('outbound quota rejects invalid reservation counts before storage access', async () => {
  let called = false;
  const repository = { async checkAndReserveBudgetBatch() { called = true; return { allowed: true }; } };
  for (const count of [0, -1, 1.5, NaN, Infinity, 26, '1']) {
    await assert.rejects(
      reserveOutboundBudget(repository, { profileId: 'profile-1', userId: 'account-1', host: 'example.test', count }),
      { code: 'INVALID_BUDGET_COUNT', status: 422 },
    );
  }
  assert.equal(called, false);
});

test('Account budget persists across a restart and applies across profiles and hosts', async (t) => {
  if (!requireTestDatabase(t)) return;

  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const userId = randomUUID();
  const profiles = Array.from({ length: 3 }, () => randomUUID());
  const hosts = profiles.map((id) => `restart-test-${id}.example`);
  const testNow = new Date(1900000000000 + Math.floor(Math.random() * 10000000000));
  const reserve = (repo, index, count) => reserveOutboundBudget(repo, {
    profileId: profiles[index], userId, host: hosts[index], count, now: testNow,
  });

  try {
    // 1. Reserve 15 requests with repository instance 1
    const res1 = await reserve(repository, 0, 15);
    assert.equal(res1.success, true);

    // 2. Simulate process restart: create brand-new repository instance pointing to same database
    const restartedRepository = createRepositories(prisma);

    // 3. Reserving another 15 succeeds (reaches 30 limit)
    const res2 = await reserve(restartedRepository, 1, 15);
    assert.equal(res2.success, true);

    // 4. Exceeding 30 is rejected by the new instance because state persisted in PostgreSQL
    await assert.rejects(
      reserve(restartedRepository, 2, 1),
      /Outbound request quota exhausted for this account/,
    );
    assert.equal(await prisma.requestBudget.count({ where: { scopeType: 'profile', scopeKey: profiles[2] } }), 0);
  } finally {
    const hourStart = getHourWindowStart(testNow);
    const dayStart = getDayWindowStart(testNow);
    await prisma.requestBudget.deleteMany({
      where: {
        OR: [
          { scopeType: 'profile', scopeKey: { in: profiles } },
          { scopeType: 'host', scopeKey: { in: hosts } },
          { scopeType: 'user', scopeKey: userId },
          { scopeType: 'global', scopeKey: 'global', windowStart: { in: [hourStart, dayStart] } },
        ],
      },
    }).catch(() => {});
    await disconnectPrisma();
  }
});
