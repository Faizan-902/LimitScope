# Rate-limiter models

Phase 1 provides deterministic models only. Phase 2 adds bounded trace generation around these models. Later phases add local inference and experiment selection; no simulation or selection sends requests over a network.

## Shared interface

Import `VirtualClock` and `createLimiter` from `src/simulation/index.js`:

```js
import { createLimiter, VirtualClock } from './src/simulation/index.js';

const clock = new VirtualClock();
const limiter = createLimiter('fixed-window', { limit: 2, windowMs: 1000 });
const decision = limiter.process(clock.now());
```

`VirtualClock` starts at `0` milliseconds unless given a finite, non-negative initial timestamp. `advanceBy(durationMs)` accepts finite, non-negative durations; `advanceTo(timestampMs)` accepts finite, non-negative timestamps that are not earlier than the current time. Both return the resulting timestamp. Equal timestamps are allowed. The clock uses no timers or wall clock.

Each limiter exposes `process(timestampMs)`. Timestamps must be finite, non-negative, and monotonic for that instance; repeated timestamps are allowed and processed sequentially in call order. Invalid values and backwards movement throw `RangeError` without processing a request. A decision contains `model`, `timestampMs`, `accepted`, and `reason`, plus model-specific metadata. Each created instance has independent state.

The factory model names are `fixed-window`, `sliding-log`, `sliding-counter`, `token-bucket`, and `leaky-bucket`. Counts and queue sizes must be positive safe integers. Windows, capacities, and rates must be positive finite numbers; token-bucket capacity may be fractional and must be between 1 and `Number.MAX_SAFE_INTEGER`.

## Fixed window

Parameters: `{ limit, windowMs }`.

The window index is `floor(timestampMs / windowMs)`, so windows align to epoch zero. An index outside the safe integer range is rejected. The counter resets whenever that index changes. A timestamp exactly on a boundary belongs to the new window. Only accepted requests increment the counter. Decisions report `windowIndex`, `count`, and `remaining`.

## Sliding log

Parameters: `{ limit, windowMs }`.

The model stores accepted request timestamps. Before each decision it expires timestamps `<= timestampMs - windowMs`; therefore the active rolling interval is `(timestampMs - windowMs, timestampMs]`. A request at the exact lower cutoff no longer counts. The model rejects timestamps at which floating-point subtraction cannot represent an earlier cutoff. Decisions report the exclusive cutoff, active count, and remaining capacity. This is the exact rolling-window model among the two sliding-window implementations here.

## Sliding counter

Parameters: `{ limit, windowMs }`.

Windows are epoch-aligned. For each request it calculates `currentWindowCount + previousWindowCount * (1 - elapsedInCurrentWindowMs / windowMs)`, then checks whether the arrival has reached the timestamp at which adding one fits within `limit`. This preserves the theoretical admission boundary when the displayed estimate rounds. The window index must be a safe integer. A skipped window clears both older counts from the estimate. Decisions expose the estimate, projected count, both window counts, and elapsed time. This weighted estimate is an approximation: it assumes previous-window requests were evenly distributed, unlike the exact timestamp-based sliding log.

## Token bucket

Parameters: `{ capacity, refillRatePerSecond }`.

The bucket starts full. Capacity must hold at least one token and cannot exceed JavaScript's largest safe integer. On each request, it refills continuously by elapsed virtual milliseconds times the per-second rate divided by 1000, capped at capacity. If at least one token is available, the request is accepted and consumes one token. Rejected requests leave the refill baseline at the last accepted arrival, avoiding repeated rounding when polling the bucket. A bounded tolerance accounts for floating-point timestamp rounding at the one-token boundary. Subtraction is clamped at zero and refill is capped at capacity. Decisions report remaining tokens and capacity.

## Leaky bucket

Parameters: `{ maxQueueSize, leakRatePerSecond }`.

This implementation is an explicit FIFO queue model. Every accepted request occupies one outstanding slot, including the request currently being serviced. The service interval is `1000 / leakRatePerSecond` milliseconds. The first arrival sets the queue origin. Each completion is calculated as the origin plus its sequence number times 1000 divided by the leak rate. This avoids accumulated rounding across a busy period. Before each arrival, completion times `<= timestampMs` are removed, so a request arriving exactly at a completion timestamp can use the freed slot. A full queue rejects the new request as `queue-full`. Decisions report queue depth, remaining slots, the accepted request's estimated completion time (or `null` on overflow), and the next completion time. This is not a token bucket and does not silently use another leaky-bucket convention.
