import { performance } from 'node:perf_hooks';
import { generateGroundTruth, generateTrace } from './trace-generation.js';
import { inferTrace } from './inference.js';

export const BENCHMARK_SEED = 20261021;

export const BENCHMARK_SEARCH_SPACE = Object.freeze({
  'fixed-window': Object.freeze({ limit: Object.freeze([1, 2]), windowMs: Object.freeze([100, 200]) }),
  'sliding-log': Object.freeze({ limit: Object.freeze([1, 2]), windowMs: Object.freeze([100, 200]) }),
  'sliding-counter': Object.freeze({ limit: Object.freeze([1, 2]), windowMs: Object.freeze([100, 200]) }),
  'token-bucket': Object.freeze({ capacity: Object.freeze([1.5, 2]), refillRatePerSecond: Object.freeze([7, 10]) }),
  'leaky-bucket': Object.freeze({ maxQueueSize: Object.freeze([2, 3]), leakRatePerSecond: Object.freeze([7, 10]) }),
});

const CASES = Object.freeze([
  { model: 'fixed-window', parameters: { limit: 2, windowMs: 100 }, intervals: [0, 40, 40, 40, 40, 40] },
  { model: 'sliding-log', parameters: { limit: 2, windowMs: 100 }, intervals: [0, 40, 40, 40, 40, 40] },
  { model: 'sliding-counter', parameters: { limit: 2, windowMs: 100 }, intervals: [0, 0, 30, 30, 30, 30] },
  { model: 'token-bucket', parameters: { capacity: 1.5, refillRatePerSecond: 7 }, intervals: [108, 87, 98, 145, 172, 67, 66, 41] },
  { model: 'leaky-bucket', parameters: { maxQueueSize: 2, leakRatePerSecond: 7 }, intervals: [108, 87, 98, 145, 172, 67, 66, 41] },
]);

function sameParameters(left, right) {
  const leftKeys = Object.keys(left).sort();
  return leftKeys.length === Object.keys(right).length
    && leftKeys.every((key) => left[key] === right[key]);
}

function evaluateCase(name, condition, fixture, seed, noise) {
  const requestCount = fixture.intervals.length + 1;
  const durationMs = fixture.intervals.reduce((sum, gap) => sum + gap, 0);
  const traceOptions = {
    model: fixture.model,
    parameters: fixture.parameters,
    workload: { type: 'sequential', interArrivalMs: fixture.intervals },
    requestCount,
    durationMs,
    seed,
    ...(noise ? { noise } : {}),
  };
  const trace = generateTrace(traceOptions);
  const oracle = generateGroundTruth(traceOptions);
  const startedAt = performance.now();
  // Deliberately pass only the observable trace and public search grid to inference.
  const inference = inferTrace({ trace, searchSpace: BENCHMARK_SEARCH_SPACE });
  const inferenceElapsedMs = performance.now() - startedAt;
  const trueCandidate = inference.ranking.find((candidate) => candidate.model === oracle.model && sameParameters(candidate.parameters, oracle.parameters));
  if (!trueCandidate) throw new Error(`Benchmark grid omitted ground truth for ${name}`);
  const bestIds = new Set(inference.bestCandidates.map((candidate) => candidate.candidateId));
  const truthCandidateInBest = bestIds.has(trueCandidate.candidateId);
  const truthModelInBest = inference.ambiguity.bestModels.includes(oracle.model);
  const equivalentGroup = inference.ambiguity.observationalEquivalenceGroups.find((group) => group.candidateIds.includes(trueCandidate.candidateId));
  const trueModelEquivalentCandidates = inference.ranking.filter((candidate) => candidate.model === oracle.model
    && candidate.predictedOutcomes.every((outcome, index) => outcome === trueCandidate.predictedOutcomes[index]));
  const parameterIdentifiable = trueModelEquivalentCandidates.length === 1;
  const trueModelBestConfigurations = inference.bestCandidates.filter((candidate) => candidate.model === oracle.model);
  const parametersRecovered = trueModelBestConfigurations.some((candidate) => sameParameters(candidate.parameters, oracle.parameters));

  return {
    name,
    condition,
    seed,
    trace: { requestCount, workload: trace.metadata.workload, noise: trace.metadata.noise },
    groundTruth: { model: oracle.model, parameters: oracle.parameters },
    inference: {
      topRankedModelAccuracy: truthModelInBest,
      truthCandidateInBest,
      bestCandidateCount: inference.bestCandidates.length,
      ambiguous: inference.bestCandidates.length > 1,
      observationallyAmbiguous: Boolean(equivalentGroup),
      parameterIdentifiable,
      parametersRecovered,
      candidateCount: inference.candidateCount,
      candidateRequestEvaluations: inference.candidateRequestEvaluations,
      topScore: inference.bestCandidates[0].fitScore,
      classification: !truthModelInBest
        ? 'incorrect'
        : inference.bestCandidates.length > 1
          ? (truthCandidateInBest ? 'correct-but-ambiguous' : 'incorrect')
          : (truthCandidateInBest ? 'correct-unique' : 'incorrect'),
      inferenceElapsedMs,
    },
  };
}

/** Metrics accept per-trial facts so their arithmetic is independently testable. */
export function summarizeBenchmarkTrials(trials) {
  if (!Array.isArray(trials) || trials.length === 0) throw new RangeError('trials must be a non-empty array');
  const count = trials.length;
  const tally = (population, predicate) => population.length === 0
    ? null
    : population.filter(predicate).length / population.length;
  const distinguishable = trials.filter((trial) => !trial.observationallyAmbiguous);
  const observationallyAmbiguous = trials.filter((trial) => trial.observationallyAmbiguous);
  const identifiable = trials.filter((trial) => trial.parameterIdentifiable);
  const classifications = Object.fromEntries(['incorrect', 'correct-but-ambiguous', 'correct-unique'].map((name) => [
    name,
    trials.filter((trial) => trial.classification === name).length,
  ]));
  return {
    trialCount: count,
    topRankedModelAccuracy: tally(trials, (trial) => trial.topRankedModelAccuracy),
    parameterRecoveryAccuracyWhenIdentifiable: tally(identifiable, (trial) => trial.parametersRecovered),
    parameterIdentifiableCases: identifiable.length,
    parameterNotDeterminedCases: count - identifiable.length,
    ambiguityRate: tally(trials, (trial) => trial.ambiguous),
    accuracyOnDistinguishableCases: tally(distinguishable, (trial) => trial.topRankedModelAccuracy),
    distinguishableCases: distinguishable.length,
    accuracyOnObservationallyAmbiguousCases: tally(observationallyAmbiguous, (trial) => trial.topRankedModelAccuracy),
    observationallyAmbiguousCases: observationallyAmbiguous.length,
    classifications,
    averageCandidateCount: trials.reduce((sum, trial) => sum + trial.candidateCount, 0) / count,
    totalCandidateRequestEvaluations: trials.reduce((sum, trial) => sum + trial.candidateRequestEvaluations, 0),
    averageCandidateRequestEvaluations: trials.reduce((sum, trial) => sum + trial.candidateRequestEvaluations, 0) / count,
  };
}

/** Run the fixed, small, seeded benchmark suite. Timing is local and will vary by machine/load. */
export function runBenchmarks() {
  const trials = [];
  CASES.forEach((fixture, index) => {
    const seed = BENCHMARK_SEED + index;
    trials.push(evaluateCase(`${fixture.model}-clean`, 'clean', fixture, seed));
    trials.push(evaluateCase(`${fixture.model}-noisy`, 'noisy', fixture, seed, {
      enabled: true,
      rate: 0.1,
      seed: BENCHMARK_SEED + 100 + index,
    }));
  });
  const ambiguousFixture = { model: 'fixed-window', parameters: { limit: 2, windowMs: 100 }, intervals: [] };
  trials.push(evaluateCase('single-request-ambiguous', 'ambiguous', ambiguousFixture, BENCHMARK_SEED + 200));
  const summary = summarizeBenchmarkTrials(trials.map((trial) => ({
    topRankedModelAccuracy: trial.inference.topRankedModelAccuracy,
    observationallyAmbiguous: trial.inference.observationallyAmbiguous,
    parameterIdentifiable: trial.inference.parameterIdentifiable,
    parametersRecovered: trial.inference.parametersRecovered,
    ambiguous: trial.inference.ambiguous,
    classification: trial.inference.classification,
    candidateCount: trial.inference.candidateCount,
    candidateRequestEvaluations: trial.inference.candidateRequestEvaluations,
  })));
  return {
    schemaVersion: 1,
    seed: BENCHMARK_SEED,
    searchSpace: BENCHMARK_SEARCH_SPACE,
    methodology: {
      cases: 'Five fixed-seed model schedules, each run clean and with 10% seeded observation noise, plus a one-request observationally ambiguous case.',
      accuracy: 'A model is correct when it appears among tied-best models; the benchmark never uses alphabetical tie order as evidence.',
      parameterIdentifiability: 'The true model parameters are identifiable when no other supplied configuration for that model predicts the same accept/reject sequence on the trace.',
      ambiguityClassification: 'Correct-but-ambiguous requires the exact truth candidate among multiple tied-best candidates. Incorrect means the true model is absent from the tied-best models or the truth candidate is absent from a unique best result.',
      executionTime: 'inferenceElapsedMs is a local performance.now measurement; it is machine- and load-dependent, not a benchmark guarantee.',
    },
    summary,
    trials,
  };
}
