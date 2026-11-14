import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { generateTrace, inferTrace, INFERENCE_LIMITS } from '../src/simulation/index.js';

const baseSearch = {
  'fixed-window': { limit: [2], windowMs: [100] },
  'sliding-log': { limit: [2], windowMs: [100] },
  'sliding-counter': { limit: [2], windowMs: [100] },
  'token-bucket': { capacity: [2], refillRatePerSecond: [10] },
  'leaky-bucket': { maxQueueSize: [2], leakRatePerSecond: [10] },
};

function generated(model, parameters, workload, requestCount, durationMs) {
  return generateTrace({ model, parameters, workload, requestCount, durationMs, seed: 731 });
}

test('ranks each model correctly when its deterministic workload distinguishes it', () => {
  const cases = [
    ['fixed-window', { limit: 2, windowMs: 100 }, { type: 'sequential', interArrivalMs: [0, 40, 40, 40, 40, 40] }, 7, 200],
    ['sliding-log', { limit: 2, windowMs: 100 }, { type: 'sequential', interArrivalMs: [0, 40, 40, 40, 40, 40] }, 7, 300],
    ['sliding-counter', { limit: 2, windowMs: 100 }, { type: 'sequential', interArrivalMs: [0, 0, 30, 30, 30, 30] }, 7, 300],
    ['token-bucket', { capacity: 1.5, refillRatePerSecond: 7 }, { type: 'sequential', interArrivalMs: [108, 87, 98, 145, 172, 67, 66, 41] }, 9, 900],
    ['leaky-bucket', { maxQueueSize: 2, leakRatePerSecond: 7 }, { type: 'sequential', interArrivalMs: [108, 87, 98, 145, 172, 67, 66, 41] }, 9, 900],
  ];
  for (const [model, params, workload, count, duration] of cases) {
    const trace = generated(model, params, workload, count, duration);
    const searchSpace = structuredClone(baseSearch);
    searchSpace[model] = Object.fromEntries(Object.entries(params).map(([name, value]) => [name, [value]]));
    const result = inferTrace({ trace, searchSpace });
    assert.equal(result.bestCandidates.length, 1, `${model} should have a unique best candidate in this discriminating grid`);
    assert.equal(result.ambiguity.modelAmbiguity, false);
    assert.equal(result.bestCandidates[0].model, model, `${model} should rank first`);
  }
});

test('recovers a distinguishable parameter configuration from a finite grid', () => {
  const trace = generated('fixed-window', { limit: 2, windowMs: 100 },
    { type: 'sequential', interArrivalMs: [0, 10, 10, 30, 100, 0] }, 7, 200);
  const result = inferTrace({
    trace,
    searchSpace: { 'fixed-window': { limit: [1, 2, 3], windowMs: [50, 100, 200] } },
  });
  assert.deepEqual(result.bestCandidates.map(({ parameters }) => parameters), [{ limit: 2, windowMs: 100 }]);
});

test('scores hand-calculated mismatches and directional error counts', () => {
  const trace = generated('fixed-window', { limit: 1, windowMs: 100 },
    { type: 'burst' }, 3, 0);
  const result = inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [2], windowMs: [100] } } });
  const [candidate] = result.ranking;
  assert.deepEqual(trace.observations.map(({ accepted }) => accepted), [true, false, false]);
  assert.equal(candidate.matchingObservations, 2);
  assert.equal(candidate.mismatchCount, 1);
  assert.equal(candidate.mismatchRate, 1 / 3);
  assert.equal(candidate.fitScore, 2 / 3);
  assert.equal(candidate.predictedAcceptanceWhenObservedRejection, 1);
  assert.equal(candidate.predictedRejectionWhenObservedAcceptance, 0);
});

test('reports model ambiguity, parameter ambiguity, and observational equivalence independently', () => {
  const trace = generated('fixed-window', { limit: 1, windowMs: 100 }, { type: 'burst' }, 1, 0);
  const result = inferTrace({
    trace,
    searchSpace: {
      'fixed-window': { limit: [1], windowMs: [50, 100] },
      'token-bucket': { capacity: [1], refillRatePerSecond: [1] },
    },
  });
  assert.equal(result.ambiguity.modelAmbiguity, true);
  assert.equal(result.ambiguity.parameterAmbiguity['fixed-window'], true);
  assert.equal(result.ambiguity.parameterAmbiguity['token-bucket'], false);
  assert.equal(result.bestCandidates.length, 3);
  assert.ok(result.ambiguity.observationalEquivalenceGroups.some(({ candidateIds }) => candidateIds.length === 3));
});

test('reports repeated-time and exact-boundary predictions from production semantics', () => {
  const trace = generated('sliding-log', { limit: 1, windowMs: 100 },
    { type: 'sequential', interArrivalMs: [0, 100, 0] }, 4, 100);
  const result = inferTrace({ trace, searchSpace: { 'sliding-log': { limit: [1], windowMs: [100] } } });
  assert.deepEqual(result.ranking[0].predictedOutcomes, [true, false, true, false]);
});

test('noise is fitted as observed data and inference is deterministic', () => {
  const trace = generateTrace({
    model: 'fixed-window', parameters: { limit: 2, windowMs: 100 },
    workload: { type: 'burst' }, requestCount: 20, durationMs: 0, seed: 9,
    noise: { enabled: true, rate: 0.25, seed: 19 },
  });
  const args = { trace, searchSpace: { 'fixed-window': { limit: [1, 2, 3], windowMs: [100] } } };
  assert.deepEqual(inferTrace(args), inferTrace(args));
  assert.ok(inferTrace(args).ranking.some(({ mismatchCount }) => mismatchCount > 0));
});

test('rejects malformed traces, candidate grids, invalid values, and empty candidates', () => {
  const trace = generated('fixed-window', { limit: 1, windowMs: 100 }, { type: 'burst' }, 1, 0);
  assert.throws(() => inferTrace({ trace: { ...trace, hiddenGroundTruth: {} }, searchSpace: baseSearch }), /exactly these fields/i);
  const emptyTrace = generateTrace({ model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, workload: { type: 'burst' }, requestCount: 0, durationMs: 0 });
  assert.throws(() => inferTrace({ trace: emptyTrace, searchSpace: baseSearch }), /at least one/i);
  assert.throws(() => inferTrace({ trace, searchSpace: {} }), /at least one model/i);
  assert.throws(() => inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [], windowMs: [100] } } }), /non-empty/i);
  assert.throws(() => inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [0], windowMs: [100] } } }), /positive safe integer/i);
  assert.throws(() => inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [1], windowMs: [100], surprise: [1] } } }), /exactly/i);
  assert.throws(() => inferTrace({ trace: { ...trace, observations: [{ ...trace.observations[0], accepted: 'yes' }] }, searchSpace: baseSearch }), /accepted must be boolean/i);
});

test('preflights candidate, observation, evaluation, and output bounds without truncation', () => {
  const trace = generated('fixed-window', { limit: 1, windowMs: 100 }, { type: 'burst' }, 2, 0);
  assert.throws(() => inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [1, 2], windowMs: [1, 2] } }, limits: { maxCandidates: 3 } }), /candidate/i);
  assert.throws(() => inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [1], windowMs: [100] } }, limits: { maxObservations: 1 } }), /observations/i);
  assert.throws(() => inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [1, 2], windowMs: [100] } }, limits: { maxCandidateRequestEvaluations: 3 } }), /evaluations/i);
  assert.throws(() => inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [1, 2], windowMs: [100] } }, limits: { maxPredictedOutcomes: 3 } }), /predicted outcomes/i);
  assert.throws(() => inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [1, 2], windowMs: [100] } }, limits: { maxResultCandidates: 1 } }), /candidate/i);
  assert.throws(() => inferTrace({ trace, searchSpace: { 'fixed-window': { limit: [1], windowMs: [100] } }, limits: { maxCandidates: 501 } }), /hard limit/i);
  assert.equal(INFERENCE_LIMITS.maxCandidates, 500);
});

test('inference source does not depend on hidden ground-truth generation', async () => {
  const source = await readFile(new URL('../src/simulation/inference.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /generateGroundTruth/);
  assert.match(source, /validateTrace\(trace\)/);
  assert.match(source, /createLimiter\(candidate\.model, candidate\.parameters\)/);
});
