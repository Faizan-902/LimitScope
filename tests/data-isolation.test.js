import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashToken } from '../src/server/auth/tokens.js';

function createMultiUserFixture() {
  const tables = {
    profiles: new Map(),
    imports: new Map(),
    policies: new Map(),
    snapshots: new Map(),
    sessions: new Map(),
    users: new Map(),
  };

  const userAlice = { id: 'user-alice-0001', email: 'alice@example.test', emailVerified: true };
  const userBob = { id: 'user-bob-0002', email: 'bob@example.test', emailVerified: true };
  tables.users.set(userAlice.id, userAlice);
  tables.users.set(userBob.id, userBob);

  const aliceToken = 'alice-session-token-32-characters-long';
  const bobToken = 'bob-session-token-32-characters-long';
  const aliceHash = hashToken(aliceToken);
  const bobHash = hashToken(bobToken);

  tables.sessions.set(aliceHash, {
    id: 'session-alice',
    userId: userAlice.id,
    user: userAlice,
    sessionTokenHash: aliceHash,
    expiresAt: new Date(Date.now() + 86400000),
    createdAt: new Date(),
  });

  tables.sessions.set(bobHash, {
    id: 'session-bob',
    userId: userBob.id,
    user: userBob,
    sessionTokenHash: bobHash,
    expiresAt: new Date(Date.now() + 86400000),
    createdAt: new Date(),
  });

  const repository = {
    tables,
    userAlice,
    userBob,
    aliceToken,
    bobToken,
    async checkReady() { return true; },
    async findSessionByHash(hash) {
      return tables.sessions.get(hash) ?? null;
    },
    async createApiProfile(record) {
      const stored = {
        ...record,
        base_url: record.baseUrl,
        auth_ack: record.authAck,
        createdAt: new Date().toISOString(),
      };
      tables.profiles.set(record.id, stored);
      return stored;
    },
    async listApiProfiles({ userId } = {}) {
      const all = [...tables.profiles.values()];
      return userId ? all.filter((p) => p.userId === userId) : all;
    },
    async getApiProfile(id, { userId } = {}) {
      const p = tables.profiles.get(id);
      if (!p) return null;
      if (userId && p.userId !== userId) return null;
      return p;
    },
    async deleteApiProfile(id, { userId } = {}) {
      const p = tables.profiles.get(id);
      if (!p) return false;
      if (userId && p.userId !== userId) return false;
      tables.profiles.delete(id);
      return true;
    },
    async createObservationImport(record) {
      const stored = {
        id: record.id,
        profile_id: record.profileId,
        source_format: record.format,
        observation_count: record.records.length,
        created_at: new Date().toISOString(),
        trace: record.trace,
        records: record.records,
      };
      tables.imports.set(record.id, stored);
      return stored;
    },
    async getObservationImport(id) {
      return tables.imports.get(id) ?? null;
    },
    async listObservationImports(profileId) {
      return [...tables.imports.values()].filter((item) => item.profile_id === profileId);
    },
    async listInspectionSnapshots(profileId) {
      return [...tables.snapshots.values()].filter((s) => s.profileId === profileId);
    },
    async saveClientPolicy(policy) {
      tables.policies.set(policy.profileId, policy);
      return policy;
    },
    async getClientPolicy(profileId) {
      return tables.policies.get(profileId) ?? null;
    },
  };

  return repository;
}

async function withApi(options, run) {
  const server = createServer(createApp(options));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/api/v1`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

test('Two-User Data Isolation and IDOR Defense', async () => {
  const repository = createMultiUserFixture();
  const aliceHeaders = { authorization: `Bearer ${repository.aliceToken}` };
  const bobHeaders = { authorization: `Bearer ${repository.bobToken}` };

  await withApi({ repository }, async (base) => {
    // 1. Unauthenticated requests are rejected across all private endpoints with 401
    const testUUID = randomUUID();
    const unauthChecks = [
      fetch(`${base}/api-profiles`),
      fetch(`${base}/api-profiles`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Test' }) }),
      fetch(`${base}/api-profiles/${testUUID}`),
      fetch(`${base}/api-profiles/${testUUID}`, { method: 'DELETE' }),
      fetch(`${base}/api-profiles/${testUUID}/inspect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${base}/api-profiles/${testUUID}/observe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${base}/api-profiles/${testUUID}/inspections`),
      fetch(`${base}/api-profiles/${testUUID}/policy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${base}/api-profiles/${testUUID}/policy`),
      fetch(`${base}/api-profiles/${testUUID}/simulate-policy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${base}/api-profiles/compare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileIdA: testUUID, profileIdB: testUUID }) }),
      fetch(`${base}/api-profiles/${testUUID}/imports`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${base}/api-profiles/${testUUID}/import-preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      fetch(`${base}/observation-imports/${testUUID}`),
    ];

    for (const promise of unauthChecks) {
      const res = await promise;
      assert.equal(res.status, 401, `Expected 401 for unauthenticated request to ${res.url}`);
    }

    // 2. Public health routes succeed unauthenticated
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const readyRes = await fetch(`${base}/ready`);
    assert.equal(readyRes.status, 200);

    // 3. User Alice creates a private API Profile
    const aliceCreateRes = await fetch(`${base}/api-profiles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...aliceHeaders },
      body: JSON.stringify({
        name: "Alice's Private Payments API",
        baseUrl: 'https://api.alice-payments.test',
        notes: 'Confidential internal service',
        authAck: true,
      }),
    });
    assert.equal(aliceCreateRes.status, 201);
    const aliceProfile = await aliceCreateRes.json();
    assert.equal(aliceProfile.userId, repository.userAlice.id);

    // 4. Bob lists profiles: Alice's profile is NOT returned
    const bobListRes = await fetch(`${base}/api-profiles`, { headers: bobHeaders });
    assert.equal(bobListRes.status, 200);
    const bobList = await bobListRes.json();
    assert.equal(bobList.items.length, 0);

    // Alice lists profiles: Alice's profile IS returned
    const aliceListRes = await fetch(`${base}/api-profiles`, { headers: aliceHeaders });
    assert.equal(aliceListRes.status, 200);
    const aliceList = await aliceListRes.json();
    assert.equal(aliceList.items.length, 1);
    assert.equal(aliceList.items[0].id, aliceProfile.id);

    // 5. IDOR on GET /api-profiles/:id
    // Bob attempts to fetch Alice's profile by ID -> 404 (does not leak existence)
    const bobGetRes = await fetch(`${base}/api-profiles/${aliceProfile.id}`, { headers: bobHeaders });
    assert.equal(bobGetRes.status, 404);

    // Alice fetches her own profile -> 200
    const aliceGetRes = await fetch(`${base}/api-profiles/${aliceProfile.id}`, { headers: aliceHeaders });
    assert.equal(aliceGetRes.status, 200);

    // 6. IDOR on DELETE /api-profiles/:id
    // Bob attempts to delete Alice's profile -> 404
    const bobDeleteRes = await fetch(`${base}/api-profiles/${aliceProfile.id}`, {
      method: 'DELETE',
      headers: bobHeaders,
    });
    assert.equal(bobDeleteRes.status, 404);

    // Verify Alice's profile still exists
    assert.ok(repository.tables.profiles.has(aliceProfile.id));

    // 7. IDOR on inspection and observation operations
    // Bob attempts to inspect Alice's profile -> 404
    const bobInspectRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify({ authAck: true }),
    });
    assert.equal(bobInspectRes.status, 404);

    // Bob attempts to observe Alice's profile -> 404
    const bobObserveRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/observe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify({ authAck: true }),
    });
    assert.equal(bobObserveRes.status, 404);

    // Bob attempts to list Alice's inspections -> 404
    const bobInspectionsRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/inspections`, {
      headers: bobHeaders,
    });
    assert.equal(bobInspectionsRes.status, 404);

    // 8. IDOR on observation imports
    const samplePayload = {
      format: 'json',
      content: JSON.stringify([
        { timestamp: '2026-01-01T00:00:01Z', status: 200, 'ratelimit-remaining': '99' },
      ]),
    };

    // Bob attempts to import observations into Alice's profile -> 404
    const bobImportRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/imports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify(samplePayload),
    });
    assert.equal(bobImportRes.status, 404);

    // Bob attempts to preview import on Alice's profile -> 404
    const bobPreviewRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/import-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify(samplePayload),
    });
    assert.equal(bobPreviewRes.status, 404);

    // Alice imports observations legitimately -> 201
    const aliceImportRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/imports`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...aliceHeaders },
      body: JSON.stringify(samplePayload),
    });
    assert.equal(aliceImportRes.status, 201);
    const aliceImport = await aliceImportRes.json();

    // Bob attempts to retrieve Alice's import by ID -> 404
    const bobGetImportRes = await fetch(`${base}/observation-imports/${aliceImport.id}`, {
      headers: bobHeaders,
    });
    assert.equal(bobGetImportRes.status, 404);

    // Alice retrieves her import by ID -> 200
    const aliceGetImportRes = await fetch(`${base}/observation-imports/${aliceImport.id}`, {
      headers: aliceHeaders,
    });
    assert.equal(aliceGetImportRes.status, 200);

    // 9. IDOR on Client Policy Advisor and Simulator
    // Bob attempts to generate policy for Alice's profile -> 404
    const bobPolicyCreateRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify({}),
    });
    assert.equal(bobPolicyCreateRes.status, 404);

    // Alice generates policy for her profile -> 201
    const alicePolicyCreateRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...aliceHeaders },
      body: JSON.stringify({}),
    });
    assert.equal(alicePolicyCreateRes.status, 201);

    // Bob attempts to read Alice's policy -> 404
    const bobPolicyGetRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/policy`, {
      headers: bobHeaders,
    });
    assert.equal(bobPolicyGetRes.status, 404);

    // Bob attempts to simulate policy against Alice's profile -> 404
    const bobSimulateRes = await fetch(`${base}/api-profiles/${aliceProfile.id}/simulate-policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify({
        model: 'fixed-window',
        parameters: { limit: 10, windowMs: 1000 },
      }),
    });
    assert.equal(bobSimulateRes.status, 404);

    // 10. IDOR on API Comparison
    // Bob creates his own profiles (Bob Profile 1 and Bob Profile 2)
    const bobCreateRes1 = await fetch(`${base}/api-profiles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify({ name: "Bob's Service A", baseUrl: 'https://api.bob-a.test', authAck: true }),
    });
    assert.equal(bobCreateRes1.status, 201);
    const bobProfile1 = await bobCreateRes1.json();

    const bobCreateRes2 = await fetch(`${base}/api-profiles`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify({ name: "Bob's Service B", baseUrl: 'https://api.bob-b.test', authAck: true }),
    });
    assert.equal(bobCreateRes2.status, 201);
    const bobProfile2 = await bobCreateRes2.json();

    // Bob attempts to compare Alice's profile with Bob's profile -> 404
    const bobCompareCrossRes = await fetch(`${base}/api-profiles/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify({ profileIdA: aliceProfile.id, profileIdB: bobProfile1.id }),
    });
    assert.equal(bobCompareCrossRes.status, 404);

    // Bob compares two of his own profiles -> 200
    const bobCompareOwnRes = await fetch(`${base}/api-profiles/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bobHeaders },
      body: JSON.stringify({ profileIdA: bobProfile1.id, profileIdB: bobProfile2.id }),
    });
    assert.equal(bobCompareOwnRes.status, 200);
    const compareData = await bobCompareOwnRes.json();
    assert.equal(compareData.profileA.profile.name, "Bob's Service A");
    assert.equal(compareData.profileB.profile.name, "Bob's Service B");

    // 11. Alice deletes her own profile -> 200
    const aliceDeleteRes = await fetch(`${base}/api-profiles/${aliceProfile.id}`, {
      method: 'DELETE',
      headers: aliceHeaders,
    });
    assert.equal(aliceDeleteRes.status, 200);
    assert.equal(repository.tables.profiles.has(aliceProfile.id), false);
  });
});
