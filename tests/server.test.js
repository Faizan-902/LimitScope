import { createRecorder } from '../src/client/public/limitscope-recorder.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApp } from '../src/server/app.js';
import { DatabaseCapacityError, DatabaseOperationError } from '../src/db/errors.js';
import { generateTrace } from '../src/simulation/index.js';
import { buildObservableTrace } from '../src/simulation/observable-trace.js';
import { IMPORT_LIMITS, normalizeImport } from '../src/server/observations.js';
import { createRequestGuards, resolveClientIp } from '../src/server/security.js';
import { createSharedRateLimitStore } from '../src/server/auth/rate-limit-store.js';

// Analysis routes are authenticated; these tests use a fixture identity unless
// they explicitly exercise authentication in the isolation suite.
const fetch = (url, options = {}) => {
  if (/\/api\/v1\/(simulations|inference|experiments|benchmarks)(?:[/?]|$)/.test(String(url))) {
    return globalThis.fetch(url, { ...options, headers: { authorization: 'Bearer mock-token', ...options.headers } });
  }
  return globalThis.fetch(url, options);
};

function fixtureRepository() {
  const tables = { simulations: new Map(), inferences: new Map(), experiments: new Map(), benchmarks: new Map(), profiles: new Map(), imports: new Map() };
  return {
    tables,
    async checkReady() { return true; },
    async findSessionByHash() {
      return {
        id: 'mock-session-id',
        userId: 'user-1',
        user: { id: 'user-1', email: 'operator@example.test', emailVerified: true },
        expiresAt: new Date(Date.now() + 86400000),
      };
    },
    async revokeSession() { return { count: 1 }; },
    async findUserByEmail() { return null; },
    async createSimulation(record) { tables.simulations.set(record.id, record); return { id: record.id, createdAt: '2026-01-01T00:00:00.000Z' }; },
    async getSimulation(id, userId) { const record = tables.simulations.get(id); return record?.userId === userId ? record : null; },
    async createInference(record) { tables.inferences.set(record.id, { ...record, trace_hash: record.traceHash }); return { id: record.id, createdAt: '2026-01-01T00:00:00.000Z' }; },
    async getInference(id, userId) { const record = tables.inferences.get(id); return record?.userId === userId ? record : null; },
    async createExperiment(record) { tables.experiments.set(record.id, record); return { id: record.id, createdAt: '2026-01-01T00:00:00.000Z' }; },
    async getExperiment(id, userId) { const record = tables.experiments.get(id); return record?.userId === userId ? record : null; },
    async createBenchmark(record) { tables.benchmarks.set(record.id, record); return { id: record.id, createdAt: '2026-01-01T00:00:00.000Z' }; },
    async listBenchmarks(limit, userId) { return [...tables.benchmarks.values()].filter((record) => record.userId === userId).slice(0, limit); },
    async getBenchmark(id, userId) { const record = tables.benchmarks.get(id); return record?.userId === userId ? record : null; },
    async createApiProfile(record) {
      const stored = { ...record, userId: record.userId ?? 'user-1' };
      tables.profiles.set(record.id, stored);
      return stored;
    },
    async listApiProfiles() { return [...tables.profiles.values()]; },
    async getApiProfile(id) { return tables.profiles.get(id) ?? null; },
    async createObservationImport(record) { tables.imports.set(record.id, { ...record, profile_id: record.profileId }); return { id: record.id, profile_id: record.profileId, source_format: record.format, observation_count: record.records.length, created_at: 'now' }; },
    async getObservationImport(id) { return tables.imports.get(id) ?? null; },
    async countObservationImports(profileId) { return (await this.listObservationImports(profileId)).length; },
    async listObservationImports(profileId) { return [...tables.imports.values()].filter((record) => record.profileId === profileId); },
  };
}

async function withApi(options, run) {
  const server = createServer(createApp(options));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/api/v1`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function jsonRequest(base, path, body, { raw = false, headers = {} } = {}) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: raw ? body : JSON.stringify(body),
  });
}

const simpleTrace = generateTrace({
  model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, workload: { type: 'burst' }, requestCount: 3, durationMs: 0,
});

test('API profiles import safe observations and never request the registered URL', async () => {
  const repository = fixtureRepository();
  const authHeaders = { authorization: 'Bearer mock-token' };
  await withApi({ repository }, async (base) => {
    // Unauthenticated access must be rejected with 401
    const unauth = await jsonRequest(base, '/api-profiles', { name: 'Unauthenticated API' });
    assert.equal(unauth.status, 401);

    const credentialUrl = await jsonRequest(base, '/api-profiles', { name: 'Unsafe metadata', baseUrl: 'https://api.example.test?api_key=secret' }, { headers: authHeaders });
    assert.equal(credentialUrl.status, 422);
    const credentialNotes = await jsonRequest(base, '/api-profiles', { name: 'Unsafe notes', notes: 'Bearer super-secret-token' }, { headers: authHeaders });
    assert.equal(credentialNotes.status, 422);
    const profileResponse = await jsonRequest(base, '/api-profiles', { name: 'Authorized test API', baseUrl: 'http://127.0.0.1:1/private', notes: 'metadata' }, { headers: authHeaders });
    assert.equal(profileResponse.status, 201);
    const profile = await profileResponse.json();
    const payload = { format: 'json', content: JSON.stringify([
      { timestamp: '2026-01-01T00:00:02Z', status: 429, authorization: 'Bearer secret', 'retry-after': '3', 'ratelimit-reset': 'Bearer should-not-be-retained' },
      { timestamp: '2026-01-01T00:00:01Z', status: 200, cookie: 'secret', 'ratelimit-remaining': '4' },
    ]) };
    const preview = await jsonRequest(base, `/api-profiles/${profile.id}/import-preview`, payload, { headers: authHeaders });
    assert.equal(preview.status, 200);
    const normalized = await preview.json();
    assert.deepEqual(normalized.trace.observations.map((item) => item.timestampMs), [0, 1000]);
    const importedResponse = await jsonRequest(base, `/api-profiles/${profile.id}/imports`, payload, { headers: authHeaders });
    assert.equal(importedResponse.status, 201);
    const imported = await importedResponse.json();
    assert.equal(imported.records[0].accepted, true);
    assert.deepEqual(imported.records[0].headers, { 'ratelimit-remaining': '4' });
    assert.deepEqual(imported.records[1].headers, { 'retry-after': '3' });
    assert.equal(JSON.stringify(imported).includes('Bearer secret'), false);
    assert.equal(imported.safety.registeredUrlContacted, false);
    const inference = await jsonRequest(base, '/inference', { trace: imported.trace, searchSpace: simpleSearch });
    assert.equal(inference.status, 201);
    const experiment = await jsonRequest(base, '/experiments', { trace: imported.trace, searchSpace: simpleSearch, options: { requestsPerSchedule: 3 } });
    assert.equal(experiment.status, 201);
  });
});

test('observation imports reject ambiguous status, unsafe timestamp formats, and oversized files', () => {
  assert.throws(() => normalizeImport('[{"timestamp":1,"status":500}]', { format: 'json', statusMapping: { accepted: [], rejected: [] } }), /needs an explicit/);
  assert.throws(() => normalizeImport('[{"timestamp":1,"status":200}]', { format: 'json', statusMapping: { accepted: [200], rejected: [200] } }), /non-overlapping/);
  assert.throws(() => normalizeImport('[{"timestamp":1,"accepted":true,"requestId":"Bearer secret"}]', { format: 'json' }), /credential-like/);
  assert.throws(() => normalizeImport('[{"timestamp":"2026-01-01 00:00:00","accepted":true}]', { format: 'json' }), /ISO 8601/);
  assert.throws(() => normalizeImport('x'.repeat(IMPORT_LIMITS.maxBytes + 1), { format: 'json' }), /exceeds/);
  for (const status of ['nope', '200.5', 'Infinity', 700, 0, '0xC8']) {
    assert.throws(
      () => normalizeImport(JSON.stringify([{ timestamp: 0, status, accepted: true }]), { format: 'json' }),
      /invalid HTTP status/,
      String(status),
    );
  }
  assert.equal(normalizeImport('[{"timestamp":0,"accepted":true}]', { format: 'json' }).records[0].status, null);
  assert.equal(normalizeImport('timestamp,status,accepted\n0, 200 ,true', { format: 'csv' }).records[0].status, 200);
});

test('observation normalization rejects unrepresentable timestamps and traces over one day', () => {
  for (const timestamps of [[1e308], [-1e308, 1e308], [0, 86_400_001]]) {
    const content = JSON.stringify(timestamps.map((value) => ({ timestamp: value, accepted: true })));
    assert.throws(() => normalizeImport(content, { format: 'json' }), /timestamp|duration/i);
  }
  assert.equal(normalizeImport('[{"timestamp":0,"accepted":true},{"timestamp":86400000,"accepted":false}]', { format: 'json' }).trace.metadata.durationMs, 86_400_000);
});

test('observation preview and persistence reject an invalid time span before storage', async () => {
  const repository = fixtureRepository();
  const headers = { authorization: 'Bearer mock-token' };
  await withApi({ repository }, async (base) => {
    const profileResponse = await jsonRequest(base, '/api-profiles', { name: 'Timestamp validation' }, { headers });
    assert.equal(profileResponse.status, 201);
    const { id } = await profileResponse.json();
    const payload = { format: 'json', content: '[{"timestamp":0,"accepted":true},{"timestamp":86400001,"accepted":false}]' };
    for (const route of ['import-preview', 'imports']) {
      const response = await jsonRequest(base, `/api-profiles/${id}/${route}`, payload, { headers });
      assert.equal(response.status, 422, route);
    }
    assert.equal(repository.tables.imports.size, 0);
  });
});

test('policy API rejects an inferred interval that cannot be represented safely', async () => {
  const repository = fixtureRepository();
  const headers = { authorization: 'Bearer mock-token' };
  await withApi({ repository }, async (base) => {
    const profile = await (await jsonRequest(base, '/api-profiles', { name: 'Tiny refill rate' }, { headers })).json();
    const imported = await (await jsonRequest(base, `/api-profiles/${profile.id}/imports`, {
      format: 'json', content: '[{"timestamp":0,"status":200},{"timestamp":1,"status":429}]',
    }, { headers })).json();
    const inference = await (await jsonRequest(base, '/inference', {
      trace: buildObservableTrace(imported.trace),
      searchSpace: { 'token-bucket': { capacity: [1], refillRatePerSecond: [1e-308] } },
    }, { headers })).json();
    const policy = await jsonRequest(base, `/api-profiles/${profile.id}/policy`, {
      inferenceId: inference.id, importId: imported.id,
    }, { headers });
    assert.equal(policy.status, 422);
    assert.match((await policy.json()).error.message, /pacing interval/);
  });
});

test('observation preview and persistence reject malformed statuses before storage', async () => {
  const repository = fixtureRepository();
  const headers = { authorization: 'Bearer mock-token' };
  await withApi({ repository }, async (base) => {
    const profileResponse = await jsonRequest(base, '/api-profiles', { name: 'Status validation' }, { headers });
    assert.equal(profileResponse.status, 201);
    const { id } = await profileResponse.json();
    const payload = { format: 'json', content: '[{"timestamp":0,"status":"nope","accepted":true}]' };
    for (const route of ['import-preview', 'imports']) {
      const response = await jsonRequest(base, `/api-profiles/${id}/${route}`, payload, { headers });
      assert.equal(response.status, 422, route);
    }
    assert.equal(repository.tables.imports.size, 0);
  });
});

test('CSV import supports mapped columns, repeated timestamps, and only approved headers', () => {
  const result = normalizeImport('when,code,ok,request_id,authorization,x-ratelimit-limit\n2026-02-01T00:00:01Z,429,,b,Bearer secret,8\n2026-02-01T00:00:01Z,,true,a,secret,9', {
    format: 'csv', mapping: { timestamp: 'when', status: 'code', accepted: 'ok', requestId: 'request_id' },
  });
  assert.deepEqual(result.trace.observations.map((row) => row.timestampMs), [0, 0]);
  assert.deepEqual(result.records.map((row) => row.requestId), ['b', 'a']);
  assert.deepEqual(result.records.map((row) => row.headers), [{ 'x-ratelimit-limit': '8' }, { 'x-ratelimit-limit': '9' }]);
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('CSV import rejects rows with hidden extra values', () => {
  assert.throws(
    () => normalizeImport('timestamp,status\n0,200,429', { format: 'csv' }),
    /more fields than headers/,
  );
  const quoted = normalizeImport('timestamp,status,requestId\n0,200,"alpha,beta"', { format: 'csv' });
  assert.equal(quoted.records[0].requestId, 'alpha,beta');
  const escapedQuote = normalizeImport('timestamp,status,requestId\n0,200,"alpha""beta"', { format: 'csv' });
  assert.equal(escapedQuote.records[0].requestId, 'alpha"beta');
  assert.throws(
    () => normalizeImport('timestamp,status,requestId\n0,200,"alpha"suffix', { format: 'csv' }),
    /invalid quotation/,
  );
  assert.throws(
    () => normalizeImport('timestamp,status,requestId\n0,200,alpha"beta"', { format: 'csv' }),
    /invalid quotation/,
  );
});

test('policy simulation API rejects invalid workload and pacing inputs', async () => {
  const repository = fixtureRepository();
  const headers = { authorization: 'Bearer mock-token' };
  await withApi({ repository }, async (base) => {
    const profileResponse = await jsonRequest(base, '/api-profiles', { name: 'Policy validation' }, { headers });
    assert.equal(profileResponse.status, 201);
    const { id } = await profileResponse.json();
    const valid = await jsonRequest(base, `/api-profiles/${id}/simulate-policy`, {}, { headers });
    assert.equal(valid.status, 200);
    assert.equal((await valid.json()).requestCount, 30);
    for (const body of [
      { workload: { count: '5' } },
      { workload: { count: 0 } },
      { workload: { count: 5, arrivalPattern: 'steady' } },
      { workload: { count: 5, ignoredField: true } },
      { policy: { suggestedIntervalMs: { value: '100' } } },
      { policy: { suggestedIntervalMs: { value: 0 } } },
      { model: 'unknown' },
    ]) {
      const response = await jsonRequest(base, `/api-profiles/${id}/simulate-policy`, body, { headers });
      assert.equal(response.status, 422, JSON.stringify(body));
    }
  });
});
const simpleSearch = { 'fixed-window': { limit: [1, 2], windowMs: [100] } };

test('health, simulation, inference, experiment, and benchmark routes return persisted IDs/results', async () => {
  const repository = fixtureRepository();
  let benchmarkCalls = 0;
  await withApi({ repository, benchmarkRunner: () => {
    benchmarkCalls += 1;
    return { seed: 7, summary: { trialCount: 1 } };
  } }, async (base) => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });
    assert.equal(health.headers.get('x-powered-by'), null);
    assert.ok(health.headers.get('content-security-policy'));
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('strict-transport-security'), null);
    assert.equal(health.headers.get('access-control-allow-origin'), null);
    assert.equal((await fetch(`${base}/ready`)).status, 200);

    const simulation = await jsonRequest(base, '/simulations', {
      model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, requestCount: 3,
      durationMs: 0, workload: { type: 'burst' },
    });
    assert.equal(simulation.status, 201);
    const simulationResult = await simulation.json();
    assert.match(simulationResult.id, /^[0-9a-f-]{36}$/i);
    assert.equal(simulationResult.configuration.model, 'fixed-window');
    assert.equal('groundTruth' in simulationResult, false);
    assert.equal((await (await fetch(`${base}/simulations/${simulationResult.id}`)).json()).trace.observations.length, 3);

    const inference = await jsonRequest(base, '/inference', { trace: simpleTrace, searchSpace: simpleSearch });
    assert.equal(inference.status, 201);
    const inferenceResult = await inference.json();
    assert.equal(inferenceResult.result.bestCandidates[0].model, 'fixed-window');
    assert.equal('groundTruth' in inferenceResult, false);
    assert.equal((await fetch(`${base}/inference/${inferenceResult.id}`)).status, 200);

    const experiment = await jsonRequest(base, '/experiments', {
      trace: simpleTrace, searchSpace: simpleSearch, options: { requestsPerSchedule: 3 },
    });
    assert.equal(experiment.status, 201);
    assert.ok(experiment.headers.get('content-type').includes('application/json'));
    assert.equal((await fetch(`${base}/experiments/${(await experiment.json()).id}`)).status, 200);

    const benchmark = await jsonRequest(base, '/benchmarks', {});
    assert.equal(benchmark.status, 201);
    assert.equal(benchmarkCalls, 1);
    const benchmarkId = (await benchmark.json()).id;
    assert.equal((await fetch(`${base}/benchmarks/${benchmarkId}`)).status, 200);
    assert.equal((await (await fetch(`${base}/benchmarks?limit=1`)).json()).items.length, 1);
  });
});

test('readiness reports database failure separately from process liveness', async () => {
  const repository = fixtureRepository();
  repository.checkReady = async () => { throw new DatabaseOperationError(); };
  await withApi({ repository }, async (base) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const response = await fetch(`${base}/ready`);
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.code, 'DATABASE_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(body), /stack|credential|postgres/i);
  });
});

test('a closed observation HTTP response releases its in-progress lease acquisition', { timeout: 3000 }, async (t) => {
  const previous = process.env.ENABLE_OUTBOUND_INSPECTION;
  t.after(() => {
    if (previous === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
    else process.env.ENABLE_OUTBOUND_INSPECTION = previous;
  });
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  const repository = fixtureRepository();
  const profileId = '00000000-0000-4000-8000-000000000004';
  const controller = new AbortController();
  const acquiring = Promise.withResolvers();
  const finishAcquire = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const released = Promise.withResolvers();
  const acquisitions = [];
  repository.getApiProfile = async () => ({ userId: 'user-1', base_url: 'https://api.example.test' });
  repository.acquireConcurrencyLease = async ({ leaseKey }) => {
    acquisitions.push(leaseKey);
    if (leaseKey !== 'global_outbound') return { allowed: false };
    acquiring.resolve();
    await finishAcquire.promise;
    return { allowed: true, ownerToken: 'lease-owner' };
  };
  repository.releaseConcurrencyLease = async (lease) => { released.resolve(lease); };
  await withApi({ repository, logEvent: (event) => { if (event.status === 499) closed.resolve(); } }, async (base) => {
    // A dedicated socket makes disconnect observable without fetch pool reconnections.
    const request = httpRequest(`${base}/api-profiles/${profileId}/observe`, {
      method: 'POST', agent: false, signal: controller.signal,
      headers: { authorization: 'Bearer mock-token', 'content-type': 'application/json' },
    });
    const cancelled = new Promise((resolve, reject) => {
      request.once('error', (error) => {
        if (error.name === 'AbortError') resolve();
        else reject(error);
      });
    });
    request.end(JSON.stringify({ authAck: true }));
    try {
      await acquiring.promise;
      controller.abort();
      await cancelled;
      await closed.promise;
      finishAcquire.resolve();
      assert.deepEqual(await released.promise, { leaseKey: 'global_outbound', ownerToken: 'lease-owner' });
      assert.deepEqual(acquisitions, ['global_outbound']);
    } finally {
      finishAcquire.resolve();
      controller.abort();
    }
  });
});

test('request diagnostics use generated IDs and omit query, body, and error secrets', async () => {
  const events = [];
  const repository = fixtureRepository();
  repository.checkReady = async () => { throw new DatabaseOperationError(); };
  await withApi({
    repository,
    benchmarkRunner: () => { throw new Error('Bearer hidden-error-secret'); },
    logEvent: (event) => events.push(event),
  }, async (base) => {
    const health = await fetch(`${base}/health?token=hidden-query-secret`, { headers: { 'x-request-id': 'attacker-id' } });
    assert.equal(health.status, 200);
    const healthId = health.headers.get('x-request-id');
    assert.match(healthId, /^[0-9a-f-]{36}$/);
    assert.notEqual(healthId, 'attacker-id');
    assert.equal((await fetch(new URL('/ready', base))).status, 503);
    const rejected = await jsonRequest(base, '/benchmarks', { token: 'hidden-body-secret' });
    assert.equal(rejected.status, 422);
    const failed = await jsonRequest(base, '/benchmarks', {});
    assert.equal(failed.status, 500);
    const failedId = failed.headers.get('x-request-id');
    assert.ok(events.some((event) => event.event === 'http_request' && event.requestId === healthId && event.route === '/api/v1/health'));
    assert.ok(events.some((event) => event.event === 'readiness_failure' && event.code === 'DATABASE_UNAVAILABLE'));
    assert.ok(events.some((event) => event.event === 'request_failure' && event.requestId === failedId && event.route === '/api/v1/benchmarks' && event.code === 'INTERNAL_ERROR'));
    assert.ok(events.some((event) => event.event === 'http_request' && event.requestId === failedId && event.status === 500 && event.durationMs >= 0));
    assert.doesNotMatch(JSON.stringify(events), /attacker-id|hidden-query-secret|hidden-body-secret|hidden-error-secret/);
  });
});

test('origin allowlist rejects cross-site browser requests before route work', async () => {
  const repository = fixtureRepository();
  await withApi({ repository }, async (base) => {
    const denied = await fetch(`${base}/simulations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'http://attacker.example' },
      body: JSON.stringify({
        model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, requestCount: 1,
        durationMs: 0, workload: { type: 'burst' },
      }),
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'ORIGIN_NOT_ALLOWED');
    assert.equal(repository.tables.simulations.size, 0);
  });
});

test('production static serving keeps API routes ahead of the SPA fallback', async () => {
  const clientBuildDirectory = await mkdtemp(join(tmpdir(), 'limitscope-client-'));
  await writeFile(join(clientBuildDirectory, 'index.html'), '<!doctype html><title>LimitScope test build</title>');
  await writeFile(join(clientBuildDirectory, 'app.js'), 'export const ready = true;');
  const server = createServer(createApp({ repository: fixtureRepository(), serveClient: true, clientBuildDirectory }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(base, { headers: { accept: 'text/html' } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('strict-transport-security'), null);
    assert.doesNotMatch(page.headers.get('content-security-policy'), /upgrade-insecure-requests/);
    assert.equal(page.headers.get('cache-control'), 'no-cache');
    assert.match(await page.text(), /LimitScope test build/);
    const staticAsset = await fetch(`${base}/app.js`);
    assert.equal(staticAsset.status, 200);
    assert.equal(staticAsset.headers.get('cache-control'), 'public, max-age=3600');
    assert.equal((await fetch(`${base}/index.html`)).headers.get('cache-control'), 'no-cache');
    const health = await fetch(`${base}/api/v1/health`);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await health.json(), { status: 'ok' });
    const unknownApi = await fetch(`${base}/api/v1/not-a-route`, { headers: { accept: 'text/html' } });
    assert.equal(unknownApi.status, 404);
    assert.match(unknownApi.headers.get('content-type'), /application\/json/);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(clientBuildDirectory, { recursive: true, force: true });
  }
});

test('rate limits ignore forwarded client IP headers and bound expensive operations', async () => {
  const repository = fixtureRepository();
  await withApi({ repository, requestGuardOptions: {
    general: { maxRequests: 20, windowMs: 60_000 },
    expensive: { maxRequests: 1, windowMs: 60_000 },
  } }, async (base) => {
    const request = (forwardedFor, path = '/simulations') => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': forwardedFor },
      body: JSON.stringify({
        model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, requestCount: 1,
        durationMs: 0, workload: { type: 'burst' },
      }),
    });
    assert.equal((await request('192.0.2.1')).status, 201);
    const limited = await request('203.0.113.8');
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    assert.equal((await limited.json()).error.code, 'RATE_LIMITED');
    for (const path of ['/Simulations/', '/api-profiles/id/import-preview', '/api-profiles/id/policy', '/api-profiles/id/simulate-policy']) {
      assert.equal((await request('203.0.113.8', path)).status, 429, path);
    }
  });
});

test('general per-peer rate limits also cover read-only API requests', async () => {
  await withApi({ repository: fixtureRepository(), requestGuardOptions: {
    general: { maxRequests: 1, windowMs: 60_000 },
  } }, async (base) => {
    assert.equal((await fetch(`${base}/auth/me`)).status, 200);
    const limited = await fetch(`${base}/auth/me`);
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error.code, 'RATE_LIMITED');
    assert.equal((await fetch(`${base}/health`)).status, 200);
  });
});

test('shared API request guards enforce one counter across instances and fail closed', async () => {
  const buckets = new Map();
  const repository = {
    async checkAndReserveBudgetBatch(checks) {
      const check = checks[0];
      const key = `${check.scopeType}:${check.scopeKey}:${check.windowStart.getTime()}`;
      const current = buckets.get(key) ?? 0;
      if (current >= check.limit) return { allowed: false, current };
      buckets.set(key, current + 1);
      return { allowed: true, current: current + 1 };
    },
  };
  const makeGuards = (source = repository) => createRequestGuards({
    general: { maxRequests: 2, windowMs: 60_000 },
    rateLimitStore: createSharedRateLimitStore({ repository: source, scopeType: 'api_rate_limit' }),
  });
  const request = { method: 'GET', path: '/health', socket: { remoteAddress: '127.0.0.1' }, app: { get: () => false } };
  const run = async (guards) => {
    const headers = {};
    let nextError;
    const response = {
      set: (name, value) => { headers[name] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; },
    };
    await guards.generalMiddleware(request, response, (error) => { nextError = error ?? null; });
    return { headers, response, nextError };
  };
  const first = await run(makeGuards());
  const second = await run(makeGuards());
  const third = await run(makeGuards());
  assert.equal(first.nextError, null);
  assert.equal(first.headers['RateLimit-Remaining'], '1');
  assert.equal(second.headers['RateLimit-Remaining'], '0');
  assert.equal(third.response.statusCode, 429);
  assert.equal(third.response.body.error.code, 'RATE_LIMITED');
  assert.equal([...buckets.keys()][0].startsWith('api_rate_limit:api:general:'), true);
  const unavailable = await run(makeGuards({ async checkAndReserveBudgetBatch() { throw new Error('db unavailable'); } }));
  assert.equal(unavailable.nextError.code, 'RATE_LIMIT_UNAVAILABLE');
  assert.equal(unavailable.nextError.status, 503);
});

test('storage-cap failures return a clear service-unavailable response', async () => {
  const repository = fixtureRepository();
  repository.createSimulation = async () => { throw new DatabaseCapacityError(); };
  await withApi({ repository }, async (base) => {
    const response = await jsonRequest(base, '/simulations', {
      model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, requestCount: 1,
      durationMs: 0, workload: { type: 'burst' },
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'STORAGE_CAPACITY_REACHED');
  });
});

test('Express proxy trust remains disabled unless explicitly enabled', () => {
  assert.equal(createApp().get('trust proxy'), false);
  assert.equal(createApp({ trustProxy: true }).get('trust proxy'), 1);
});

test('client identity normalizes IPs and falls back to the peer for invalid forwarded data', () => {
  const request = {
    app: { get: () => true },
    socket: { remoteAddress: '::ffff:127.0.0.1' },
    ip: 'invalid-forwarded-address',
  };
  assert.equal(resolveClientIp(request), '127.0.0.1');
  assert.equal(resolveClientIp({ ...request, ip: '2001:0DB8:0:0:0:0:0:1' }), '2001:db8::1');
  assert.equal(resolveClientIp({ ...request, ip: 'fe80::1%en0' }), '127.0.0.1');
});

test('inspection requires a verified user and audits authorized requests even when disabled', async (t) => {
  const previous = process.env.ENABLE_OUTBOUND_INSPECTION;
  delete process.env.ENABLE_OUTBOUND_INSPECTION;
  t.after(() => {
    if (previous === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
    else process.env.ENABLE_OUTBOUND_INSPECTION = previous;
  });
  const repository = fixtureRepository();
  const profileId = '42a9715e-b1cc-42c3-8169-436efdf7b038';
  repository.tables.profiles.set(profileId, {
    id: profileId, userId: 'user-1', base_url: 'https://api.example.test/private',
  });
  let emailVerified = false;
  const events = [];
  const findSession = repository.findSessionByHash;
  repository.findSessionByHash = async () => {
    const session = await findSession();
    session.user.emailVerified = emailVerified;
    return session;
  };
  repository.recordAuditEvent = async (event) => { events.push(event); };
  await withApi({ repository }, async (base) => {
    for (const suffix of ['inspect', 'observe']) {
      const invoke = () => jsonRequest(base, `/api-profiles/${profileId}/${suffix}`, { authAck: true }, {
        headers: { authorization: 'Bearer fixture' },
      });
      emailVerified = false;
      const denied = await invoke();
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).error.code, 'EMAIL_VERIFICATION_REQUIRED');
      emailVerified = true;
      const disabled = await invoke();
      assert.equal(disabled.status, 403);
      assert.equal((await disabled.json()).error.code, 'OUTBOUND_INSPECTION_DISABLED');
    }
  });
  assert.deepEqual(events.map(({ action, userId, details }) => ({ action, userId, details })), [
    { action: 'inspection.one_shot', userId: 'user-1', details: { outcome: 'rejected', code: 'OUTBOUND_INSPECTION_DISABLED' } },
    { action: 'inspection.observation', userId: 'user-1', details: { outcome: 'rejected', code: 'OUTBOUND_INSPECTION_DISABLED' } },
  ]);
});

test('trusted proxy mode keys rate limits on the forwarded client address', async () => {
  await withApi({
    repository: fixtureRepository(),
    trustProxy: true,
    requestGuardOptions: { general: { maxRequests: 1, windowMs: 60_000 } },
  }, async (base) => {
    const hit = (forwardedFor) => fetch(`${base}/missing`, { headers: { 'x-forwarded-for': forwardedFor } });

    assert.equal((await hit('203.0.113.10')).status, 404);
    assert.equal((await hit('203.0.113.10')).status, 429, 'the same client must be limited');
    assert.equal((await hit('203.0.113.11')).status, 404, 'a different client keeps its own bucket');
    // proxy-addr trusts the rightmost entry with a hop count of one, so a
    // client-supplied prefix cannot choose its own bucket.
    assert.equal((await hit('198.51.100.99, 203.0.113.10')).status, 429);
  });
});

test('untrusted proxy mode ignores client-supplied X-Forwarded-For', async () => {
  await withApi({
    repository: fixtureRepository(),
    requestGuardOptions: { general: { maxRequests: 2, windowMs: 60_000 } },
  }, async (base) => {
    const hit = (forwardedFor) => fetch(`${base}/missing`, { headers: { 'x-forwarded-for': forwardedFor } });

    assert.equal((await hit('203.0.113.1')).status, 404);
    assert.equal((await hit('203.0.113.2')).status, 404);
    // Proxy trust is off, so all requests share the socket bucket no matter
    // what the caller puts in X-Forwarded-For.
    assert.equal((await hit('203.0.113.3')).status, 429);
  });
});

test('session-cookie state changes require a matching CSRF token', async () => {
  const repository = fixtureRepository();
  await withApi({ repository }, async (base) => {
    const sessionCookie = 'limitscope_session=session-token';

    const missing = await jsonRequest(base, '/api-profiles', { name: 'No CSRF' }, { headers: { cookie: sessionCookie } });
    assert.equal(missing.status, 403);
    assert.equal((await missing.json()).error.code, 'CSRF_TOKEN_INVALID');

    const mismatch = await jsonRequest(base, '/api-profiles', { name: 'Mismatched CSRF' }, {
      headers: { cookie: `${sessionCookie}; limitscope_csrf=token-a`, 'x-csrf-token': 'token-b' },
    });
    assert.equal(mismatch.status, 403);

    const allowed = await jsonRequest(base, '/api-profiles', { name: 'CSRF protected' }, {
      headers: { cookie: `${sessionCookie}; limitscope_csrf=token-a`, 'x-csrf-token': 'token-a' },
    });
    assert.equal(allowed.status, 201);

    // Bearer-token clients do not carry ambient credentials.
    const bearer = await jsonRequest(base, '/api-profiles', { name: 'Bearer client' }, {
      headers: { authorization: 'Bearer mock-token' },
    });
    assert.equal(bearer.status, 201);

    // Body-less POSTs must not be rejected by the JSON content-type guard.
    const signout = await fetch(`${base}/auth/signout`, {
      method: 'POST',
      headers: { cookie: `${sessionCookie}; limitscope_csrf=token-a`, 'x-csrf-token': 'token-a' },
    });
    assert.equal(signout.status, 200);
    const cleared = signout.headers.getSetCookie ? signout.headers.getSetCookie() : [signout.headers.get('set-cookie')];
    assert.ok(cleared.some((value) => value.startsWith('limitscope_session=') && /(Expires|Max-Age=0)/i.test(value)));
    assert.ok(cleared.some((value) => value.startsWith('limitscope_csrf=') && /(Expires|Max-Age=0)/i.test(value)));

    // Pre-auth endpoints are exempt even when a stale session cookie is sent;
    // they must reach the handler, not CSRF (403). Missing input then produces
    // the route's normal 400 (or 200 for the idempotent resend response).
    const exemptCases = [
      ['/auth/signin', 400],
      ['/auth/signin/', 400],
      ['/auth/signup', 400],
      ['/auth/forgot-password', 400],
      ['/auth/verify-email', 400],
      ['/auth/reset-password', 400],
      ['/auth/resend-verification', 200],
    ];
    for (const [path, expectedStatus] of exemptCases) {
      const exempt = await jsonRequest(base, path, {}, { headers: { cookie: sessionCookie } });
      assert.equal(exempt.status, expectedStatus, `${path} must be CSRF-exempt and reach the handler`);
    }
  });
});

test('concurrent expensive requests are rejected while all computation slots are occupied', async () => {
  let beginBenchmark;
  let finishBenchmark;
  const started = new Promise((resolve) => { beginBenchmark = resolve; });
  const waiting = new Promise((resolve) => { finishBenchmark = resolve; });
  await withApi({
    repository: fixtureRepository(),
    requestGuardOptions: { maxConcurrentExpensive: 1 },
    benchmarkRunner: async () => { beginBenchmark(); return waiting; },
  }, async (base) => {
    const firstRequest = jsonRequest(base, '/benchmarks', {});
    await started;
    const secondRequest = await jsonRequest(base, '/benchmarks', {});
    assert.equal(secondRequest.status, 429);
    assert.equal(secondRequest.headers.get('retry-after'), '1');
    assert.equal((await secondRequest.json()).error.code, 'COMPUTATION_BUSY');
    finishBenchmark({ seed: 1, summary: { trialCount: 1 } });
    assert.equal((await firstRequest).status, 201);
  });
});

test('validation, malformed and oversized requests, routes, and not-found responses are consistent', async () => {
  await withApi({
    repository: fixtureRepository(),
    requestGuardOptions: { expensive: { maxRequests: 20, windowMs: 60_000 } },
    benchmarkRunner: () => ({ seed: 1, summary: { trialCount: 1 } }),
  }, async (base) => {
    for (const [body, expectedStatus] of [
      [{}, 422],
      [{ model: 'fixed-window', parameters: { limit: 0, windowMs: 100 }, requestCount: 1, durationMs: 0, workload: { type: 'burst' } }, 422],
    ]) {
      const response = await jsonRequest(base, '/simulations', body);
      assert.equal(response.status, expectedStatus);
      assert.equal((await response.json()).error.code, 'INVALID_REQUEST');
    }
    const missingTrace = await jsonRequest(base, '/inference', { searchSpace: simpleSearch });
    assert.equal(missingTrace.status, 422);
    const overCandidates = await jsonRequest(base, '/inference', {
      trace: simpleTrace, searchSpace: { 'fixed-window': { limit: Array.from({ length: 101 }, (_, i) => i + 1), windowMs: [100] } },
    });
    assert.equal(overCandidates.status, 422);
    const malformed = await jsonRequest(base, '/inference', '{oops', { raw: true });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, 'MALFORMED_JSON');
    const unsupportedMedia = await fetch(`${base}/simulations`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'not-json' });
    assert.equal(unsupportedMedia.status, 415);
    const oversized = await jsonRequest(base, '/inference', `{"oversized":"${'x'.repeat(270_000)}"}`, { raw: true });
    assert.equal(oversized.status, 413);
    const unknownRoute = await fetch(`${base}/missing`);
    assert.equal(unknownRoute.status, 404);
    const missingRecord = await fetch(`${base}/simulations/00000000-0000-4000-8000-000000000000`);
    assert.equal(missingRecord.status, 404);
    const badId = await fetch(`${base}/simulations/not-a-uuid`);
    assert.equal(badId.status, 422);
    const arbitraryBenchmark = await jsonRequest(base, '/benchmarks', { code: 'process.exit(1)' });
    assert.equal(arbitraryBenchmark.status, 422);
    const ignoredBenchmarkBody = await fetch(`${base}/benchmarks`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'ignored' });
    assert.equal(ignoredBenchmarkBody.status, 415);
    const oversizedUnsupportedBody = await fetch(`${base}/benchmarks`, {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x'.repeat(270_000),
    });
    assert.equal(oversizedUnsupportedBody.status, 413);
  });
});

test('database failures are sanitized and never reported as successful persistence', async () => {
  const repository = fixtureRepository();
  repository.createSimulation = async () => { throw new DatabaseOperationError(); };
  await withApi({ repository }, async (base) => {
    const response = await jsonRequest(base, '/simulations', {
      model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, requestCount: 1,
      durationMs: 0, workload: { type: 'burst' },
    });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.code, 'DATABASE_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(body), /stack|postgres|credential|DATABASE_URL/i);
  });
});

test('benchmark endpoint uses the fixed benchmark runner and persists its complete summary', async () => {
  const repository = fixtureRepository();
  await withApi({ repository }, async (base) => {
    const response = await jsonRequest(base, '/benchmarks', {});
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.result.trials.length, 11);
    assert.equal(result.result.summary.trialCount, 11);
    const stored = await fetch(`${base}/benchmarks/${result.id}`);
    assert.equal(stored.status, 200);
    assert.equal((await stored.json()).summary.trialCount, 11);
  });
});

test('top-level API modules do not directly call network or execute caller code', async () => {
  const sources = await Promise.all([
    readFile(new URL('../src/server/app.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/server/routes/v1.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/server/validation.js', import.meta.url), 'utf8'),
  ]);
  const source = sources.join('\n');
  assert.doesNotMatch(source, /\bfetch\s*\(|\beval\s*\(|child_process|spawn\s*\(/);
  assert.doesNotMatch(source, /request\.body\.(?:url|target|script|code)\b/);
});

test('React source contains no server environment access or Vite secret variables', async () => {
  async function sourceFiles(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    const nested = await Promise.all(entries.map((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? sourceFiles(path) : [path];
    }));
    return nested.flat().filter((path) => /\.(?:js|jsx|html)$/.test(path));
  }
  const clientDirectory = new URL('../src/client/', import.meta.url);
  const files = await sourceFiles(fileURLToPath(clientDirectory));
  const sources = await Promise.all(files.map((path) => readFile(path, 'utf8')));
  assert.doesNotMatch(sources.join('\n'), /process\.env|import\.meta\.env|VITE_[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|DATABASE)/i);
});

test('CSV observation import accepts numeric millisecond timestamp strings', () => {
  const result = normalizeImport('timestamp,status\n1000,200\n1125.5,429', { format: 'csv' });
  assert.deepEqual(result.trace.observations.map((item) => item.timestampMs), [0, 125.5]);
  assert.throws(() => normalizeImport('timestamp,status\nInfinity,200', { format: 'csv' }), /Timestamps/);
});

test('CSV observation import strips UTF-8 BOM', () => {
  const bomCsv = '\uFEFFtimestamp,status\n100,200\n200,429';
  const result = normalizeImport(bomCsv, { format: 'csv' });
  assert.equal(result.records.length, 2);
  assert.deepEqual(result.trace.observations.map((item) => item.timestampMs), [0, 100]);
  assert.deepEqual(result.trace.observations.map((item) => item.accepted), [true, false]);
});

test('observation imports trim surrounding text and reject impossible calendar dates', () => {
  const imported = normalizeImport('timestamp,accepted\n 2024-02-29T12:00:00+05:30 , true \n', { format: 'csv' });
  assert.equal(imported.records[0].accepted, true);
  for (const timestamp of ['2026-02-31T00:00:00Z', '2026-02-29T00:00:00Z', '2024-02-29T24:00:00Z']) {
    assert.throws(() => normalizeImport(JSON.stringify([{ timestamp, accepted: true }]), { format: 'json' }), /invalid timestamp/i);
  }
});

test('CSV imports reject case-duplicate headers and report the physical line after blanks and multiline cells', () => {
  assert.throws(() => normalizeImport('timestamp,status,Status\n0,200,429', { format: 'csv' }), /unique/i);
  const prefix = '\r\ntimestamp,status,note\r\n0,200,"line one\r\nline two"\r\n\r\n';
  assert.throws(() => normalizeImport(`${prefix}1,wrong,`, { format: 'csv' }), /CSV row 6.*invalid HTTP status/);
  assert.throws(() => normalizeImport(`${prefix}1,429,,extra`, { format: 'csv' }), /CSV row 6.*more fields/);
});

test('JSON imports accept a BOM and safe numeric header evidence while redacting credential patterns', () => {
  const options = { format: 'json' };
  const records = [{ timestamp: 0, status: 200, headers: { 'Retry-After': 0, 'RateLimit-Limit': 60, 'RateLimit-Reset': 'refresh_token=sample', 'X-RateLimit-Reset': 'Basic sample' } }];
  const imported = normalizeImport(`\uFEFF${JSON.stringify(records)}`, options);
  assert.deepEqual(imported.records[0].headers, { 'retry-after': '0', 'ratelimit-limit': '60' });
  for (const requestId of ['Token sample', 'secret=sample', 'password=sample', 'id_token=sample', 'sample\0']) {
    assert.throws(() => normalizeImport(JSON.stringify([{ timestamp: 0, accepted: true, requestId }]), options), /invalid or credential-like/);
  }
  assert.throws(() => normalizeImport(undefined, options), /required.*text/i);
  assert.throws(() => normalizeImport('', options), /required.*text/i);
});

test('Groq explanations require ownership and a key, share only aggregates and redact failures', async t => {
  const repository = fixtureRepository();
  const original = globalThis.fetch;
  const previous = process.env.GROQ_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = previous;
  });
  delete process.env.GROQ_API_KEY;
  let calls = 0;
  let payload;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return original(url, options);
    calls++;
    payload = JSON.parse(options.body);
    if (calls > 1) return new Response('private provider details', { status: 429 });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'One fit.' } }] });
  });
  await withApi({ repository }, async base => {
    const headers = { authorization: 'Bearer mock-token' };
    const profile = await (await jsonRequest(base, '/api-profiles', { name: 'Recorder fixture' }, { headers })).json();
    const recorder = createRecorder();
    recorder.record(0, new Response('private payload'));
    recorder.record(1, new Response(null, { status: 429 }));
    const imported = await jsonRequest(base, `/api-profiles/${profile.id}/imports`, {
      format: 'json', content: recorder.exportJSON(),
    }, { headers });
    assert.equal(imported.status, 201);
    const { trace } = await imported.json();
    const saved = await (await jsonRequest(base, '/inference', { trace, searchSpace: simpleSearch })).json();
    assert.equal(saved.aiAvailable, false);
    const explain = () => jsonRequest(base, '/inference/explain', { id: saved.id });
    assert.equal((await explain()).status, 503);
    process.env.GROQ_API_KEY = 'fixture-key';
    const record = repository.tables.inferences.get(saved.id);
    record.userId = 'another-owner';
    assert.equal((await explain()).status, 404);
    assert.equal(calls, 0);
    record.userId = 'user-1';
    assert.deepEqual(await (await explain()).json(), { explanation: 'One fit.' });
    assert.deepEqual(Object.keys(JSON.parse(payload.messages[1].content)).sort(),
      ['bestConfigurations', 'bestModels', 'candidates', 'mismatchesPerBestConfiguration', 'observations']);
    const failed = await explain();
    assert.equal(failed.status, 503);
    assert.doesNotMatch(await failed.text(), /private provider details|fixture-key/);
  });
});
