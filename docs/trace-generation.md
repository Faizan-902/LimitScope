# Trace generation and reference models

Phase 2 creates deterministic, bounded request workloads for the five Phase 1 models. It performs only local simulation and never sends network requests.

## API

```js
import { generateGroundTruth, generateTrace, validateTrace } from '../src/simulation/index.js';

const options = {
  model: 'fixed-window',
  parameters: { limit: 2, windowMs: 1000 },
  workload: { type: 'boundary', epsilonMs: 1 },
  requestCount: 6,
  durationMs: 3000,
};

const trace = generateTrace(options);
const oracle = generateGroundTruth(options); // Keep this out of inference inputs.
validateTrace(trace); // Returns true, or throws on an invalid schema/value.
```

`generateTrace` returns only observable data. Model name, limiter parameters, and original decisions are absent from the trace. `generateGroundTruth` is a separate, explicit call for evaluation; it returns the model and parameters with uncorrupted decisions. A caller should pass only the trace to any future inference module.

## Trace schema, version 1

```json
{
  "schemaVersion": 1,
  "metadata": {
    "requestCount": 1,
    "durationMs": 3000,
    "workload": { "type": "boundary", "epsilonMs": 1 },
    "seed": null,
    "noise": {
      "enabled": false,
      "rate": 0,
      "seed": null,
      "alteredObservations": 0
    }
  },
  "observations": [
    { "requestId": "request-000001", "timestampMs": 999, "accepted": true }
  ]
}
```

`observations` contains exactly `requestCount` entries with sequential request IDs, nondecreasing finite virtual timestamps within `durationMs`, and boolean outcomes. `validateTrace` enforces exact object fields, metadata bounds, workload-specific timestamp rules where the workload configuration is sufficient, and observation shape. A boundary trace cannot be fully re-derived by the validator because the limiter model and parameters are intentionally absent; its timestamps are still checked for order and range.

## Workloads

All timestamps start at virtual time zero. `durationMs` is the maximum simulated timestamp, not a wall-clock timeout.

- `sequential`: first request at zero; `interArrivalMs` is a non-negative number used between each request or an array with exactly `requestCount - 1` values. Zero gaps create repeated timestamps.
- `burst`: all requests arrive at zero.
- `steady`: requests are spread evenly over `[0, durationMs)` using `i * durationMs / requestCount`.
- `boundary`: requests occur just before, exactly at, and just after successive meaningful boundaries. Window models use `windowMs`; token and leaky buckets use their one-token refill or service interval. `epsilonMs` defaults to `min(1 ms, interval / 4)` and cannot exceed one quarter of the interval.
- `random`: seeded timestamps are sampled uniformly from `[0, durationMs)` and sorted before request IDs are assigned. It requires a seed.

Seeds are unsigned 32-bit integers (`0` through `4294967295`). The generator uses a small local deterministic PRNG; it does not use `Math.random()` or system time. Identical inputs and seeds produce identical timestamps and outcomes.

## Controlled observation noise

Noise is disabled by default. Enable it with `{ enabled: true, rate, seed }`; `rate` is the independent per-observation probability of flipping an outcome and must be in `[0, 0.25]`. A separate noise seed may be supplied; otherwise the workload seed is used. Enabling noise requires a seed even when the workload itself is deterministic. Disabled noise requires rate zero.

The limiter is always run without noise. The generator keeps its decisions separate while constructing the trace, then returns only possibly flipped observations. Metadata records whether noise was enabled, its rate and seed, and the exact number of altered observations. The original outcomes are available only through the separate `generateGroundTruth` call.

## Resource bounds

`TRACE_LIMITS` exports the fixed bounds:

- At most 10,000 requests per trace.
- At most 86,400,000 simulated milliseconds (24 hours) per trace.
- At most 25% observation-noise probability.

Counts, duration, seeds, intervals, and generated timestamps are validated before returning a trace. These limits bound per-call schedule, decision, and observation allocations. They do not impose an aggregate rate, wall-clock timeout, or total memory budget across multiple calls.

## Reference models

`createReferenceModel` creates one of five independent reference classes. Their state transitions are implemented in `src/simulation/reference-models/` and share only validation/timestamp helpers within that directory. They import no production limiter classes, algorithm helpers, or production factory. Differential tests compare complete structured decisions, including metadata, on repeated timestamps, exact boundaries, and all five workload patterns. Reference models follow the documented Phase 1 semantics; no semantic discrepancy was found during differential checks.
