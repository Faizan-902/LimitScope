import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from '../e2e/support/test-harness.js';

test('reject before parsing and share a separate readiness budget across aliases', async () => {
  let reads = 0;
  let now = 0;
  const app = await createTestHarness({
    repository: { async checkReady() { reads++; return true; } },
    requestGuardOptions: { now: () => now, readiness: { maxRequests: 1, windowMs: 60000 }, general: { maxRequests: 1, windowMs: 60000 } },
  });
  try {
    assert.equal((await app.request('/api-profiles')).status, 401);
    assert.equal((await app.request('/api-profiles')).status, 429);
    const malformed = await app.request('/simulations', { method: 'POST', body: '{' });
    assert.equal(malformed.status, 429);
    assert.equal((await app.request(app.baseUrl + '/ready')).status, 200);
    assert.equal((await app.request('/ready')).status, 429);
    assert.equal((await app.request('/api/ready')).status, 429);
    assert.equal((await app.request('/health')).status, 200);
    assert.equal(reads, 1);
    now = 60000;
    assert.equal((await app.request('/ready')).status, 200);
    assert.equal(reads, 2);
    assert.equal((await app.request('/simulations', { method: 'POST', body: '{' })).status, 400);
    assert.equal((await app.request('/api-profiles')).status, 429);
  } finally {
    await app.close();
  }
});
