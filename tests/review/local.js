// Run in a clean copy with a fresh disposable local PostgreSQL cluster. See audit.
import { MAX_IMPORT_BODY_BYTES } from '../../src/shared/import-limits.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestHarness } from '../e2e/support/test-harness.js';
import { createRepositories } from '../../src/db/repositories.js';
import { getPrismaClient, disconnectPrisma } from '../../src/db/prisma.js';
import { normalizeImport } from '../../src/server/observations.js';
import { extractRateLimitHeaders } from '../../src/server/inspection/inspector.js';

const url = process.env.LIMITSCOPE_TEST_DATABASE_URL;
assert.ok(/^postgresql:\/\/review@127\.0\.0\.1:\d{4,5}\/limitscope_test$/.test(url)
  && url === process.env.DATABASE_URL && url === process.env.DIRECT_URL
  && process.env.DISPOSABLE_REVIEW === 'yes', 'Disposable local database required');
const repository = createRepositories(getPrismaClient());
const app = await createTestHarness({ repository, requestGuardOptions: {
  maxConcurrentExpensive: 10, general: { maxRequests: 1000, windowMs: 60000 },
  expensive: { maxRequests: 500, windowMs: 60000 },
} });
const sim = (requestCount) => ({ model: 'fixed-window', parameters: { limit: 3, windowMs: 1000 },
  workload: { type: 'sequential', interArrivalMs: 100 }, durationMs: requestCount * 100, requestCount });
const csv = n => ({ format: 'csv', content: 'timestamp,status\n' +
  Array.from({ length: n }, (_, i) => i * 100 + ',' + (i % 10 < 3 ? 200 : 429)).join('\n') });
const trace = n => normalizeImport(csv(n).content, { format: 'csv' }).trace;
const grid = (n, k) => ({ trace: trace(n), searchSpace: {
  'fixed-window': { limit: Array.from({ length: k }, (_, i) => i + 1), windowMs: [1000] },
} });
function check(t, n) {
  assert.equal(t.observations.length, n);
  t.observations.forEach(({ accepted, timestampMs }, i) => {
    assert.equal(timestampMs, 100 * i);
    assert.equal(accepted, i % 10 < 3);
  });
}
let guarded;
try {
  const user = await app.createAuthenticatedUser({ email: randomUUID() + '@example.test', password: randomUUID() + 'Aa1!' });
  const auth = { cookie: user.cookie, csrf: user.csrfToken };
  const post = (path, body, server = app) => server.request(path, { ...auth, method: 'POST', body });
  const denied = await post('/api-profiles', { name: 'Review', notes: 'password=synthetic-marker' });
  assert.equal(denied.status, 422);
  const profile = await post('/api-profiles', { name: 'Review\n## Synthetic' });
  assert.equal(profile.status, 201);
  const path = '/api-profiles/' + profile.data.id;
  const policy = await post(path + '/policy', {});
  assert.doesNotMatch(policy.data.markdownReport, /\n## Synthetic|Unique Leading Model/);
  assert.equal(extractRateLimitHeaders({ 'retry-after': 'Bearer synthetic-marker' }).rateLimitHeaders['retry-after'], undefined);
  const tie = await post('/inference', { trace: trace(24), searchSpace: {
    'fixed-window': { limit: [3], windowMs: [1000] }, 'sliding-log': { limit: [3], windowMs: [1000] },
  } });
  assert.deepEqual(tie.data.result.bestCandidates.map(c => [c.model, c.mismatchCount]).sort(),
    [['fixed-window', 0], ['sliding-log', 0]]);
  const preview = path + '/import-preview';
  const file = csv(2000);
  file.content = file.content.padEnd(262144);
  assert.equal(normalizeImport(file.content, file).records.length, 2000);
  assert.equal((await post(preview, file)).status, 200);
  const overWire = JSON.stringify(file).padEnd(MAX_IMPORT_BODY_BYTES + 1);
  const wire = csv(2000);
  wire.content += ' '.repeat(262144 - JSON.stringify(wire).length);
  const json = { format: 'json', content: JSON.stringify(Array.from({ length: 2000 }, (_, i) =>
    ({ timestamp: 100 * i, accepted: i % 10 < 3 }))) };
  const cases = [
    ['CSV save', path + '/imports', csv(24), 201, d => check(d.trace, 24)],
    ['CSV wire', preview, wire, 200, d => check(d.trace, 2000)],
    ['JSON save', path + '/imports', json, 201, d => check(d.trace, 2000)],
    ...[24, 2000].map(n => ['Sim ' + n, '/simulations', sim(n), 201, d => check(d.trace, n)]),
    ...[[24, 5], [250, 100]].map(([n, k]) => ['Grid ' + n + 'x' + k, '/inference', grid(n, k), 201, d => {
      assert.equal(d.result.candidateRequestEvaluations, n * k);
      assert.deepEqual(d.result.bestCandidates.map(c => [c.parameters.limit, c.mismatchCount]), [[3, 0]]);
    }]),
    ['Read', path, undefined, 200, d => assert.equal(d.imports.length, 40)],
    ['Rows+', preview, csv(2001), 422],
    ['Bytes+', preview, overWire, 413],
    ['Sim+', '/simulations', sim(2001), 422],
    ['Grid+', '/inference', grid(24, 101), 422],
    ['Eval+', '/inference', grid(251, 100), 422],
  ];
  for (const [label, route, body, expected, verify] of cases) {
    const timer = setTimeout(() => process.exit(2), 55000);
    const samples = [], cpu = process.cpuUsage(), start = performance.now();
    let peak = process.memoryUsage.rss();
    for (const clients of [1, 4, 5, 10]) {
      await Promise.all(Array.from({ length: clients }, async () => {
        const before = performance.now();
        const r = body ? await post(route, body) : await app.request(route, auth);
        samples.push(performance.now() - before);
        peak = Math.max(peak, process.memoryUsage.rss());
        assert.ok(peak < 1024 ** 3);
        assert.equal(r.status, expected, label + ' ' + r.data?.error?.code);
        verify?.(r.data);
      }));
    }
    const ms = performance.now() - start, usage = process.cpuUsage(cpu);
    samples.sort((a, b) => a - b);
    console.log([label, expected, Math.round(20000 / ms), ...[9, 18, 19].map(i => samples[i].toFixed(1)),
      Math.round((usage.user + usage.system) / 1000), Math.round(peak / 2 ** 20)].join(' | '));
    clearTimeout(timer);
  }
  guarded = await createTestHarness({ repository, requestGuardOptions: {} });
  const deadline = setTimeout(() => process.exit(2), 55000);
  const samples = [], start = performance.now(), cpu = process.cpuUsage();
  let peak = process.memoryUsage.rss();
  for (let i = 1; i <= 121; i++) {
    const before = performance.now();
    const r = i <= 9 ? await post('/simulations', sim(24), guarded) : await guarded.request('/api-profiles', auth);
    samples.push(performance.now() - before);
    peak = Math.max(peak, process.memoryUsage.rss());
    assert.ok(peak < 1024 ** 3);
    assert.equal(r.status, i === 9 || i === 121 ? 429 : i <= 8 ? 201 : 200);
    if (r.status === 429) assert.ok(Number(r.headers.get('retry-after')) > 0);
  }
  clearTimeout(deadline);
  const ms = performance.now() - start, usage = process.cpuUsage(cpu);
  samples.sort((a, b) => a - b);
  console.log(['Default', 'mixed', Math.round(121000 / ms), ...[60, 114, 119].map(i => samples[i].toFixed(1)),
    Math.round((usage.user + usage.system) / 1000), Math.round(peak / 2 ** 20)].join(' | '));
  assert.equal((await app.request(path, { ...auth, method: 'DELETE' })).status, 200);
  assert.equal((await app.request(path, auth)).status, 404);
  console.log('Default limits and deletion passed');
} finally {
  await guarded?.close();
  await app.close();
  await disconnectPrisma();
}
