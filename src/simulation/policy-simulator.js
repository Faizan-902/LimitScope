import { createLimiter } from './limiters/index.js';
import { VirtualClock } from './clock.js';

/**
 * Simulates a client workload with and without the recommended client policy pacing
 * to evaluate rejection reduction and throughput behavior.
 */
export function simulatePolicy({
  model = 'fixed-window',
  parameters = { limit: 10, windowMs: 1000 },
  policy = {},
  workload = { count: 30, arrivalPattern: 'burst_then_steady' },
} = {}) {
  const clock = new VirtualClock();
  const limiterNaive = createLimiter(model, parameters);
  const limiterPaced = createLimiter(model, parameters);

  const requestCount = Math.min(100, Math.max(5, workload.count ?? 20));
  const suggestedIntervalMs = policy.suggestedIntervalMs?.value ?? 100;

  // 1. Naive Unpaced Run: e.g. bursts arrive quickly with small 10ms jitter
  const naiveTimestamps = [];
  let tNaive = 0;
  for (let i = 0; i < requestCount; i += 1) {
    if (i < 10) {
      tNaive += 5; // initial burst
    } else {
      tNaive += 30; // fast requests
    }
    naiveTimestamps.push(tNaive);
  }

  let naiveAccepted = 0;
  let naiveRejected = 0;
  const naiveOutcomes = [];

  for (const timeMs of naiveTimestamps) {
    clock.advanceTo(timeMs);
    const decision = limiterNaive.process(timeMs);
    if (decision.accepted) naiveAccepted += 1;
    else naiveRejected += 1;
    naiveOutcomes.push(decision.accepted);
  }

  // 2. Paced Client Policy Run: requests spaced by suggestedIntervalMs
  const clockPaced = new VirtualClock();
  const pacedTimestamps = [];
  let tPaced = 0;
  for (let i = 0; i < requestCount; i += 1) {
    tPaced += suggestedIntervalMs;
    pacedTimestamps.push(tPaced);
  }

  let pacedAccepted = 0;
  let pacedRejected = 0;
  const pacedOutcomes = [];

  for (const timeMs of pacedTimestamps) {
    clockPaced.advanceTo(timeMs);
    const decision = limiterPaced.process(timeMs);
    if (decision.accepted) pacedAccepted += 1;
    else pacedRejected += 1;
    pacedOutcomes.push(decision.accepted);
  }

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
      durationMs: naiveTimestamps.at(-1) ?? 0,
    },
    paced: {
      accepted: pacedAccepted,
      rejected: pacedRejected,
      rejectionRate: pacedRejectionRate,
      durationMs: pacedTimestamps.at(-1) ?? 0,
    },
    improvement: {
      rejectionsAvoided: Math.max(0, naiveRejected - pacedRejected),
      rejectionRateReduction: Math.max(0, naiveRejectionRate - pacedRejectionRate),
    },
    note: 'Results are simulated based on discrete-event virtual time and the inferred candidate model; actual provider behavior may vary.',
  };
}
