import { createLimiter, limiterNames } from './limiters/index.js';
import { inferTrace, INFERENCE_LIMITS } from './inference.js';
import { TRACE_LIMITS, validateTrace } from './trace-generation.js';

export const EXPERIMENT_LIMITS = Object.freeze({
  maxCandidates: 50,
  maxSchedules: 40,
  maxRequestsPerSchedule: 20,
  maxCandidateRequestEvaluations: 100_000,
  maxFollowUpDurationMs: 86_400_000,
});

const PARAMETER_NAMES = Object.freeze({
  'fixed-window': ['limit', 'windowMs'],
  'sliding-log': ['limit', 'windowMs'],
  'sliding-counter': ['limit', 'windowMs'],
  'token-bucket': ['capacity', 'refillRatePerSecond'],
  'leaky-bucket': ['maxQueueSize', 'leakRatePerSecond'],
});

const DEFAULT_OPTIONS = Object.freeze({
  maxMismatchDelta: 0,
  maxCandidates: 20,
  maxSchedules: 20,
  requestsPerSchedule: 4,
  steadySpacingMs: 10,
  maxCandidateRequestEvaluations: 50_000,
  maxFollowUpDurationMs: 60_000,
});

function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

function normalizedNumber(value) {
  return Object.is(value, -0) ? '0' : String(value);
}

function validateOptions(options = {}) {
  assertObject(options, 'options');
  const accepted = Object.keys(DEFAULT_OPTIONS).concat('boundaryEpsilonMs');
  const extra = Object.keys(options).filter((key) => !accepted.includes(key));
  if (extra.length) throw new TypeError(`options contains unsupported field(s): ${extra.join(', ')}`);
  const result = { ...DEFAULT_OPTIONS, ...options };
  for (const key of ['maxCandidates', 'maxSchedules', 'requestsPerSchedule', 'maxCandidateRequestEvaluations', 'maxFollowUpDurationMs']) {
    if (!Number.isSafeInteger(result[key]) || result[key] <= 0) throw new RangeError(`options.${key} must be a positive safe integer`);
    const hardLimitName = key === 'requestsPerSchedule' ? 'maxRequestsPerSchedule' : key;
    if (result[key] > EXPERIMENT_LIMITS[hardLimitName]) throw new RangeError(`options.${key} cannot exceed ${EXPERIMENT_LIMITS[hardLimitName]}`);
  }
  if (!Number.isSafeInteger(result.maxMismatchDelta) || result.maxMismatchDelta < 0) {
    throw new RangeError('options.maxMismatchDelta must be a non-negative safe integer');
  }
  if (!Number.isFinite(result.steadySpacingMs) || result.steadySpacingMs <= 0) {
    throw new RangeError('options.steadySpacingMs must be a positive finite number');
  }
  if (result.boundaryEpsilonMs !== undefined && (!Number.isFinite(result.boundaryEpsilonMs) || result.boundaryEpsilonMs <= 0)) {
    throw new RangeError('options.boundaryEpsilonMs must be a positive finite number');
  }
  if (result.requestsPerSchedule < 3) throw new RangeError('options.requestsPerSchedule must be at least 3 to include boundary schedules');
  return result;
}

function candidateId(model, parameters) {
  return `${model}:${PARAMETER_NAMES[model].map((name) => `${name}=${normalizedNumber(parameters[name])}`).join(',')}`;
}

function expandSearchSpace(searchSpace, maxCandidates) {
  assertObject(searchSpace, 'searchSpace');
  const models = Object.keys(searchSpace);
  if (!models.length) throw new RangeError('searchSpace must contain at least one model');
  const grids = [];
  let count = 0;
  for (const model of models) {
    if (!limiterNames.includes(model)) throw new RangeError(`Unsupported model "${model}"`);
    const grid = searchSpace[model];
    assertObject(grid, `searchSpace.${model}`);
    const names = PARAMETER_NAMES[model];
    const extras = Object.keys(grid).filter((name) => !names.includes(name));
    const missing = names.filter((name) => !Object.hasOwn(grid, name));
    if (extras.length || missing.length) throw new TypeError(`searchSpace.${model} must contain exactly [${names.join(', ')}]`);
    let product = 1;
    for (const name of names) {
      const values = grid[name];
      if (!Array.isArray(values) || !values.length) throw new RangeError(`searchSpace.${model}.${name} must be a non-empty array`);
      if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new TypeError(`searchSpace.${model}.${name} values must be finite numbers`);
      if (new Set(values.map(normalizedNumber)).size !== values.length) throw new RangeError(`searchSpace.${model}.${name} contains duplicate values`);
      product *= values.length;
    }
    count += product;
    if (count > Math.min(maxCandidates, EXPERIMENT_LIMITS.maxCandidates)) {
      throw new RangeError(`Candidate search exceeds the limit of ${Math.min(maxCandidates, EXPERIMENT_LIMITS.maxCandidates)}`);
    }
    grids.push({ model, names, grid });
  }
  const candidates = [];
  for (const { model, names, grid } of grids) {
    const parameters = {};
    function add(index) {
      if (index === names.length) {
        createLimiter(model, parameters);
        const copy = { ...parameters };
        candidates.push({ candidateId: candidateId(model, copy), model, parameters: copy });
        return;
      }
      const name = names[index];
      for (const value of grid[name]) {
        parameters[name] = value;
        add(index + 1);
      }
    }
    add(0);
  }
  return candidates;
}

function candidatesFromInference(result, options) {
  assertObject(result, 'inferenceResult');
  if (!Array.isArray(result.ranking) || result.ranking.length === 0) throw new TypeError('inferenceResult.ranking must be a non-empty array');
  if (result.ranking.length > Math.min(options.maxCandidates, EXPERIMENT_LIMITS.maxCandidates)) {
    throw new RangeError('inferenceResult candidate count exceeds the experiment-selection limit');
  }
  const ranking = result.ranking.map((entry) => {
    assertObject(entry, 'inferenceResult ranking entry');
    if (!limiterNames.includes(entry.model)) throw new RangeError(`Unsupported candidate model "${entry.model}"`);
    const expected = PARAMETER_NAMES[entry.model];
    assertObject(entry.parameters, 'inference candidate parameters');
    if (Object.keys(entry.parameters).length !== expected.length || expected.some((name) => !Object.hasOwn(entry.parameters, name))) {
      throw new TypeError(`Candidate parameters for ${entry.model} must contain exactly [${expected.join(', ')}]`);
    }
    createLimiter(entry.model, entry.parameters);
    if (entry.candidateId !== undefined && typeof entry.candidateId !== 'string') throw new TypeError('candidateId must be a string');
    return { candidateId: entry.candidateId ?? candidateId(entry.model, entry.parameters), model: entry.model, parameters: { ...entry.parameters }, mismatchCount: entry.mismatchCount };
  });
  const ids = new Set();
  const configurations = new Set();
  for (const candidate of ranking) {
    const configKey = `${candidate.model}:${PARAMETER_NAMES[candidate.model].map((name) => `${name}=${normalizedNumber(candidate.parameters[name])}`).join(',')}`;
    if (ids.has(candidate.candidateId) || configurations.has(configKey)) {
      throw new RangeError('inferenceResult contains duplicate candidate IDs or configurations');
    }
    ids.add(candidate.candidateId);
    configurations.add(configKey);
  }
  return ranking;
}

function scoreCandidates(candidates, trace) {
  return candidates.map((candidate) => {
    const limiter = createLimiter(candidate.model, candidate.parameters);
    let mismatchCount = 0;
    for (const observation of trace.observations) {
      if (limiter.process(observation.timestampMs).accepted !== observation.accepted) mismatchCount += 1;
    }
    return { ...candidate, mismatchCount };
  });
}

function candidateIntervals(candidate) {
  if (['fixed-window', 'sliding-log', 'sliding-counter'].includes(candidate.model)) return [candidate.parameters.windowMs];
  if (candidate.model === 'token-bucket') return [1000 / candidate.parameters.refillRatePerSecond];
  return [1000 / candidate.parameters.leakRatePerSecond];
}

function buildSchedules(trace, candidates, options) {
  const startMs = trace.observations.at(-1).timestampMs;
  const maxTimeMs = Math.min(TRACE_LIMITS.maxDurationMs, startMs + options.maxFollowUpDurationMs);
  if (!Number.isFinite(maxTimeMs)) throw new RangeError('Experiment horizon is not representable');
  const requestCount = options.requestsPerSchedule;
  const schedules = [{
    scheduleId: 'burst', type: 'burst', timestampsMs: Array(requestCount).fill(startMs),
  }];
  const steadyTimes = Array.from({ length: requestCount }, (_, index) => startMs + (index * options.steadySpacingMs));
  if (steadyTimes.at(-1) > maxTimeMs) throw new RangeError('Steady schedule exceeds maxFollowUpDurationMs');
  schedules.push({ scheduleId: 'steady', type: 'steady', timestampsMs: steadyTimes });

  const periods = [...new Set(candidates.flatMap(candidateIntervals))].sort((a, b) => a - b);
  for (const periodMs of periods) {
    if (!Number.isFinite(periodMs) || periodMs <= 0) continue;
    const epsilonMs = Math.min(options.boundaryEpsilonMs ?? 1, periodMs / 4);
    let boundaryMs;
    const windowModels = candidates.some((candidate) => ['fixed-window', 'sliding-log', 'sliding-counter'].includes(candidate.model)
      && candidateIntervals(candidate)[0] === periodMs);
    if (windowModels) {
      boundaryMs = (Math.floor(startMs / periodMs) + 1) * periodMs;
      if (boundaryMs - epsilonMs < startMs) boundaryMs += periodMs;
    } else {
      boundaryMs = startMs + periodMs;
    }
    const timestampsMs = [boundaryMs - epsilonMs, boundaryMs, boundaryMs + epsilonMs];
    if (timestampsMs[0] < startMs) timestampsMs[0] = startMs;
    if (timestampsMs.at(-1) > maxTimeMs) continue;
    const token = normalizedNumber(periodMs);
    schedules.push({ scheduleId: `boundary-${token}`, type: 'boundary', boundaryIntervalMs: periodMs, timestampsMs });
  }
  if (schedules.length > Math.min(options.maxSchedules, EXPERIMENT_LIMITS.maxSchedules)) {
    throw new RangeError(`Generated ${schedules.length} schedules; limit is ${Math.min(options.maxSchedules, EXPERIMENT_LIMITS.maxSchedules)}`);
  }
  return schedules;
}

function outcomeKey(outcomes) {
  return outcomes.map((outcome) => outcome ? '1' : '0').join('');
}

function simulate(candidate, trace, timestampsMs) {
  const limiter = createLimiter(candidate.model, candidate.parameters);
  for (const observation of trace.observations) limiter.process(observation.timestampMs);
  return timestampsMs.map((timestampMs) => limiter.process(timestampMs).accepted);
}

function evaluateSchedule(schedule, candidates, trace) {
  const predictions = candidates.map((candidate) => ({
    candidateId: candidate.candidateId,
    model: candidate.model,
    parameters: candidate.parameters,
    outcomes: simulate(candidate, trace, schedule.timestampsMs),
  }));
  const outcomeGroups = new Map();
  for (const prediction of predictions) {
    const key = outcomeKey(prediction.outcomes);
    const group = outcomeGroups.get(key) ?? [];
    group.push(prediction.candidateId);
    outcomeGroups.set(key, group);
  }
  const totalPairs = (candidates.length * (candidates.length - 1)) / 2;
  const withinGroupPairs = [...outcomeGroups.values()].reduce((sum, ids) => sum + ((ids.length * (ids.length - 1)) / 2), 0);
  const separatedPairs = totalPairs - withinGroupPairs;
  const separationScore = totalPairs === 0 ? 0 : separatedPairs / totalPairs;
  const distinguishes = [...outcomeGroups.values()].length > 1;
  return {
    ...schedule,
    separationScore,
    separatedCandidatePairs: separatedPairs,
    totalCandidatePairs: totalPairs,
    distinguishes,
    outcomeGroups: [...outcomeGroups.entries()].map(([key, candidateIds]) => ({
      outcomes: [...key].map((bit) => bit === '1'),
      candidateIds,
    })),
    predictions,
  };
}

function compareExperiments(left, right) {
  if (left.separationScore !== right.separationScore) return right.separationScore - left.separationScore;
  if (left.timestampsMs.length !== right.timestampsMs.length) return left.timestampsMs.length - right.timestampsMs.length;
  if (left.type !== right.type) return left.type < right.type ? -1 : 1;
  return left.scheduleId < right.scheduleId ? -1 : left.scheduleId > right.scheduleId ? 1 : 0;
}

/** Select a bounded next request schedule from a finite inference candidate set. */
export function selectExperiment({ trace, searchSpace, inferenceResult, options: requestedOptions = {} } = {}) {
  const options = validateOptions(requestedOptions);
  if (Boolean(searchSpace) === Boolean(inferenceResult)) throw new TypeError('Provide exactly one of searchSpace or inferenceResult');
  validateTrace(trace);
  if (trace.observations.length === 0) throw new RangeError('Experiment selection requires at least one observed request');
  if (trace.observations.length > INFERENCE_LIMITS.maxObservations) throw new RangeError('Trace exceeds the inference observation limit');

  const allCandidates = searchSpace
    ? expandSearchSpace(searchSpace, options.maxCandidates)
    : candidatesFromInference(inferenceResult, options);
  const allSchedules = buildSchedules(trace, allCandidates, options);
  const conservativeWork = allCandidates.length * trace.observations.length
    + allSchedules.reduce((sum, schedule) => sum + (allCandidates.length * (trace.observations.length + schedule.timestampsMs.length)), 0);
  if (conservativeWork > Math.min(options.maxCandidateRequestEvaluations, EXPERIMENT_LIMITS.maxCandidateRequestEvaluations)) {
    throw new RangeError(`Selection requires up to ${conservativeWork} candidate-request evaluations; limit is ${Math.min(options.maxCandidateRequestEvaluations, EXPERIMENT_LIMITS.maxCandidateRequestEvaluations)}`);
  }

  const inference = searchSpace ? inferTrace({
    trace,
    searchSpace,
    limits: {
      maxCandidates: allCandidates.length,
      maxResultCandidates: allCandidates.length,
      maxObservations: INFERENCE_LIMITS.maxObservations,
      maxCandidateRequestEvaluations: options.maxCandidateRequestEvaluations,
      maxPredictedOutcomes: INFERENCE_LIMITS.maxPredictedOutcomes,
    },
  }) : null;
  const ranking = inference ? inference.ranking : scoreCandidates(allCandidates, trace);
  const bestMismatchCount = Math.min(...ranking.map((candidate) => candidate.mismatchCount));
  const plausibleCandidates = ranking.filter((candidate) => candidate.mismatchCount <= bestMismatchCount + options.maxMismatchDelta);
  if (plausibleCandidates.length > options.maxCandidates) throw new RangeError('Plausible candidate count exceeds the experiment-selection limit');
  const plausiblePeriods = new Set(plausibleCandidates.flatMap(candidateIntervals).map(normalizedNumber));
  const schedules = allSchedules.filter((schedule) => schedule.type !== 'boundary' || plausiblePeriods.has(normalizedNumber(schedule.boundaryIntervalMs)));
  const evaluationCount = allCandidates.length * trace.observations.length
    + schedules.reduce((sum, schedule) => sum + (plausibleCandidates.length * (trace.observations.length + schedule.timestampsMs.length)), 0);
  if (evaluationCount > Math.min(options.maxCandidateRequestEvaluations, EXPERIMENT_LIMITS.maxCandidateRequestEvaluations)) {
    throw new RangeError(`Selection requires ${evaluationCount} candidate-request evaluations; limit is ${Math.min(options.maxCandidateRequestEvaluations, EXPERIMENT_LIMITS.maxCandidateRequestEvaluations)}`);
  }

  const evaluated = schedules.map((schedule) => evaluateSchedule(schedule, plausibleCandidates, trace)).sort(compareExperiments);
  const recommended = evaluated[0];
  return {
    candidateCount: plausibleCandidates.length,
    plausibleCandidateIds: plausibleCandidates.map((candidate) => candidate.candidateId),
    inferenceCandidateCount: ranking.length,
    inferenceSummary: {
      bestCandidateIds: ranking.filter((candidate) => candidate.mismatchCount === bestMismatchCount).map((candidate) => candidate.candidateId),
      bestMismatchCount,
    },
    testedScheduleCount: evaluated.length,
    candidateRequestEvaluations: evaluationCount,
    noDistinguishingExperiment: !recommended.distinguishes,
    recommendation: recommended,
    experiments: evaluated,
    options,
  };
}
