import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  createLimiter,
  generateGroundTruth,
  generateTrace,
  limiterNames,
  referenceModelNames,
  TRACE_LIMITS,
  validateTrace,
} from '../src/simulation/index.js';
import { createReferenceModel } from '../src/simulation/reference-models/index.js';

const configurations = {
  'fixed-window': { limit: 3, windowMs: 1000 },
  'sliding-log': { limit: 3, windowMs: 1000 },
  'sliding-counter': { limit: 3, windowMs: 1000 },
  'token-bucket': { capacity: 3, refillRatePerSecond: 1 },
  'leaky-bucket': { maxQueueSize: 3, leakRatePerSecond: 1 },
};

test('trace workloads generate sequential, burst, steady, and boundary-near timestamps', () => {
  const base = { model: 'fixed-window', parameters: configurations['fixed-window'], requestCount: 4, durationMs: 3000 };

  const sequential = generateTrace({ ...base, workload: { type: 'sequential', interArrivalMs: [0, 5, 10] } });
  assert.deepEqual(sequential.observations.map(({ timestampMs }) => timestampMs), [0, 0, 5, 15]);

  const burst = generateTrace({ ...base, workload: { type: 'burst' } });
  assert.deepEqual(burst.observations.map(({ timestampMs }) => timestampMs), [0, 0, 0, 0]);

  const steady = generateTrace({ ...base, requestCount: 4, durationMs: 1000, workload: { type: 'steady' } });
  assert.deepEqual(steady.observations.map(({ timestampMs }) => timestampMs), [0, 250, 500, 750]);

  const boundary = generateTrace({
    ...base,
    requestCount: 6,
    workload: { type: 'boundary', epsilonMs: 1 },
  });
  assert.deepEqual(boundary.observations.map(({ timestampMs }) => timestampMs), [999, 1000, 1001, 1999, 2000, 2001]);
});

test('random workloads repeat with the same seed and vary with a different seed', () => {
  const options = {
    model: 'fixed-window',
    parameters: configurations['fixed-window'],
    requestCount: 24,
    durationMs: 10_000,
    workload: { type: 'random' },
    seed: 42,
  };

  const first = generateTrace(options);
  assert.deepEqual(generateTrace(options), first);
  assert.notDeepEqual(generateTrace({ ...options, seed: 43 }).observations, first.observations);
  assert.equal(validateTrace(first), true);
});

test('each workload type generates traces for every production limiter model', () => {
  const workloads = [
    { type: 'sequential', interArrivalMs: 5 },
    { type: 'burst' },
    { type: 'steady' },
    { type: 'boundary' },
    { type: 'random' },
  ];

  assert.deepEqual(referenceModelNames, limiterNames);
  for (const model of limiterNames) {
    for (const workload of workloads) {
      const trace = generateTrace({
        model,
        parameters: configurations[model],
        workload,
        requestCount: 12,
        durationMs: 10_000,
        seed: 17,
      });
      assert.equal(trace.observations.length, 12);
      assert.equal(validateTrace(trace), true);
    }
  }
});

test('trace observations expose outcomes and workload metadata without hidden model configuration', () => {
  const options = {
    model: 'fixed-window',
    parameters: { limit: 1, windowMs: 100 },
    workload: { type: 'burst' },
    requestCount: 3,
    durationMs: 100,
  };
  const trace = generateTrace(options);
  const truth = generateGroundTruth(options);

  assert.deepEqual(Object.keys(trace).sort(), ['metadata', 'observations', 'schemaVersion']);
  assert.deepEqual(Object.keys(trace.metadata).sort(), ['durationMs', 'noise', 'requestCount', 'seed', 'workload']);
  assert.equal('model' in trace.metadata, false);
  assert.equal('parameters' in trace.metadata, false);
  assert.equal('groundTruth' in trace, false);
  assert.deepEqual(trace.observations, truth.decisions);
  assert.equal(truth.model, 'fixed-window');
  assert.deepEqual(truth.parameters, options.parameters);
  assert.deepEqual(trace.metadata.noise, { enabled: false, rate: 0, seed: null, alteredObservations: 0 });
});

test('empty trace is valid and carries zero observations', () => {
  for (const workload of [
    { type: 'sequential' },
    { type: 'burst' },
    { type: 'steady' },
    { type: 'boundary' },
    { type: 'random' },
  ]) {
    const trace = generateTrace({
      model: 'fixed-window',
      parameters: configurations['fixed-window'],
      workload,
      requestCount: 0,
      durationMs: 0,
    });
    assert.deepEqual(trace.observations, []);
    assert.equal(validateTrace(trace), true);
  }
});

test('trace corruption is seeded, flips outcomes, and reports the exact alteration count', () => {
  const options = {
    model: 'fixed-window',
    parameters: { limit: 1, windowMs: 100 },
    workload: { type: 'sequential', interArrivalMs: [0, 100, 0, 100] },
    requestCount: 5,
    durationMs: 300,
    seed: 42,
  };
  const truth = generateGroundTruth(options);
  const noise = { enabled: true, rate: 0.25, seed: 7 };
  const noisyTrace = generateTrace({ ...options, noise });
  const repeatedTrace = generateTrace({ ...options, noise });
  const differences = noisyTrace.observations.filter((observation, index) => (
    observation.accepted !== truth.decisions[index].accepted
  ));

  assert.deepEqual(repeatedTrace, noisyTrace);
  assert.ok(truth.decisions.some(({ accepted }) => accepted));
  assert.ok(truth.decisions.some(({ accepted }) => !accepted));
  assert.ok(truth.decisions.some((decision, index) => decision.accepted && !noisyTrace.observations[index].accepted));
  assert.ok(truth.decisions.some((decision, index) => !decision.accepted && noisyTrace.observations[index].accepted));
  assert.equal(noisyTrace.metadata.noise.alteredObservations, differences.length);
  assert.equal(noisyTrace.metadata.noise.rate, 0.25);
  assert.equal(noisyTrace.metadata.noise.seed, 7);
  assert.equal(validateTrace(noisyTrace), true);
});

test('trace validation rejects malformed metadata, hidden answer fields, and invalid observations', () => {
  const trace = generateTrace({
    model: 'fixed-window',
    parameters: configurations['fixed-window'],
    workload: { type: 'burst' },
    requestCount: 2,
    durationMs: 5,
  });

  const withHiddenModel = structuredClone(trace);
  withHiddenModel.metadata.model = 'fixed-window';
  assert.throws(() => validateTrace(withHiddenModel), /exactly these fields/);

  const wrongCount = structuredClone(trace);
  wrongCount.metadata.requestCount = 3;
  assert.throws(() => validateTrace(wrongCount), /length must equal requestCount/);

  const invalidDecision = structuredClone(trace);
  invalidDecision.observations[0].accepted = 'yes';
  assert.throws(() => validateTrace(invalidDecision), /must be boolean/);

  const outOfOrder = structuredClone(trace);
  outOfOrder.observations[1].timestampMs = -1;
  assert.throws(() => validateTrace(outOfOrder), /timestampMs is invalid or out of order/);
});

test('trace inputs reject unknown models/workloads, malformed schedules, invalid seeds, and noise settings', () => {
  const base = {
    model: 'fixed-window',
    parameters: configurations['fixed-window'],
    requestCount: 2,
    durationMs: 10,
    workload: { type: 'burst' },
  };

  assert.throws(() => generateTrace({ ...base, model: 'unknown' }), /Unknown limiter model/);
  assert.throws(() => generateTrace({ ...base, unexpected: true }), /unsupported field/);
  assert.throws(() => generateTrace({ ...base, workload: { type: 'unknown' } }), /Unknown workload type/);
  assert.throws(() => generateTrace({ ...base, workload: { type: 'burst', startMs: 1 } }), /unsupported field/);
  assert.throws(() => generateTrace({ ...base, workload: { type: 'sequential', interArrivalMs: [] } }), /one interval/);
  assert.throws(() => generateTrace({ ...base, workload: { type: 'sequential', interArrivalMs: -1 } }), /non-negative/);
  assert.throws(() => generateTrace({ ...base, workload: { type: 'sequential', interArrivalMs: 11 } }), /exceeds duration/);
  assert.throws(() => generateTrace({ ...base, seed: -1 }), /seed must be an integer/);
  assert.throws(() => generateTrace({ ...base, noise: { enabled: true, rate: 0.1 } }), /seed is required/);
  assert.throws(() => generateTrace({ ...base, noise: { enabled: false, rate: 0.1 } }), /must be 0 when noise is disabled/);
  assert.throws(() => generateTrace({ ...base, noise: { enabled: false, rate: 0, seed: 1 } }), /seed must be omitted/);
  assert.throws(() => generateTrace({ ...base, noise: { enabled: true, rate: 0.251, seed: 1 } }), /between 0 and 0.25/);
  assert.throws(() => generateTrace({ ...base, noise: { enabled: true, rate: 0.1, seed: 1, model: 'hidden' } }), /unsupported field/);
  assert.throws(() => generateTrace({ ...base, workload: { type: 'random' } }), /seed is required for random workloads/);
  assert.throws(() => generateTrace({ ...base, workload: { type: 'boundary' } }), /too short/);
  assert.throws(() => generateTrace({ ...base, workload: { type: 'boundary', epsilonMs: 251 } }), /no greater than one quarter/);
});

test('strict request and duration limits bound trace allocation', () => {
  const base = {
    model: 'fixed-window',
    parameters: { limit: TRACE_LIMITS.maxRequestCount, windowMs: 1000 },
    workload: { type: 'burst' },
    durationMs: 1000,
  };

  assert.throws(() => generateTrace({ ...base, requestCount: TRACE_LIMITS.maxRequestCount + 1 }), /requestCount must be/);
  assert.throws(() => generateTrace({ ...base, requestCount: 1, durationMs: TRACE_LIMITS.maxDurationMs + 1 }), /durationMs must be/);
  assert.throws(() => generateTrace({ ...base, requestCount: 1.5 }), /requestCount must be/);

  const maxTrace = generateTrace({ ...base, requestCount: TRACE_LIMITS.maxRequestCount });
  assert.equal(maxTrace.observations.length, TRACE_LIMITS.maxRequestCount);
  assert.equal(validateTrace(maxTrace), true);
});

test('reference models match explicit expected outcomes for all five algorithms', () => {
  const cases = [
    {
      model: 'fixed-window', parameters: { limit: 2, windowMs: 1000 }, timestamps: [0, 999, 1000, 1000],
      accepted: [true, true, true, true],
    },
    {
      model: 'sliding-log', parameters: { limit: 2, windowMs: 1000 }, timestamps: [0, 400, 999, 1000],
      accepted: [true, true, false, true],
    },
    {
      model: 'sliding-counter', parameters: { limit: 2, windowMs: 1000 }, timestamps: [0, 0, 1000, 1500, 1500],
      accepted: [true, true, false, true, false],
    },
    {
      model: 'token-bucket', parameters: { capacity: 1, refillRatePerSecond: 1 }, timestamps: [0, 999, 1000],
      accepted: [true, false, true],
    },
    {
      model: 'leaky-bucket', parameters: { maxQueueSize: 2, leakRatePerSecond: 2 }, timestamps: [0, 0, 499, 500],
      accepted: [true, true, false, true],
    },
  ];

  for (const scenario of cases) {
    const reference = createReferenceModel(scenario.model, scenario.parameters);
    const decisions = scenario.timestamps.map((timestampMs) => reference.process(timestampMs));
    assert.deepEqual(decisions.map(({ accepted }) => accepted), scenario.accepted, scenario.model);
  }
});

test('reference models differentially match production models over every workload and limiter', () => {
  for (const model of limiterNames) {
    for (const workload of [
      { type: 'sequential', interArrivalMs: 17 },
      { type: 'burst' },
      { type: 'steady' },
      { type: 'boundary' },
      { type: 'random' },
    ]) {
      const options = {
        model,
        parameters: configurations[model],
        workload,
        requestCount: 27,
        durationMs: 10_000,
        seed: 1234,
      };
      const trace = generateTrace(options);
      const production = createLimiter(model, configurations[model]);
      const reference = createReferenceModel(model, configurations[model]);

      for (const observation of trace.observations) {
        assert.deepEqual(
          reference.process(observation.timestampMs),
          production.process(observation.timestampMs),
          `${model} / ${workload.type} / ${observation.requestId}`,
        );
      }
    }
  }
});

test('reference package imports no production limiter classes, factory, or algorithm helpers', async () => {
  const referenceDirectory = fileURLToPath(new URL('../src/simulation/reference-models/', import.meta.url));
  const files = await readdir(referenceDirectory);
  const javascriptFiles = files.filter((file) => file.endsWith('.js'));

  for (const file of javascriptFiles) {
    const contents = await readFile(`${referenceDirectory}${file}`, 'utf8');
    const imports = [...contents.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(([, specifier]) => specifier);
    assert.ok(imports.every((specifier) => specifier.startsWith('./')), `${file} imports outside its reference package`);
    assert.doesNotMatch(contents, /createLimiter|BaseLimiter|\.\.\/limiters\//, `${file} reuses production limiter code`);
  }
});
