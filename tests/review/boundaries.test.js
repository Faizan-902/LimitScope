import test from 'node:test';
import assert from 'node:assert/strict';
import { generateTrace, inferTrace } from '../../src/simulation/index.js';
import { normalizeImport } from '../../src/server/observations.js';

test('engine limits at 100000 evaluations recover the only matching burst capacity', () => {
  const run = (requestCount, count) => {
    const trace = generateTrace({ model: 'fixed-window', parameters: { limit: 5, windowMs: 1000 },
      workload: { type: 'burst' }, requestCount, durationMs: 0 });
    assert.ok(trace.observations.every((row, i) => row.accepted === (i < 5)));
    return inferTrace({ trace, searchSpace: { 'fixed-window': {
      limit: Array.from({ length: count }, (_, i) => i + 1), windowMs: [1000],
    } } });
  };
  for (const result of [run(200, 500), run(5000, 20)]) {
    assert.equal(result.candidateRequestEvaluations, 100000);
    assert.deepEqual(result.bestCandidates.map(c => c.parameters.limit), [5]);
  }
  assert.throws(() => run(200, 501), /candidate/i);
  assert.throws(() => run(5001, 1), /observations/i);
  assert.throws(() => run(201, 500), /evaluations/i);
});

test('mapped CSV and JSON preserve equal-time order, explicit outcomes and safe headers', () => {
  const options = { mapping: { timestamp: 'ms', status: 'code' },
    statusMapping: { accepted: [204], rejected: [503] } };
  const csv = 'ms,code,accepted,retry-after\n30,503,,5\n10,204,,\n10,503,true,Bearer synthetic';
  const json = JSON.stringify([{ ms: 30, code: 503, headers: { 'retry-after': 5 } },
    { ms: 10, code: 204 }, { ms: 10, code: 503, accepted: true, 'retry-after': 'Bearer synthetic' }]);
  for (const [format, input] of [['csv', csv], ['json', json]]) {
    const { records } = normalizeImport(input, { ...options, format });
    assert.deepEqual(records.map(r => [r.timestampMs, r.status, r.accepted, r.headers['retry-after'] || null]),
      [[0, 204, true, null], [0, 503, true, null], [20, 503, false, '5']]);
  }
});
