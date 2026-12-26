import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createV1Router } from '../src/server/routes/v1.js';
import { normalizeImport } from '../src/server/observations.js';
import { buildObservableTrace } from '../src/simulation/observable-trace.js';

test('observable projection reports invalid observation shapes before reading fields', () => {
  const source = normalizeImport('[{"timestamp":0,"status":200}]', { format: 'json' }).trace;
  for (const observation of [null, [], false]) {
    assert.throws(() => buildObservableTrace({ ...source, observations: [observation] }), /Observation 1 must be an object/);
  }
});

// Dispatch directly through Express Router so these contract regressions do not
// need a listening socket or an external database.
function dispatch(router, url, body, method = 'POST') {
  return new Promise((resolve, reject) => {
    const request = { method, url, body, user: { id: 'owner' } };
    const response = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(data) { resolve({ status: this.statusCode, data }); },
    };
    router.handle(request, response, (error) => reject(error ?? new Error('Route did not respond')));
  });
}

test('loading a malformed saved client policy reports a controlled service error', async () => {
  const profileId = randomUUID();
  const router = createV1Router({ repository: {
    async getApiProfile() { return { id: profileId, userId: 'owner' }; },
    async getClientPolicy() { return { recommendations: {} }; },
  } });
  await assert.rejects(dispatch(router, `/api-profiles/${profileId}/policy`, undefined, 'GET'), {
    status: 503, code: 'SAVED_POLICY_INVALID',
  });
});

test('profile comparison rejects malformed identifiers and unknown fields before reads', async () => {
  let reads = 0;
  const router = createV1Router({ repository: {
    async getApiProfile() { reads += 1; return null; },
  } });
  const profileIdA = randomUUID();
  const profileIdB = randomUUID();
  for (const body of [[], { profileIdA, profileIdB: [profileIdB] }, { profileIdA, profileIdB, extra: true }]) {
    await assert.rejects(dispatch(router, '/api-profiles/compare', body), { status: 422 });
  }
  assert.equal(reads, 0);
});

test('observation mappings never read inherited fields', () => {
  const result = normalizeImport('[{"timestamp":0,"status":200}]', {
    format: 'json', mapping: { requestId: 'constructor' },
  });
  assert.equal(result.records[0].requestId, 'import-1');
});

test('profile registration rejects truthy non-boolean authorization acknowledgements', async () => {
  let writes = 0;
  const router = createV1Router({ repository: {
    async createApiProfile(record) { writes += 1; return record; },
  } });
  for (const authAck of ['false', 'true', 1, {}, [], null]) {
    await assert.rejects(dispatch(router, '/api-profiles', { name: 'Test API', authAck }), /authAck must be a boolean/);
  }
  assert.equal(writes, 0);
  const registered = await dispatch(router, '/api-profiles', { name: 'Test API', authAck: false });
  assert.equal(registered.status, 201);
  assert.equal(registered.data.authAck, false);
});

test('inference evidence hashes ignore JSON field order and still reject different observations', async () => {
  const profileId = randomUUID();
  const importId = randomUUID();
  const imported = normalizeImport('[{"timestamp":0,"status":200},{"timestamp":100,"status":429}]', { format: 'json' });
  const reorder = (value) => Array.isArray(value) ? value.map(reorder)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).reverse().map(([key, entry]) => [key, reorder(entry)]))
      : value;
  let savedInference;
  const router = createV1Router({ repository: {
    async getApiProfile(id) { return id === profileId ? { id, userId: 'owner' } : null; },
    async getObservationImport(id) { return id === importId ? { profile_id: profileId, trace: imported.trace } : null; },
    async createInference(record) { savedInference = { ...record, trace_hash: record.traceHash }; return { id: record.id }; },
    async getInference(id) { return savedInference?.id === id ? savedInference : null; },
  } });
  const result = await dispatch(router, '/inference', {
    trace: reorder(imported.trace), searchSpace: { 'fixed-window': { limit: [1], windowMs: [1000] } },
  });
  const policy = await dispatch(router, `/api-profiles/${profileId}/policy`, { inferenceId: result.data.id, importId });
  assert.equal(policy.status, 201);
  assert.equal(policy.data.leadingModel, 'fixed-window');
  imported.trace.observations[1].accepted = true;
  await assert.rejects(dispatch(router, `/api-profiles/${profileId}/policy`, { inferenceId: result.data.id, importId }), /does not match/);
});

test('CSV checks width and expansion even for sparse records, before processing the tail', () => {
  const header = n => ['timestamp', 'status', ...Array.from({ length: n - 2 }, (_, i) => 'x' + i)].join(',') + '\n';
  const parse = text => normalizeImport(text, { format: 'csv' });
  assert.equal(parse(header(128) + '0,200\n'.repeat(500)).records.length, 500);
  assert.throws(() => parse(header(129) + '0,200'), /128 columns/);
  assert.throws(() => parse(header(2) + ','.repeat(128)), /128 columns/);
  assert.throws(() => parse(header(128) + '0,200\n'.repeat(501) + '"'), /64000 expanded cells/);
  assert.throws(() => parse(header(2) + '0,200\n'.repeat(2001) + '"'), /2000 records/);
});

test('comparison only counts imports and requests the latest snapshot per owner profile', async () => {
  const profileIdA = randomUUID(), profileIdB = randomUUID();
  const router = createV1Router({ repository: {
    async getApiProfile(id) { return { id, userId: 'owner' }; },
    async countObservationImports(id) { return id === profileIdA ? 10 : 20; },
    async listInspectionSnapshots(id, options) { assert.equal(options.limit, 1); return [{ id }]; },
  } });
  const { data } = await dispatch(router, '/api-profiles/compare', { profileIdA, profileIdB });
  assert.deepEqual([data.profileA.importCount, data.profileB.importCount], [10, 20]);
  assert.equal(data.profileB.latestSnapshot.id, profileIdB);
});

test('notes reject credential patterns and controls before storage while allowing multiline text', async () => {
  let writes = 0;
  const router = createV1Router({ repository: {
    async createApiProfile(profile) { writes++; return profile; },
  } });
  for (const notes of ['password=synthetic', 'refresh_token: marker', 'Basic marker', 'bad\0text', 'secret:\nmarker']) {
    await assert.rejects(dispatch(router, '/api-profiles', { name: 'fixture', notes }), { status: 422 });
  }
  assert.equal(writes, 0);
  assert.equal((await dispatch(router, '/api-profiles', { name: 'fixture', notes: 'one\ntwo' })).status, 201);
});
