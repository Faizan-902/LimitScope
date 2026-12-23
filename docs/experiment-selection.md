# Experiment selection and benchmarks

Phase 4 adds a local experiment selector and a reproducible benchmark runner. The selector consumes a Phase 2 observable trace and either a finite candidate `searchSpace` or a Phase 3 `inferenceResult`. It never reads hidden ground truth and performs no network requests.

## Experiment selection API

```js
import { selectExperiment } from '../src/simulation/index.js';

const selection = selectExperiment({
  trace,
  searchSpace: {
    'fixed-window': { limit: [1], windowMs: [100, 200] },
    'token-bucket': { capacity: [1, 2], refillRatePerSecond: [10] },
  },
  options: {
    maxMismatchDelta: 0,
    requestsPerSchedule: 4,
    steadySpacingMs: 10,
  },
});
```

Provide exactly one of `searchSpace` or `inferenceResult`. With a search space, the selector runs Phase 3 inference and keeps candidates no more than `maxMismatchDelta` mismatches behind the best. With an inference result, it replays its candidate configurations against the supplied trace before deciding which are plausible, so a result built from a different trace cannot silently control selection. Tied-best candidates are always included when `maxMismatchDelta` is zero.

The finite schedule catalogue includes a burst at the last observed timestamp, steady arrivals at the configured spacing, and schedules near each distinct relevant interval represented by plausible candidates. Window models use the next epoch-aligned window boundary; token and leaky buckets use their one-token refill or service interval. Boundary schedules use timestamps immediately before, at, and after that boundary, with epsilon defaulting to at most 1 ms and one quarter of the interval. Steady and boundary schedules that extend beyond the available horizon are omitted. The schedule cap keeps the burst first, then the steady schedule if it fits, followed by eligible boundaries in ascending interval order.

Each experiment returns its schedule timestamps, predictions by candidate, and outcome groups. Candidates in one outcome group predict exactly the same boolean sequence; multiple groups mean that schedule separates at least some candidates. `noDistinguishingExperiment` is true when even the top-ranked tested schedule produces one shared outcome group.

## Selection score and ordering

For `C` plausible candidates, there are `P = C(C - 1) / 2` unordered candidate pairs. An experiment separates a pair when their predicted accept/reject sequences differ at any request. The selection score is:

```text
separationScore = separated candidate pairs / P
```

It ranges from 0 (all candidates predict the same sequence) to 1 (every pair is separated). A single remaining candidate scores 0 because no pair can be distinguished. Ties prefer schedules with fewer requests, then stable schedule type and ID order. This tie-breaker favors a smaller follow-up; it is not evidence that one candidate is more likely. The selector reports the full score and groups so an arbitrary ordering is never presented as an inference result.

## Resource limits

`EXPERIMENT_LIMITS` defines hard caps: 50 candidate configurations, 40 generated schedules, 20 requests per schedule, 100,000 total candidate-request replays, and a maximum 24-hour virtual horizon. Options can lower these limits but cannot raise them. The selector preflights candidate and trace work before ranking, then builds schedules for plausible candidates and checks the remaining replay work before evaluating them. It rejects excess candidate or replay work. The schedule cap limits the catalogue before replay. Work is bounded by candidate-history replays plus, for each schedule and candidate, replaying the observed history and the proposed timestamps. Thus the conservative work bound is `C × N + Σ(C × (N + Rᵢ))`, where `N` is observed history length and `Rᵢ` is a proposed schedule length. Actual reported work uses only plausible candidates after inference.

## Reproducible benchmark

Run:

```sh
npm run --silent benchmark > benchmark-results.json 2> benchmark-summary.txt
```

JSON results go to stdout and the readable summary to stderr. The runner uses fixed seed `20261021`, a fixed 20-configuration grid over all five models, five deterministic schedules, clean and 10%-noise conditions, and one intentionally observationally ambiguous one-request case. `inferenceElapsedMs` measures only the local call to inference using `performance.now()`; it varies with hardware and load and is not a performance guarantee.

Metrics use the following definitions:

- **Top-ranked model accuracy:** fraction of cases where the true model appears among tied-best models. A tie is not resolved by presentation order.
- **Parameter recovery when identifiable:** among cases where no other configuration for the true model predicts the same full trace sequence, the fraction where the true parameter set occurs among the best configurations for that model. Cases with observationally equivalent parameters are counted as “not determined,” not as recovery failures.
- **Ambiguity rate:** fraction whose inference result has multiple tied-best configurations.
- **Distinguishable/ambiguous accuracy:** top-ranked model accuracy reported separately for cases where the true candidate prediction has no observationally equivalent grid candidate and cases where it does.
- **Outcome classifications:** `incorrect`, `correct-but-ambiguous` (exact truth candidate tied best with another), and `correct-unique` (the exact truth candidate is the sole best configuration). This separates legitimate ambiguity from incorrect inference.
- Candidate count and candidate-request evaluation totals describe inference work. Local elapsed times are diagnostic only.

The evaluator calls `generateGroundTruth` separately to label a trial, then calls inference with only the trace and candidate grid. Benchmark results describe this fixed, small workload and finite grid; they do not establish accuracy over arbitrary parameters, traces, or limiter implementations.
