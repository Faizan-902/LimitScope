import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runBenchmarks, summarizeBenchmarkTrials, BENCHMARK_SEED } from '../src/simulation/index.js';

test('benchmark metrics use hand-verifiable denominators and preserve ambiguity classes', () => {
  const trials = [
    { topRankedModelAccuracy: true, observationallyAmbiguous: false, parameterIdentifiable: true, parametersRecovered: true, ambiguous: false, classification: 'correct-unique', candidateCount: 3, candidateRequestEvaluations: 10 },
    { topRankedModelAccuracy: true, observationallyAmbiguous: true, parameterIdentifiable: false, parametersRecovered: false, ambiguous: true, classification: 'correct-but-ambiguous', candidateCount: 4, candidateRequestEvaluations: 20 },
    { topRankedModelAccuracy: false, observationallyAmbiguous: false, parameterIdentifiable: true, parametersRecovered: false, ambiguous: false, classification: 'incorrect', candidateCount: 5, candidateRequestEvaluations: 30 },
    { topRankedModelAccuracy: true, observationallyAmbiguous: true, parameterIdentifiable: true, parametersRecovered: false, ambiguous: true, classification: 'correct-but-ambiguous', candidateCount: 6, candidateRequestEvaluations: 40 },
  ];
  const result = summarizeBenchmarkTrials(trials);
  assert.equal(result.topRankedModelAccuracy, 0.75);
  assert.equal(result.parameterRecoveryAccuracyWhenIdentifiable, 1 / 3);
  assert.equal(result.parameterIdentifiableCases, 3);
  assert.equal(result.parameterNotDeterminedCases, 1);
  assert.equal(result.ambiguityRate, 0.5);
  assert.equal(result.accuracyOnDistinguishableCases, 0.5);
  assert.equal(result.accuracyOnObservationallyAmbiguousCases, 1);
  assert.deepEqual(result.classifications, { incorrect: 1, 'correct-but-ambiguous': 2, 'correct-unique': 1 });
  assert.equal(result.totalCandidateRequestEvaluations, 100);
  assert.equal(result.averageCandidateCount, 4.5);
});

test('fixed-seed benchmark cases and inference outcomes reproduce', () => {
  const first = runBenchmarks();
  const second = runBenchmarks();
  assert.equal(first.seed, BENCHMARK_SEED);
  assert.equal(first.trials.length, 11);
  const compact = (report) => report.trials.map(({ name, condition, seed, trace, groundTruth, inference }) => ({
    name,
    condition,
    seed,
    trace,
    groundTruth,
    inference: Object.fromEntries(Object.entries(inference).filter(([key]) => key !== 'inferenceElapsedMs')),
  }));
  assert.deepEqual(compact(first), compact(second));
  assert.ok(first.trials.some(({ condition }) => condition === 'noisy'));
  assert.ok(first.trials.some(({ inference }) => inference.observationallyAmbiguous));
  assert.ok(first.trials.every(({ inference }) => inference.candidateCount === 20));
  assert.ok(first.trials.every(({ inference }) => inference.candidateRequestEvaluations > 0));
});

test('benchmark ground truth is used only for evaluation, not passed to inference', async () => {
  const source = await readFile(new URL('../src/simulation/benchmark.js', import.meta.url), 'utf8');
  assert.match(source, /const oracle = generateGroundTruth\(traceOptions\)/);
  assert.match(source, /inferTrace\(\{ trace, searchSpace: BENCHMARK_SEARCH_SPACE \}\)/);
  assert.doesNotMatch(source, /inferTrace\(\{[^}]*oracle/s);
});
