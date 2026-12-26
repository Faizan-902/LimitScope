import { createLimiter } from './limiters/index.js';
import { TRACE_LIMITS } from './trace-generation.js';

/**
 * Simulates a client workload with and without the recommended client policy pacing
 * to evaluate rejection reduction and throughput behavior.
 */
export function simulatePolicy({
  model = 'fixed-window',
  parameters = { limit: 10, windowMs: 1000 },
  policy = {},
  workload = {},
} = {}) {
  if (!workload || typeof workload !== 'object' || Array.isArray(workload)) {
    throw new TypeError('workload must be an object');
  }
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new TypeError('policy must be an object');
  }
  const unsupportedWorkloadKeys = Object.keys(workload).filter((key) => !['count', 'arrivalPattern'].includes(key));
  if (unsupportedWorkloadKeys.length > 0) {
    throw new TypeError(`workload contains unsupported field(s): ${unsupportedWorkloadKeys.join(', ')}`);
  }
  if (workload.arrivalPattern !== undefined && workload.arrivalPattern !== 'burst_then_steady') {
    throw new RangeError('workload.arrivalPattern must be burst_then_steady');
  }
  const requestCount = workload.count === undefined ? 30 : workload.count;
  if (!Number.isSafeInteger(requestCount) || requestCount < 1 || requestCount > 100) {
    throw new RangeError('workload.count must be an integer from 1 through 100');
  }
  const suggestedIntervalMs = policy.suggestedIntervalMs === undefined ? 100 : policy.suggestedIntervalMs?.value;
  if (!Number.isFinite(suggestedIntervalMs) || suggestedIntervalMs <= 0) {
    throw new RangeError('policy.suggestedIntervalMs.value must be a positive finite number');
  }
  const pacedDurationMs = (requestCount - 1) * suggestedIntervalMs;
  if (pacedDurationMs > TRACE_LIMITS.maxDurationMs) {
    throw new RangeError(`Policy simulation duration cannot exceed ${TRACE_LIMITS.maxDurationMs} milliseconds`);
  }
  const limiterNaive = createLimiter(model, parameters);
  const limiterPaced = createLimiter(model, parameters);
  let naiveDurationMs = 0;
  let naiveAccepted = 0;
  let pacedAccepted = 0;

  for (let i = 0; i < requestCount; i += 1) {
    if (i > 0) naiveDurationMs += i < 10 ? 5 : 30;
    if (limiterNaive.process(naiveDurationMs).accepted) naiveAccepted += 1;
    if (limiterPaced.process(i * suggestedIntervalMs).accepted) pacedAccepted += 1;
  }

  const naiveRejected = requestCount - naiveAccepted;
  const pacedRejected = requestCount - pacedAccepted;
  const naiveRejectionRate = naiveRejected / requestCount;
  const pacedRejectionRate = pacedRejected / requestCount;

  return {
    model,
    parameters,
    requestCount,
    suggestedIntervalMs,
    naive: {
      accepted: naiveAccepted,
      rejected: naiveRejected,
      rejectionRate: naiveRejectionRate,
      durationMs: naiveDurationMs,
    },
    paced: {
      accepted: pacedAccepted,
      rejected: pacedRejected,
      rejectionRate: pacedRejectionRate,
      durationMs: pacedDurationMs,
    },
    improvement: {
      rejectionsAvoided: naiveRejected - pacedRejected,
      rejectionRateReduction: naiveRejectionRate - pacedRejectionRate,
      isRegression: pacedRejected > naiveRejected,
    },
    note: 'Results are simulated based on discrete-event virtual time and the selected model and parameters; actual provider behavior may vary.',
  };
}
