import { createLimiter, limiterNames } from './limiters/index.js';
import { validateTrace } from './trace-generation.js';

// These fixed caps bound both simulation work and the size of returned predictions.
export const INFERENCE_LIMITS = Object.freeze({
  maxCandidates: 500,
  maxObservations: 5_000,
  maxCandidateRequestEvaluations: 100_000,
  maxResultCandidates: 500,
  maxPredictedOutcomes: 100_000,
});

const PARAMETER_NAMES = Object.freeze({
  'fixed-window': ['limit', 'windowMs'],
  'sliding-log': ['limit', 'windowMs'],
  'sliding-counter': ['limit', 'windowMs'],
  'token-bucket': ['capacity', 'refillRatePerSecond'],
  'leaky-bucket': ['maxQueueSize', 'leakRatePerSecond'],
});

function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

function canonicalNumber(value) {
  return Object.is(value, -0) ? '0' : String(value);
}

function validateLimits(limits) {
  assertObject(limits, 'limits');
  const unknown = Object.keys(limits).filter((key) => !Object.hasOwn(INFERENCE_LIMITS, key));
  if (unknown.length) throw new TypeError(`limits contains unsupported field(s): ${unknown.join(', ')}`);
  const result = { ...INFERENCE_LIMITS, ...limits };
  for (const [name, value] of Object.entries(result)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`limits.${name} must be a positive safe integer`);
    if (value > INFERENCE_LIMITS[name]) throw new RangeError(`limits.${name} cannot exceed the hard limit ${INFERENCE_LIMITS[name]}`);
  }
  return result;
}

function prepareCandidates(searchSpace, limits) {
  assertObject(searchSpace, 'searchSpace');
  const models = Object.keys(searchSpace);
  if (models.length === 0) throw new RangeError('searchSpace must contain at least one model');
  for (const model of models) {
    if (!limiterNames.includes(model)) throw new RangeError(`Unsupported model "${model}"`);
  }

  // Preflight the Cartesian-product size before allocating any candidate configurations.
  let candidateCount = 0;
  const grids = [];
  for (const model of models) {
    const grid = searchSpace[model];
    assertObject(grid, `searchSpace.${model}`);
    const names = PARAMETER_NAMES[model];
    const extra = Object.keys(grid).filter((key) => !names.includes(key));
    const missing = names.filter((key) => !Object.hasOwn(grid, key));
    if (extra.length || missing.length) {
      throw new TypeError(`searchSpace.${model} must contain exactly [${names.join(', ')}] (missing: ${missing.join(', ') || 'none'}; unsupported: ${extra.join(', ') || 'none'})`);
    }
    let combinations = 1;
    for (const name of names) {
      const values = grid[name];
      if (!Array.isArray(values) || values.length === 0) throw new RangeError(`searchSpace.${model}.${name} must be a non-empty array`);
      if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new TypeError(`Every value in searchSpace.${model}.${name} must be a finite number`);
      }
      if (new Set(values.map(canonicalNumber)).size !== values.length) {
        throw new RangeError(`searchSpace.${model}.${name} cannot contain duplicate values`);
      }
      combinations *= values.length;
    }
    candidateCount += combinations;
    if (candidateCount > limits.maxCandidates || candidateCount > limits.maxResultCandidates) {
      throw new RangeError(`Candidate search has ${candidateCount} or more configurations; limit is ${Math.min(limits.maxCandidates, limits.maxResultCandidates)}`);
    }
    grids.push({ model, names, grid, combinations });
  }

  const candidates = [];
  for (const { model, names, grid } of grids) {
    const parameters = {};
    function enumerate(index) {
      if (index === names.length) {
        // Factory construction is the source of truth for valid model parameter values.
        createLimiter(model, parameters);
        const copy = { ...parameters };
        candidates.push({
          candidateId: `${model}:${names.map((name) => `${name}=${canonicalNumber(copy[name])}`).join(',')}`,
          model,
          parameters: copy,
        });
        return;
      }
      const name = names[index];
      for (const value of grid[name]) {
        parameters[name] = value;
        enumerate(index + 1);
      }
    }
    enumerate(0);
  }
  return candidates;
}

function compareCandidate(left, right) {
  if (left.mismatchCount !== right.mismatchCount) return left.mismatchCount - right.mismatchCount;
  const modelOrder = left.model < right.model ? -1 : left.model > right.model ? 1 : 0;
  if (modelOrder) return modelOrder;
  return left.candidateId < right.candidateId ? -1 : left.candidateId > right.candidateId ? 1 : 0;
}

/**
 * Fit the caller-supplied finite candidate grid to observable trace outcomes.
 * Scores are agreement fractions, not probabilities or confidence estimates.
 */
export function inferTrace({ trace, searchSpace, limits: requestedLimits = {} } = {}) {
  const limits = validateLimits(requestedLimits);
  validateTrace(trace);
  if (trace.observations.length === 0) throw new RangeError('Inference requires at least one trace observation');
  if (trace.observations.length > limits.maxObservations) {
    throw new RangeError(`Trace has ${trace.observations.length} observations; limit is ${limits.maxObservations}`);
  }

  const candidates = prepareCandidates(searchSpace, limits);
  const evaluationCount = candidates.length * trace.observations.length;
  if (evaluationCount > limits.maxCandidateRequestEvaluations) {
    throw new RangeError(`Search requires ${evaluationCount} candidate-request evaluations; limit is ${limits.maxCandidateRequestEvaluations}`);
  }
  if (evaluationCount > limits.maxPredictedOutcomes) {
    throw new RangeError(`Search would return ${evaluationCount} predicted outcomes; limit is ${limits.maxPredictedOutcomes}`);
  }

  const scored = candidates.map((candidate) => {
    const limiter = createLimiter(candidate.model, candidate.parameters);
    const predictedOutcomes = [];
    let mismatches = 0;
    let predictedAcceptanceWhenObservedRejection = 0;
    let predictedRejectionWhenObservedAcceptance = 0;
    for (const observation of trace.observations) {
      const predicted = limiter.process(observation.timestampMs).accepted;
      predictedOutcomes.push(predicted);
      if (predicted !== observation.accepted) mismatches += 1;
      if (predicted && !observation.accepted) predictedAcceptanceWhenObservedRejection += 1;
      if (!predicted && observation.accepted) predictedRejectionWhenObservedAcceptance += 1;
    }
    const matchingObservations = trace.observations.length - mismatches;
    return {
      ...candidate,
      matchingObservations,
      mismatchCount: mismatches,
      mismatchRate: mismatches / trace.observations.length,
      fitScore: matchingObservations / trace.observations.length,
      predictedAcceptanceWhenObservedRejection,
      predictedRejectionWhenObservedAcceptance,
      predictedOutcomes,
    };
  }).sort(compareCandidate);

  const bestMismatchCount = scored[0].mismatchCount;
  const tiedBest = scored.filter((candidate) => candidate.mismatchCount === bestMismatchCount);
  const bestModels = [...new Set(tiedBest.map((candidate) => candidate.model))].sort();
  const bestConfigurationsByModel = Object.fromEntries(bestModels.map((model) => [
    model,
    tiedBest.filter((candidate) => candidate.model === model).map((candidate) => candidate.candidateId),
  ]));

  const equivalenceMap = new Map();
  for (const candidate of scored) {
    const key = candidate.predictedOutcomes.map((outcome) => outcome ? '1' : '0').join('');
    const ids = equivalenceMap.get(key) ?? [];
    ids.push(candidate.candidateId);
    equivalenceMap.set(key, ids);
  }
  const observationalEquivalenceGroups = [...equivalenceMap.values()]
    .filter((ids) => ids.length > 1)
    .map((candidateIds) => ({ candidateIds, predictionsIdentical: true }));

  return {
    observationCount: trace.observations.length,
    candidateCount: scored.length,
    candidateRequestEvaluations: evaluationCount,
    ranking: scored,
    bestCandidates: tiedBest.map(({ candidateId, model, parameters, matchingObservations, mismatchCount, mismatchRate, fitScore }) => ({
      candidateId, model, parameters, matchingObservations, mismatchCount, mismatchRate, fitScore,
    })),
    ambiguity: {
      modelAmbiguity: bestModels.length > 1,
      bestModels,
      parameterAmbiguity: Object.fromEntries(bestModels.map((model) => [
        model,
        bestConfigurationsByModel[model].length > 1,
      ])),
      bestConfigurationsByModel,
      observationalEquivalenceGroups,
    },
    limits,
  };
}
