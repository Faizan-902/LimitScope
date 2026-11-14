import { runBenchmarks } from './benchmark.js';

const report = runBenchmarks();
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.stderr.write([
  'LimitScope inference benchmark',
  `Trials: ${report.summary.trialCount}`,
  `Top-ranked model accuracy: ${(report.summary.topRankedModelAccuracy * 100).toFixed(1)}%`,
  `Ambiguity rate: ${(report.summary.ambiguityRate * 100).toFixed(1)}%`,
  `Parameter recovery when identifiable: ${report.summary.parameterRecoveryAccuracyWhenIdentifiable === null
    ? 'n/a'
    : `${(report.summary.parameterRecoveryAccuracyWhenIdentifiable * 100).toFixed(1)}%`}`,
  `Candidate-request evaluations: ${report.summary.totalCandidateRequestEvaluations}`,
  'Per-trial timing is a local measurement; see JSON stdout for details.',
].join('\n') + '\n');
