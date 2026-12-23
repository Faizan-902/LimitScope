import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseCapacityError } from '../src/db/errors.js';
import { createMockRepository } from './e2e/support/mock-repository.js';

test('E2E repository matches profile evidence summaries, policy history, and storage caps', async () => {
  const repository = createMockRepository({ limits: { client_policies: 2, inspection_snapshots: 1 } });
  const user = await repository.createUser({ email: 'user@example.test', emailVerified: true });
  await repository.createAccount({ userId: user.id, provider: 'google', providerAccountId: 'fixture-subject' });
  assert.equal((await repository.findAccountByProvider({ provider: 'google', providerAccountId: 'fixture-subject' })).user.id, user.id);
  const profile = await repository.createApiProfile({ userId: user.id, name: 'Fixture' });
  const scope = { profileId: profile.id, userId: user.id };
  await repository.createObservationImport({ ...scope, id: 'a', format: 'csv', trace: {}, records: [{}] });
  await repository.createObservationImport({ ...scope, id: 'b', format: 'json', trace: {}, records: [{}] });
  const imports = await repository.listObservationImports(profile.id);
  assert.deepEqual(imports.map((entry) => entry.id), ['b', 'a']);
  assert.deepEqual(Object.keys(imports[0]), ['id', 'profile_id', 'source_format', 'observation_count', 'created_at']);
  assert.deepEqual((await repository.getObservationImport('b')).records, [{}]);

  const data = { ...scope, targetUrl: 'https://api.example.test', httpStatus: 200, durationMs: 100, rateLimitHeaders: {}, rawHeaders: {}, extractedLimits: { limit: 3 } };
  const snapshot = await repository.createInspectionSnapshot(data);
  assert.equal(snapshot.durationMs, 100);
  assert.equal(snapshot.targetUrl, data.targetUrl);
  assert.deepEqual(snapshot.extractedLimits, data.extractedLimits);
  await assert.rejects(repository.createInspectionSnapshot(data), DatabaseCapacityError);
  const first = await repository.saveClientPolicy(scope);
  const second = await repository.saveClientPolicy(scope);
  assert.deepEqual((await repository.listClientPolicies(user.id)).map((record) => record.id), [second.id, first.id]);
  assert.equal((await repository.getClientPolicy(profile.id)).id, second.id);
  await assert.rejects(repository.saveClientPolicy(scope), DatabaseCapacityError);
  assert.ok(await repository.deleteApiProfile(profile.id, { userId: user.id }));
  assert.deepEqual(await repository.listClientPolicies(user.id), []);
});
