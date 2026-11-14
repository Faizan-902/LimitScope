import { createLimiter, limiterNames, TRACE_LIMITS, validateTrace } from '../simulation/index.js';
import { RequestValidationError } from './errors.js';

export const API_LIMITS = Object.freeze({
  maxJsonBodyBytes: 256 * 1024,
  maxSimulationRequests: 2_000,
  maxInferenceObservations: 2_000,
  maxInferenceCandidates: 100,
  maxInferenceEvaluations: 25_000,
  maxExperimentCandidates: 20,
  maxExperimentSchedules: 20,
  maxExperimentRequestsPerSchedule: 10,
  maxExperimentEvaluations: 20_000,
  maxBenchmarkListLimit: 100,
});

const PARAMETER_NAMES = Object.freeze({
  'fixed-window': ['limit', 'windowMs'],
  'sliding-log': ['limit', 'windowMs'],
  'sliding-counter': ['limit', 'windowMs'],
  'token-bucket': ['capacity', 'refillRatePerSecond'],
  'leaky-bucket': ['maxQueueSize', 'leakRatePerSecond'],
});

export function requireObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new RequestValidationError(`${name} must be an object`);
}

export function requireOnlyKeys(value, allowedKeys, name) {
  const unknown = Object.keys(value).filter((key) => !allowedKeys.includes(key));
  if (unknown.length) throw new RequestValidationError(`${name} contains unsupported field(s): ${unknown.join(', ')}`);
}

export function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new RequestValidationError(`${name} must be a non-empty string`);
}

export function requireTrace(trace, maxObservations) {
  try {
    validateTrace(trace);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw new RequestValidationError(error.message);
    throw error;
  }
  if (trace.observations.length > maxObservations) {
    throw new RequestValidationError(`trace contains more than ${maxObservations} observations`);
  }
}

export function validateSimulationRequest(body) {
  requireObject(body, 'body');
  requireOnlyKeys(body, ['model', 'parameters', 'requestCount', 'durationMs', 'seed', 'workload', 'noise'], 'body');
  if (!limiterNames.includes(body.model)) throw new RequestValidationError('model must be one of the supported limiter models');
  requireObject(body.parameters, 'parameters');
  const expected = PARAMETER_NAMES[body.model];
  if (Object.keys(body.parameters).length !== expected.length || expected.some((key) => !Object.hasOwn(body.parameters, key))) {
    throw new RequestValidationError(`parameters must contain exactly [${expected.join(', ')}]`);
  }
  try {
    createLimiter(body.model, body.parameters);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw new RequestValidationError(error.message);
    throw error;
  }
  if (!Number.isSafeInteger(body.requestCount) || body.requestCount < 0 || body.requestCount > API_LIMITS.maxSimulationRequests) {
    throw new RequestValidationError(`requestCount must be an integer from 0 through ${API_LIMITS.maxSimulationRequests}`);
  }
  if (!Number.isFinite(body.durationMs) || body.durationMs < 0 || body.durationMs > TRACE_LIMITS.maxDurationMs) {
    throw new RequestValidationError(`durationMs must be between 0 and ${TRACE_LIMITS.maxDurationMs}`);
  }
  if (!Object.hasOwn(body, 'workload')) throw new RequestValidationError('workload is required');
  if (body.seed !== undefined && (!Number.isInteger(body.seed) || body.seed < 0 || body.seed > 0xffff_ffff)) {
    throw new RequestValidationError('seed must be an integer from 0 through 4294967295');
  }
}

export function countSearchCandidates(searchSpace, maxCandidates) {
  requireObject(searchSpace, 'searchSpace');
  const models = Object.keys(searchSpace);
  if (!models.length) throw new RequestValidationError('searchSpace must contain at least one model');
  let total = 0;
  for (const model of models) {
    if (!limiterNames.includes(model)) throw new RequestValidationError(`Unsupported model "${model}"`);
    const grid = searchSpace[model];
    requireObject(grid, `searchSpace.${model}`);
    const names = PARAMETER_NAMES[model];
    const unknown = Object.keys(grid).filter((key) => !names.includes(key));
    const missing = names.filter((key) => !Object.hasOwn(grid, key));
    if (unknown.length || missing.length) throw new RequestValidationError(`searchSpace.${model} must contain exactly [${names.join(', ')}]`);
    let product = 1;
    for (const name of names) {
      const values = grid[name];
      if (!Array.isArray(values) || values.length === 0) throw new RequestValidationError(`searchSpace.${model}.${name} must be a non-empty array`);
      if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value))) throw new RequestValidationError(`searchSpace.${model}.${name} must contain finite numbers`);
      product *= values.length;
    }
    total += product;
    if (total > maxCandidates) throw new RequestValidationError(`searchSpace exceeds the limit of ${maxCandidates} candidates`);
  }
  return total;
}

export function validateApiOperation(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw new RequestValidationError(error.message);
    throw error;
  }
}
