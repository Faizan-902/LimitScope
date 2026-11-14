# Inference engine

Phase 3 adds local, deterministic inference over the observable version 1 trace schema. It does not use hidden limiter configuration, original decisions, network access, or runtime-generated code. Inference imports `validateTrace` and the production limiter factory; it does not import `generateGroundTruth`.

## Public API

```js
import { inferTrace } from '../src/simulation/index.js';

const result = inferTrace({
  trace, // validated Phase 2 trace, containing timestamps and observed booleans
  searchSpace: {
    'fixed-window': { limit: [1, 2, 3], windowMs: [100, 500] },
    'token-bucket': { capacity: [2], refillRatePerSecond: [5, 10] },
  },
});
```

Models are optional individually, so callers can search a subset, but at least one supported model and at least one value for every required parameter must be present. A model's grid must contain exactly its parameter names:

| Model | Required candidate grids |
| --- | --- |
| `fixed-window` | `limit`, `windowMs` |
| `sliding-log` | `limit`, `windowMs` |
| `sliding-counter` | `limit`, `windowMs` |
| `token-bucket` | `capacity`, `refillRatePerSecond` |
| `leaky-bucket` | `maxQueueSize`, `leakRatePerSecond` |

The engine forms the Cartesian product of each model's supplied values. Counts and queue sizes must be positive safe integers; windows, capacities, and rates must be positive finite numbers. The limiter factory validates each complete configuration. Empty arrays, duplicates, unknown fields, invalid values, and unsupported models are rejected.

## Ranking and output

Every ranking entry has a stable `candidateId`, `model`, `parameters`, `matchingObservations`, `mismatchCount`, `mismatchRate`, `fitScore`, `predictedOutcomes`, and directional mismatch counts. `predictedAcceptanceWhenObservedRejection` counts predicted `true` against observed `false`; `predictedRejectionWhenObservedAcceptance` counts predicted `false` against observed `true`.

For `n` observations and `m` mismatches:

```text
mismatchRate = m / n
fitScore = (n - m) / n = 1 - mismatchRate
```

The fit score is a simple agreement heuristic, not a probability, confidence, or guarantee. Ranking uses mismatch count first (equivalent to descending score for a single trace), then model name and candidate ID for stable presentation. That deterministic tie-breaker is not evidence: all candidates with the same best mismatch count are returned in `bestCandidates`.

The `ambiguity` result distinguishes:

- `modelAmbiguity`: more than one model occurs among tied-best candidates.
- `parameterAmbiguity`: per model, more than one parameter configuration of that model ties for best.
- `observationalEquivalenceGroups`: groups of any evaluated candidates whose predicted accept/reject sequence is identical for every request. This can occur among best candidates or lower-ranked candidates. Each group lists candidate IDs; predicted sequences remain in `ranking`.
- `bestConfigurationsByModel` and `bestModels`: evidence describing the tied best set.

The `bestCandidates` array contains all top-scoring ties, including model, parameters and score summary. A unique best means only unique within the caller's finite grid and this scoring method; it does not establish that the real limiter was identified conclusively.

## Limits and cost

`INFERENCE_LIMITS` exports hard default caps. A call may lower these with the optional `limits` object, but cannot raise them:

| Bound | Maximum |
| --- | ---: |
| Candidate configurations (`maxCandidates`) | 500 |
| Trace observations (`maxObservations`) | 5,000 |
| Candidate-request evaluations (`maxCandidateRequestEvaluations`) | 100,000 |
| Returned candidate records (`maxResultCandidates`) | 500 |
| Returned predicted booleans (`maxPredictedOutcomes`) | 100,000 |

The engine validates the trace and candidate grid, computes the full candidate count, and checks observation, evaluation, and output bounds before replay. It rejects excessive requests; it never silently truncates either candidates or observations. Runtime is `O(C × N)` where `C` is candidate count and `N` is observation count. Prediction storage is also `O(C × N)` because every evaluated candidate's predictions are returned.

## Limits of inference

Search is finite and caller-defined. A real value between candidate grid points cannot be recovered unless included in the supplied values, and the best grid point need not be the global optimum over continuous parameters. Short traces can make different models or configurations observationally equivalent. Noise can change rankings. Add controlled workloads that expose meaningful behavior before interpreting a fit; later phases can build on these results, but this phase makes no experiment recommendation.
