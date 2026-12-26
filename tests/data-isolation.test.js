import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../src/server/app.js';
import { hashToken } from '../src/server/auth/tokens.js';
import { buildObservableTrace } from '../src/simulation/observable-trace.js';
import { getPrismaClient, disconnectPrisma } from '../src/db/prisma.js';
import { createRepositories } from '../src/db/repositories.js';
import { requireTestDatabase } from './support/test-database.js';

function createMultiUserFixture() {
  const tables = {
    profiles: new Map(),
    imports: new Map(),
    policies: new Map(),
    snapshots: new Map(),
    sessions: new Map(),
    users: new Map(),
    inferences: new Map(),
    simulations: new Map(),
    experiments: new Map(),
    benchmarks: new Map(),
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
    async deleteObservationImport(id, profileId) {
      if (tables.imports.get(id)?.profile_id !== profileId) return false;
      return tables.imports.delete(id);
    },
    async createInference(record) {
      tables.inferences.set(record.id, { ...record, trace_hash: record.traceHash });
      return { id: record.id, createdAt: new Date() };
    },
    async getInference(id, userId) { const row = tables.inferences.get(id); return row?.userId === userId ? row : null; },
    async createSimulation(record) { tables.simulations.set(record.id, record); return { id: record.id }; },
    async getSimulation(id, userId) { const row = tables.simulations.get(id); return row?.userId === userId ? row : null; },
    async createExperiment(record) { tables.experiments.set(record.id, record); return { id: record.id }; },
    async getExperiment(id, userId) { const row = tables.experiments.get(id); return row?.userId === userId ? row : null; },
    async createBenchmark(record) { tables.benchmarks.set(record.id, record); return { id: record.id }; },
    async getBenchmark(id, userId) { const row = tables.benchmarks.get(id); return row?.userId === userId ? row : null; },
    async listBenchmarks(limit, userId) { return [...tables.benchmarks.values()].filter((row) => row.userId === userId).slice(0, limit); },
    async countObservationImports(profileId) { return (await this.listObservationImports(profileId)).length; },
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
    async deleteAnalysis(kind, id, userId) {
      const mapKey = kind === 'simulation' ? 'simulations' : kind === 'inference' ? 'inferences' : kind === 'experiment' ? 'experiments' : kind === 'benchmark' ? 'benchmarks' : null;
      if (!mapKey) return false;
      const row = tables[mapKey].get(id);
      if (!row || row.userId !== userId) return false;
      tables[mapKey].delete(id);
      return true;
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

test('policy evidence matches a PostgreSQL JSONB import after persistence', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const userId = randomUUID();
  const otherUserId = randomUUID();
  const token = randomUUID();
  const otherToken = randomUUID();
  let inferenceId;
  let profileId;
  try {
    await repository.createUser({ id: userId, email: `${userId}@example.test`, passwordHash: null });
    await repository.createSession({ id: randomUUID(), userId, sessionTokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60000) });
    await repository.createUser({ id: otherUserId, email: `${otherUserId}@example.test`, passwordHash: null });
    await repository.createSession({ id: randomUUID(), userId: otherUserId, sessionTokenHash: hashToken(otherToken), expiresAt: new Date(Date.now() + 60000) });
    await withApi({ repository, benchmarkRunner: () => ({ seed: 7, summary: { trialCount: 1 } }) }, async (base) => {
      const post = (path, body, bearer = token) => fetch(`${base}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: JSON.stringify(body),
      });
      const profile = await (await post('/api-profiles', { name: 'JSONB test' })).json();
      profileId = profile.id;
      const imported = await (await post(`/api-profiles/${profile.id}/imports`, {
        format: 'json', content: JSON.stringify([{ timestamp: 0, status: 200 }, { timestamp: 1, status: 429 }]),
      })).json();
      const inference = await (await post('/inference', {
        trace: buildObservableTrace(imported.trace), searchSpace: { 'fixed-window': { limit: [1], windowMs: [1000] } },
      })).json();
      inferenceId = inference.id;
      const response = await post(`/api-profiles/${profile.id}/policy`, { inferenceId, importId: imported.id });
      assert.equal(response.status, 201, JSON.stringify(await response.clone().json()));
      assert.equal((await response.json()).leadingModel, 'fixed-window');

      const simulation = await (await post('/simulations', {
        model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, workload: { type: 'burst' }, requestCount: 2, durationMs: 0,
      })).json();
      const experiment = await (await post('/experiments', {
        trace: buildObservableTrace(imported.trace), searchSpace: { 'fixed-window': { limit: [1], windowMs: [1000] } },
      })).json();
      const benchmark = await (await post('/benchmarks', {})).json();
      for (const [path, id] of [['simulations', simulation.id], ['inference', inference.id], ['experiments', experiment.id], ['benchmarks', benchmark.id]]) {
        assert.ok(id, `missing ${path} ID`);
        assert.equal((await fetch(`${base}/${path}/${id}`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
        assert.equal((await fetch(`${base}/${path}/${id}`, { headers: { authorization: `Bearer ${otherToken}` } })).status, 404);
      }
      assert.equal((await (await fetch(`${base}/benchmarks`, { headers: { authorization: `Bearer ${otherToken}` } })).json()).items.length, 0);
      const otherInference = await (await post('/inference', {
        trace: buildObservableTrace(imported.trace), searchSpace: { 'fixed-window': { limit: [1], windowMs: [1000] } },
      }, otherToken)).json();
      assert.equal((await post(`/api-profiles/${profile.id}/policy`, { inferenceId: otherInference.id, importId: imported.id })).status, 404);
      for (const [path, id] of [['simulations', simulation.id], ['inference', inference.id], ['experiments', experiment.id], ['benchmarks', benchmark.id]]) {
        assert.equal((await fetch(`${base}/${path}/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${otherToken}` } })).status, 404);
        assert.equal((await fetch(`${base}/${path}/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status, 204);
        assert.equal((await fetch(`${base}/${path}/${id}`, { headers: { authorization: `Bearer ${token}` } })).status, 404);
      }
    });
  } finally {
    if (inferenceId) await prisma.inferenceRun.deleteMany({ where: { id: inferenceId } });
    if (profileId) await prisma.apiProfile.deleteMany({ where: { id: profileId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.user.deleteMany({ where: { id: otherUserId } });
    await disconnectPrisma();
  }
});

test('Two-User Data Isolation and IDOR Defense', async () => {
  const repository = createMultiUserFixture();
  const aliceHeaders = { authorization: `Bearer ${repository.aliceToken}` };
  const bobHeaders = { authorization: `Bearer ${repository.bobToken}` };

  await withApi({ repository, requestGuardOptions: { expensive: { maxRequests: 50, windowMs: 60000 } } }, async (base) => {
    // 1. Unauthenticated requests are rejected across all private endpoints with 401
    const testUUID = randomUUID();
    const unauthChecks = [
      ...['simulations', 'inference', 'experiments', 'benchmarks'].flatMap((path) => [
        fetch(`${base}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
        fetch(`${base}/${path}/${testUUID}`),
      ]),
      fetch(`${base}/benchmarks`),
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
      fetch(`${base}/observation-imports/${testUUID}`, { method: 'DELETE' }),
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

    for (const body of [{}, { authAck: 1 }, { authAck: 'true' }]) {
      for (const operation of ['inspect', 'observe']) {
        const denied = await fetch(`${base}/api-profiles/${aliceProfile.id}/${operation}`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...aliceHeaders }, body: JSON.stringify(body),
        });
        assert.equal(denied.status, 400);
      }
    }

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

    const trace = buildObservableTrace(aliceImport.trace);
    const infer = await fetch(`${base}/inference`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...aliceHeaders },
      body: JSON.stringify({ trace, searchSpace: { 'fixed-window': { limit: [1], windowMs: [1000] } } }),
    });
    assert.equal(infer.status, 201);
    const inference = await infer.json();
    assert.equal((await fetch(`${base}/inference/${inference.id}`, { headers: aliceHeaders })).status, 200);
    assert.equal((await fetch(`${base}/inference/${inference.id}`, { headers: bobHeaders })).status, 404);
    const policyRequest = (profileId, headers, body) => fetch(`${base}/api-profiles/${profileId}/policy`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    const evidence = { inferenceId: inference.id, importId: aliceImport.id };
    const matchedPolicy = await policyRequest(aliceProfile.id, aliceHeaders, evidence);
    assert.equal(matchedPolicy.status, 201);
    assert.equal((await matchedPolicy.json()).leadingModel, 'fixed-window');
    assert.equal((await policyRequest(aliceProfile.id, bobHeaders, evidence)).status, 404);
    assert.equal((await policyRequest(aliceProfile.id, aliceHeaders, { inferenceResult: inference.result })).status, 422);
    assert.equal((await policyRequest(aliceProfile.id, aliceHeaders, { inferenceId: inference.id })).status, 422);

    const altered = structuredClone(trace);
    altered.observations[0].accepted = !altered.observations[0].accepted;
    const otherInference = await fetch(`${base}/inference`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...aliceHeaders },
      body: JSON.stringify({ trace: altered, searchSpace: { 'fixed-window': { limit: [1], windowMs: [1000] } } }),
    });
    const otherId = (await otherInference.json()).id;
    assert.equal((await policyRequest(aliceProfile.id, aliceHeaders, { inferenceId: otherId, importId: aliceImport.id })).status, 422);

    const bobCreate = await fetch(`${base}/api-profiles`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...bobHeaders }, body: JSON.stringify({ name: 'Bob API' }),
    });
    const bobProfile = await bobCreate.json();
    assert.equal((await policyRequest(bobProfile.id, bobHeaders, evidence)).status, 404);
    assert.equal((await fetch(`${base}/observation-imports/${aliceImport.id}`, { method: 'DELETE', headers: bobHeaders })).status, 404);
    assert.equal(repository.tables.imports.has(aliceImport.id), true);
    assert.equal((await fetch(`${base}/observation-imports/${aliceImport.id}`, { method: 'DELETE', headers: aliceHeaders })).status, 204);
    assert.equal((await fetch(`${base}/observation-imports/${aliceImport.id}`, { headers: aliceHeaders })).status, 404);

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

    // 12. Cross-user IDOR on simulations, experiments, benchmarks
    const simCreateRes = await fetch(`${base}/simulations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...aliceHeaders },
      body: JSON.stringify({
        model: 'fixed-window',
        parameters: { limit: 10, windowMs: 1000 },
        workload: { type: 'burst' },
        requestCount: 5,
        durationMs: 0,
      }),
    });
    assert.equal(simCreateRes.status, 201);
    const aliceSim = await simCreateRes.json();

    const expCreateRes = await fetch(`${base}/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...aliceHeaders },
      body: JSON.stringify({
        trace,
        searchSpace: { 'fixed-window': { limit: [1], windowMs: [1000] } },
      }),
    });
    assert.equal(expCreateRes.status, 201);
    const aliceExp = await expCreateRes.json();

    const benchCreateRes = await fetch(`${base}/benchmarks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...aliceHeaders },
      body: JSON.stringify({}),
    });
    assert.equal(benchCreateRes.status, 201);
    const aliceBench = await benchCreateRes.json();

    // Bob cannot read Alice's simulation, inference, experiment, or benchmark
    for (const [path, id] of [
      ['simulations', aliceSim.id],
      ['inference', inference.id],
      ['experiments', aliceExp.id],
      ['benchmarks', aliceBench.id],
    ]) {
      const bobGet = await fetch(`${base}/${path}/${id}`, { headers: bobHeaders });
      assert.equal(bobGet.status, 404, `Bob should get 404 on ${path}/${id}`);

      const aliceGet = await fetch(`${base}/${path}/${id}`, { headers: aliceHeaders });
      assert.equal(aliceGet.status, 200, `Alice should get 200 on ${path}/${id}`);

      const bobDel = await fetch(`${base}/${path}/${id}`, { method: 'DELETE', headers: bobHeaders });
      assert.equal(bobDel.status, 404, `Bob should get 404 deleting ${path}/${id}`);
    }

    // Benchmarks listing is scoped to current user
    const bobBenchList = await (await fetch(`${base}/benchmarks`, { headers: bobHeaders })).json();
    assert.equal(bobBenchList.items.length, 0);

    const aliceBenchList = await (await fetch(`${base}/benchmarks`, { headers: aliceHeaders })).json();
    assert.equal(aliceBenchList.items.length, 1);
    assert.equal(aliceBenchList.items[0].id, aliceBench.id);

    // Alice deletes her own simulation -> 204
    const aliceDelSim = await fetch(`${base}/simulations/${aliceSim.id}`, { method: 'DELETE', headers: aliceHeaders });
    assert.equal(aliceDelSim.status, 204);
    assert.equal((await fetch(`${base}/simulations/${aliceSim.id}`, { headers: aliceHeaders })).status, 404);
  });
});
