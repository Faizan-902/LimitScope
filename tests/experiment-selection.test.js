import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  generateTrace,
  inferTrace,
  selectExperiment,
  EXPERIMENT_LIMITS,
} from '../src/simulation/index.js';

function traceFor(model = 'fixed-window', parameters = { limit: 1, windowMs: 100 }, requestCount = 1) {
  return generateTrace({
    model,
    parameters,
    workload: { type: 'burst' },
    requestCount,
    durationMs: 0,
  });
}

test('selects a tied-best candidate split and prefers a short informative schedule', () => {
  const trace = traceFor();
  const result = selectExperiment({
    trace,
    searchSpace: { 'fixed-window': { limit: [1], windowMs: [100, 200] } },
    options: { requestsPerSchedule: 8 },
  });
  assert.equal(result.candidateCount, 2);
  assert.equal(result.recommendation.separationScore, 1);
  assert.equal(result.recommendation.distinguishes, true);
  assert.equal(result.recommendation.timestampsMs.length, 3);
  const longest = result.experiments.reduce((best, experiment) => experiment.timestampsMs.length > best.timestampsMs.length ? experiment : best);
  assert.equal(longest.timestampsMs.length, 8);
  assert.ok(longest.separationScore < result.recommendation.separationScore);
  assert.equal(result.recommendation.scheduleId, 'boundary-100');
  assert.deepEqual(result.recommendation.outcomeGroups.map(({ candidateIds }) => candidateIds.length).sort(), [1, 1]);
  assert.ok(result.recommendation.predictions.every(({ outcomes }) => outcomes.length === 3));
});

test('reports no distinction when all remaining candidates predict identical outcomes', () => {
  const trace = traceFor();
  const searchSpace = {
    'fixed-window': { limit: [100], windowMs: [100] },
    'sliding-log': { limit: [100], windowMs: [100] },
    'sliding-counter': { limit: [100], windowMs: [100] },
    'token-bucket': { capacity: [100], refillRatePerSecond: [10] },
    'leaky-bucket': { maxQueueSize: [100], leakRatePerSecond: [10] },
  };
  const result = selectExperiment({ trace, searchSpace });
  assert.equal(result.candidateCount, 5);
  assert.equal(result.noDistinguishingExperiment, true);
  assert.equal(result.recommendation.separationScore, 0);
  assert.equal(result.recommendation.distinguishes, false);
  assert.equal(result.recommendation.outcomeGroups.length, 1);
  assert.equal(result.recommendation.outcomeGroups[0].candidateIds.length, 5);
});

test('separation score is the fraction of unordered candidate pairs split by outcomes', () => {
  const trace = traceFor();
  const result = selectExperiment({
    trace,
    searchSpace: {
      'fixed-window': { limit: [1], windowMs: [100] },
      'sliding-log': { limit: [1], windowMs: [100] },
      'sliding-counter': { limit: [1], windowMs: [100] },
    },
  });
  const boundary = result.experiments.find(({ type, boundaryIntervalMs }) => type === 'boundary' && boundaryIntervalMs === 100);
  assert.equal(boundary.totalCandidatePairs, 3);
  assert.equal(boundary.separatedCandidatePairs, 2);
  assert.equal(boundary.separationScore, 2 / 3);
  assert.deepEqual(boundary.outcomeGroups.map(({ candidateIds }) => candidateIds.length).sort(), [1, 2]);
});

test('supports inference results and predicts repeated-time and exact-boundary behavior for all models', () => {
  const trace = traceFor();
  const candidateSpecs = [
    ['fixed-window', { limit: 100, windowMs: 100 }],
    ['sliding-log', { limit: 100, windowMs: 100 }],
    ['sliding-counter', { limit: 100, windowMs: 100 }],
    ['token-bucket', { capacity: 100, refillRatePerSecond: 10 }],
    ['leaky-bucket', { maxQueueSize: 100, leakRatePerSecond: 10 }],
  ];
  const inferenceResult = {
    ranking: candidateSpecs.map(([model, parameters]) => ({ model, parameters, mismatchCount: 0 })),
  };
  const result = selectExperiment({ trace, inferenceResult });
  assert.equal(result.noDistinguishingExperiment, true);
  const boundary = result.experiments.find(({ type, boundaryIntervalMs }) => type === 'boundary' && boundaryIntervalMs === 100);
  assert.deepEqual(boundary.timestampsMs, [99, 100, 101]);
  for (const prediction of boundary.predictions) assert.deepEqual(prediction.outcomes, [true, true, true]);
  const burst = result.experiments.find(({ type }) => type === 'burst');
  assert.deepEqual(burst.timestampsMs, [0, 0, 0, 0]);
  assert.ok(burst.predictions.every(({ outcomes }) => outcomes.every(Boolean)));
});

test('recommendations are deterministic for identical inputs', () => {
  const args = {
    trace: traceFor(),
    searchSpace: { 'fixed-window': { limit: [1], windowMs: [100, 200] } },
  };
  assert.deepEqual(selectExperiment(args), selectExperiment(args));
});

test('rejects invalid inputs and enforces candidate, schedule, request, and work limits', () => {
  const trace = traceFor();
  assert.throws(() => selectExperiment({ trace }), /exactly one/i);
  assert.throws(() => selectExperiment({ trace, searchSpace: { unknown: { limit: [1] } } }), /unsupported model/i);
  assert.throws(() => selectExperiment({ trace, searchSpace: { 'fixed-window': { limit: [0], windowMs: [100] } } }), /positive safe integer/i);
  assert.throws(() => selectExperiment({ trace, searchSpace: { 'fixed-window': { limit: [1], windowMs: [100] } }, options: { maxCandidates: 0 } }), /positive safe integer/i);
  assert.throws(() => selectExperiment({ trace, searchSpace: { 'fixed-window': { limit: [1], windowMs: [100] } }, options: { requestsPerSchedule: 21 } }), /cannot exceed/i);
  assert.throws(() => selectExperiment({ trace, searchSpace: { 'fixed-window': { limit: [1], windowMs: [100] } }, options: { maxSchedules: 0 } }), /schedules/i);
  assert.throws(() => selectExperiment({ trace, searchSpace: { 'fixed-window': { limit: [1], windowMs: [100] } }, options: { maxCandidateRequestEvaluations: 1 } }), /evaluations/i);
  assert.equal(EXPERIMENT_LIMITS.maxCandidates, 50);
});

test('schedule generation stays within both its count cap and the trace horizon', () => {
  const searchSpace = { 'fixed-window': { limit: [1], windowMs: Array.from({ length: 20 }, (_, index) => index + 10) } };
  const capped = selectExperiment({ trace: traceFor(), searchSpace });
  assert.equal(capped.experiments.length, 20);
  const single = selectExperiment({ trace: traceFor(), searchSpace, options: { maxSchedules: 1 } });
  assert.deepEqual(single.experiments.map(({ type }) => type), ['burst']);
  const durationMs = 86_400_000;
  const trace = generateTrace({ model: 'fixed-window', parameters: { limit: 1, windowMs: 10 },
    requestCount: 2, durationMs, workload: { type: 'sequential', interArrivalMs: durationMs } });
  assert.equal(trace.observations.at(-1).timestampMs, durationMs);
  const atHorizon = selectExperiment({ trace, searchSpace });
  assert.deepEqual(atHorizon.experiments.map(({ type }) => type), ['burst']);
});

test('selects only inference candidates within the configured mismatch distance', () => {
  const trace = traceFor();
  const inferenceResult = inferTrace({
    trace,
    searchSpace: { 'fixed-window': { limit: [1, 2], windowMs: [100, 200] } },
  });
  const result = selectExperiment({ trace, inferenceResult, options: { maxMismatchDelta: 1 } });
  assert.ok(result.candidateCount >= inferenceResult.bestCandidates.length);
  assert.ok(result.candidateCount <= inferenceResult.candidateCount);
});

test('selector has no ground-truth or network dependency', async () => {
  const source = await readFile(new URL('../src/simulation/experiment-selection.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /generateGroundTruth|fetch\(|https?:\/\//);
  assert.match(source, /createLimiter\(candidate\.model, candidate\.parameters\)/);
});

test('generates schedules after removing poorly fitting candidates', () => {
  const trace = generateTrace({ model: 'fixed-window', parameters: { limit: 1, windowMs: 1 }, requestCount: 3, durationMs: 2, workload: { type: 'sequential', interArrivalMs: 1 } });
  const result = selectExperiment({ trace, searchSpace: { 'fixed-window': { limit: [1], windowMs: Array.from({ length: 20 }, (_, index) => index + 1) } } });
  assert.equal(result.candidateCount, 1);
  assert.equal(result.testedScheduleCount, 3);
});
