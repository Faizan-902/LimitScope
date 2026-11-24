import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createV1Router } from '../src/server/routes/v1.js';
import { normalizeImport } from '../src/server/observations.js';

// Dispatch directly through Express Router so these contract regressions do not
// need a listening socket or an external database.
function dispatch(router, url, body) {
  return new Promise((resolve, reject) => {
    const request = { method: 'POST', url, body, user: { id: 'owner' } };
    const response = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(data) { resolve({ status: this.statusCode, data }); },
    };
    router.handle(request, response, (error) => reject(error ?? new Error('Route did not respond')));
  });
}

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
