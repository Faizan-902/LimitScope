import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { getPrismaClient, disconnectPrisma } from '../src/db/prisma.js';
import { createRepositories } from '../src/db/repositories.js';
import { DatabaseCapacityError } from '../src/db/errors.js';
import { requireTestDatabase } from './support/test-database.js';

test('Prisma repositories, models, relations, transactions and budget reservations', async (t) => {
  if (!requireTestDatabase(t)) return;

  const prisma = getPrismaClient();
  const repositories = createRepositories(prisma);

  const testEmail = `user-${randomUUID()}@example.test`;
  let createdUser;
  let profileId;

  try {
    // 1. Create User
    createdUser = await repositories.createUser({
      email: testEmail,
      passwordHash: '$argon2id$fakehash',
      emailVerified: true,
    });
    assert.equal(createdUser.email, testEmail);
    assert.equal(createdUser.emailVerified, true);

    // 2. Duplicate user email throws error
    await assert.rejects(
      repositories.createUser({ email: testEmail, passwordHash: 'hash' }),
      /Database operation failed/,
    );

    // 3. Create API Profile linked to User
    profileId = randomUUID();
    const profile = await repositories.createApiProfile({
      id: profileId,
      userId: createdUser.id,
      name: 'Prisma Test Profile',
      baseUrl: 'https://api.test.example',
      notes: 'Testing Prisma',
      authAck: true,
    });
    assert.equal(profile.id, profileId);
    assert.equal(profile.userId, createdUser.id);
    assert.equal(profile.auth_ack, true);

    // 4. Retrieve Profile by user
    const fetched = await repositories.getApiProfile(profileId, { userId: createdUser.id });
    assert.equal(fetched.name, 'Prisma Test Profile');

    // IDOR protection: other user cannot get it
    const otherUserFetched = await repositories.getApiProfile(profileId, { userId: randomUUID() });
    assert.equal(otherUserFetched, null);

    // 5. Create Inspection Snapshot
    const snapshotId = randomUUID();
    const snapshot = await repositories.createInspectionSnapshot({
      id: snapshotId,
      profileId,
      userId: createdUser.id,
      targetUrl: 'https://api.test.example/v1/data',
      httpStatus: 200,
      durationMs: 45,
      rateLimitHeaders: { 'ratelimit-remaining': '95' },
      rawHeaders: { 'x-powered-by': 'test' },
      extractedLimits: { limit: 100, remaining: 95 },
    });
    assert.equal(snapshot.id, snapshotId);
    assert.equal(snapshot.httpStatus, 200);

    const snapshots = await repositories.listInspectionSnapshots(profileId);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].id, snapshotId);

    // 6. Test Atomic Request Budget Accounting
    const windowStart = new Date('2026-10-21T00:00:00Z');
    const budget1 = await repositories.checkAndReserveBudget({
      scopeType: 'profile',
      scopeKey: profileId,
      windowType: 'hour',
      windowStart,
      limit: 5,
      increment: 3,
    });
    assert.equal(budget1.allowed, true);
    assert.equal(budget1.current, 3);
    assert.equal(budget1.remaining, 2);

    const budget2 = await repositories.checkAndReserveBudget({
      scopeType: 'profile',
      scopeKey: profileId,
      windowType: 'hour',
      windowStart,
      limit: 5,
      increment: 2,
    });
    assert.equal(budget2.allowed, true);
    assert.equal(budget2.current, 5);
    assert.equal(budget2.remaining, 0);

    // Exceeding limit fails safely
    const budget3 = await repositories.checkAndReserveBudget({
      scopeType: 'profile',
      scopeKey: profileId,
      windowType: 'hour',
      windowStart,
      limit: 5,
      increment: 1,
    });
    assert.equal(budget3.allowed, false);
    assert.equal(budget3.current, 5);
    assert.equal(budget3.remaining, 0);

    // 7. Test Sessions
    const sessionTokenHash = 'hash-' + randomUUID();
    const session = await repositories.createSession({
      sessionTokenHash,
      userId: createdUser.id,
      expiresAt: new Date(Date.now() + 3600000),
    });
    assert.equal(session.userId, createdUser.id);

    const foundSession = await repositories.findSessionByHash(sessionTokenHash);
    assert.equal(foundSession.userId, createdUser.id);
    assert.equal(foundSession.user.email, testEmail);

    await repositories.revokeSession(sessionTokenHash);
    const revoked = await repositories.findSessionByHash(sessionTokenHash);
    assert.ok(revoked.revokedAt !== null);

    // 8. Storage capacity enforcement
    const cappedRepo = createRepositories(prisma, { storageLimits: { api_profiles: 1 } });
    await assert.rejects(
      cappedRepo.createApiProfile({
        id: randomUUID(),
        name: 'Exceeding profile',
      }),
      DatabaseCapacityError,
    );

  } finally {
    // Cleanup only rows created by this test; the user delete cascades
    // profiles, snapshots, and sessions.
    if (profileId) {
      await prisma.requestBudget.deleteMany({ where: { scopeKey: profileId } }).catch(() => {});
      await prisma.apiProfile.deleteMany({ where: { id: profileId } }).catch(() => {});
    }
    if (createdUser?.id) {
      await prisma.user.delete({ where: { id: createdUser.id } }).catch(() => {});
    }
    await disconnectPrisma();
  }
});
