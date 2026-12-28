import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecorder } from '../src/client/public/limitscope-recorder.mjs';
import { normalizeImport } from '../src/server/observations.js';
import { inferTrace } from '../src/simulation/index.js';

test('recorded responses preserve bodies, drop sensitive fields and feed inference in start order', async () => {
  const log = createRecorder();
  const response = new Response('private', { status: 429, headers: {
    'retry-after': '3', 'x-ratelimit-limit': 'private', 'set-cookie': 'private',
  } });
  assert.equal(log.record(10002, response), 'recorded');
  assert.equal(await response.text(), 'private');
  log.record(10000, { status: 206, url: 'private' });
  assert.equal(log.record(10001, { status: 503 }), 'unclassified');
  assert.equal(log.record(10001, { status: 403 }, false), 'recorded');
  const content = log.exportJSON();
  assert.doesNotMatch(content, /private|10002/);
  const { trace, records } = normalizeImport(content, { format: 'json' });
  assert.deepEqual(records.map(r => [r.timestampMs, r.accepted]), [[0, true], [1, false], [2, false]]);
  assert.deepEqual(records[2].headers, { 'retry-after': '3' });
  const result = inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [1, 2], windowMs: [100] } } });
  assert.equal(result.bestCandidates[0].mismatchCount, 0);
});

test('recorder enforces timestamp, status, record and encoded size limits', () => {
  const log = createRecorder();
  assert.equal(log.record(-1, { status: 200 }), 'invalid-time');
  assert.equal(log.record(0, { status: 0 }), 'invalid-status');
  assert.equal(log.record(0, { status: 200 }, 'yes'), 'invalid-outcome');
  for (let i = 0; i < 1000; i++) assert.equal(log.record(i, { status: 200 }), 'recorded');
  assert.equal(log.record(1000, { status: 200 }), 'full');
  const large = createRecorder();
  large.record(0, { status: 200 });
  assert.equal(large.record(86400001, { status: 200 }), 'full');
  for (let i = 0; i < 1000; i++) large.record(i, { status: 200, headers: { get: () => '123456789012' } });
  assert.ok(large.exportJSON().length <= 256 * 1024);
  assert.ok(normalizeImport(large.exportJSON(), { format: 'json' }).records.length < 1000);
});
