import { generateTrace } from '../../src/simulation/index.js';

export const trace = generateTrace({
  model: 'fixed-window',
  parameters: { limit: 1, windowMs: 100 },
  workload: { type: 'burst' },
  requestCount: 3,
  durationMs: 0,
});

export const inferencePayload = {
  id: '1b5d4335-4252-48f4-9ad0-f4c5bf7206bd',
  createdAt: '2026-10-21T00:00:00.000Z',
  traceHash: 'a'.repeat(64),
  result: {
    observationCount: 3,
    candidateCount: 3,
    candidateRequestEvaluations: 9,
    ranking: [
      { candidateId: 'fixed-window:limit=1,windowMs=100', model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, matchingObservations: 3, mismatchCount: 0, mismatchRate: 0, fitScore: 1, predictedOutcomes: [true, false, false] },
      { candidateId: 'fixed-window:limit=1,windowMs=50', model: 'fixed-window', parameters: { limit: 1, windowMs: 50 }, matchingObservations: 3, mismatchCount: 0, mismatchRate: 0, fitScore: 1, predictedOutcomes: [true, false, false] },
      { candidateId: 'sliding-log:limit=1,windowMs=100', model: 'sliding-log', parameters: { limit: 1, windowMs: 100 }, matchingObservations: 3, mismatchCount: 0, mismatchRate: 0, fitScore: 1, predictedOutcomes: [true, false, false] },
    ],
    bestCandidates: [
      { candidateId: 'fixed-window:limit=1,windowMs=100', model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, matchingObservations: 3, mismatchCount: 0, mismatchRate: 0, fitScore: 1 },
      { candidateId: 'fixed-window:limit=1,windowMs=50', model: 'fixed-window', parameters: { limit: 1, windowMs: 50 }, matchingObservations: 3, mismatchCount: 0, mismatchRate: 0, fitScore: 1 },
      { candidateId: 'sliding-log:limit=1,windowMs=100', model: 'sliding-log', parameters: { limit: 1, windowMs: 100 }, matchingObservations: 3, mismatchCount: 0, mismatchRate: 0, fitScore: 1 },
    ],
    ambiguity: {
      modelAmbiguity: true,
      bestModels: ['fixed-window', 'sliding-log'],
      parameterAmbiguity: { 'fixed-window': true, 'sliding-log': false },
      bestConfigurationsByModel: { 'fixed-window': ['fixed-window:limit=1,windowMs=100', 'fixed-window:limit=1,windowMs=50'], 'sliding-log': ['sliding-log:limit=1,windowMs=100'] },
      observationalEquivalenceGroups: [{ candidateIds: ['fixed-window:limit=1,windowMs=100', 'fixed-window:limit=1,windowMs=50', 'sliding-log:limit=1,windowMs=100'], predictionsIdentical: true }],
    },
    limits: {},
  },
};

export const experimentPayload = {
  id: '2b5d4335-4252-48f4-9ad0-f4c5bf7206bd',
  result: {
    candidateCount: 2,
    inferenceCandidateCount: 2,
    testedScheduleCount: 3,
    candidateRequestEvaluations: 21,
    noDistinguishingExperiment: false,
    recommendation: {
      scheduleId: 'boundary-100',
      type: 'boundary',
      timestampsMs: [99, 100, 101],
      separationScore: 1,
      separatedCandidatePairs: 1,
      totalCandidatePairs: 1,
      distinguishes: true,
      outcomeGroups: [
        { outcomes: [true, false, false], candidateIds: ['fixed-window:limit=1,windowMs=100'] },
        { outcomes: [true, true, false], candidateIds: ['sliding-log:limit=1,windowMs=100'] },
      ],
      predictions: [
        { candidateId: 'fixed-window:limit=1,windowMs=100', model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, outcomes: [true, false, false] },
        { candidateId: 'sliding-log:limit=1,windowMs=100', model: 'sliding-log', parameters: { limit: 1, windowMs: 100 }, outcomes: [true, true, false] },
      ],
    },
  },
};

export const benchmarkPayload = {
  id: '3b5d4335-4252-48f4-9ad0-f4c5bf7206bd',
  result: {
    seed: 20261021,
    summary: { trialCount: 11, topRankedModelAccuracy: 1, parameterRecoveryAccuracyWhenIdentifiable: 1, ambiguityRate: 0.4, accuracyOnDistinguishableCases: 1, accuracyOnObservationallyAmbiguousCases: 1, parameterIdentifiableCases: 8, parameterNotDeterminedCases: 3, totalCandidateRequestEvaluations: 1580, averageCandidateRequestEvaluations: 143.6, classifications: { incorrect: 0, 'correct-but-ambiguous': 4, 'correct-unique': 7 } },
    trials: [{ name: 'fixed-window-clean', condition: 'clean', inference: { topRankedModelAccuracy: true, parametersRecovered: true, ambiguous: false, topScore: 1, inferenceElapsedMs: 0.42 } }],
  },
};
