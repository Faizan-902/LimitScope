import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLimiter,
  FixedWindowLimiter,
  LeakyBucketLimiter,
  limiterNames,
  SlidingCounterLimiter,
  SlidingLogLimiter,
  TokenBucketLimiter,
  VirtualClock,
} from '../src/simulation/index.js';
import { createReferenceModel } from '../src/simulation/reference-models/index.js';
import { simulatePolicy } from '../src/simulation/policy-simulator.js';

test('virtual clock advances by durations and timestamps without changing on equal boundaries', () => {
  const clock = new VirtualClock();

  assert.equal(clock.now(), 0);
  assert.equal(clock.advanceBy(12.5), 12.5);
  assert.equal(clock.advanceTo(12.5), 12.5);
  assert.equal(clock.advanceTo(20), 20);
  assert.equal(clock.advanceBy(5), 25);
});

test('virtual clock rejects invalid values, overflow, and backward movement', () => {
  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, '1']) {
    assert.throws(() => new VirtualClock(invalid), RangeError);
    assert.throws(() => new VirtualClock().advanceTo(invalid), RangeError);
    assert.throws(() => new VirtualClock().advanceBy(invalid), RangeError);
  }

  const clock = new VirtualClock(10);
  assert.throws(() => clock.advanceTo(9), /backwards/);
  assert.equal(clock.now(), 10);

  const overflowClock = new VirtualClock(Number.MAX_VALUE);
  assert.throws(() => overflowClock.advanceBy(Number.MAX_VALUE), /finite/);
  assert.equal(overflowClock.now(), Number.MAX_VALUE);
});

test('limiter factory exposes five models and rejects unknown names', () => {
  assert.deepEqual(limiterNames, [
    'fixed-window',
    'sliding-log',
    'sliding-counter',
    'token-bucket',
    'leaky-bucket',
  ]);
  assert.ok(createLimiter('fixed-window', { limit: 1, windowMs: 10 }) instanceof FixedWindowLimiter);
  assert.throws(() => createLimiter('unknown', {}), /Unknown limiter model/);
  for (const model of ['constructor', '__proto__']) {
    assert.throws(() => createLimiter(model, {}), RangeError);
    assert.throws(() => createReferenceModel(model, {}), RangeError);
  }
});

test('all limiter constructors validate configuration', () => {
  const invalidConfigurations = [
    [FixedWindowLimiter, { limit: 0, windowMs: 10 }],
    [FixedWindowLimiter, { limit: 1, windowMs: Number.POSITIVE_INFINITY }],
    [FixedWindowLimiter, null],
    [SlidingLogLimiter, { limit: 1.5, windowMs: 10 }],
    [SlidingCounterLimiter, { limit: 1, windowMs: 0 }],
    [TokenBucketLimiter, { capacity: 0, refillRatePerSecond: 1 }],
    [TokenBucketLimiter, { capacity: 1, refillRatePerSecond: Number.NaN }],
    [LeakyBucketLimiter, { maxQueueSize: 0, leakRatePerSecond: 1 }],
    [LeakyBucketLimiter, { maxQueueSize: 1, leakRatePerSecond: Number.MIN_VALUE }],
    [LeakyBucketLimiter, undefined],
  ];

  for (const [Limiter, configuration] of invalidConfigurations) {
    assert.throws(() => new Limiter(configuration));
  }
});

test('fixed window accepts through its limit and resets at the exact epoch boundary', () => {
  const limiter = new FixedWindowLimiter({ limit: 2, windowMs: 1000 });

  assert.deepEqual(
    [limiter.process(0), limiter.process(999), limiter.process(999), limiter.process(1000)],
    [
      { model: 'fixed-window', timestampMs: 0, accepted: true, reason: 'accepted', windowIndex: 0, count: 1, remaining: 1 },
      { model: 'fixed-window', timestampMs: 999, accepted: true, reason: 'accepted', windowIndex: 0, count: 2, remaining: 0 },
      { model: 'fixed-window', timestampMs: 999, accepted: false, reason: 'limit-reached', windowIndex: 0, count: 2, remaining: 0 },
      { model: 'fixed-window', timestampMs: 1000, accepted: true, reason: 'accepted', windowIndex: 1, count: 1, remaining: 1 },
    ],
  );
});

test('sliding log expires timestamps at the inclusive rolling-window cutoff', () => {
  const limiter = new SlidingLogLimiter({ limit: 2, windowMs: 1000 });

  assert.equal(limiter.process(0).accepted, true);
  assert.equal(limiter.process(400).accepted, true);
  assert.equal(limiter.process(999).accepted, false);

  const atFirstExpiry = limiter.process(1000);
  assert.equal(atFirstExpiry.accepted, true);
  assert.equal(atFirstExpiry.cutoffExclusiveMs, 0);
  assert.equal(atFirstExpiry.activeCount, 2);
  assert.equal(limiter.process(1400).accepted, true);
});

test('sliding counter weights the previous epoch window and rejects over-limit estimates', () => {
  const limiter = new SlidingCounterLimiter({ limit: 2, windowMs: 1000 });

  assert.equal(limiter.process(0).accepted, true);
  assert.equal(limiter.process(0).accepted, true);
  const boundary = limiter.process(1000);
  assert.equal(boundary.accepted, false);
  assert.equal(boundary.estimatedCount, 2);
  assert.equal(boundary.elapsedInCurrentWindowMs, 0);

  const midpoint = limiter.process(1500);
  assert.equal(midpoint.estimatedCount, 1);
  assert.equal(midpoint.accepted, true);
  assert.equal(midpoint.currentWindowCount, 1);
  assert.equal(limiter.process(1500).accepted, false);
});

test('sliding counter clears a previous window after skipping an epoch window', () => {
  const limiter = new SlidingCounterLimiter({ limit: 2, windowMs: 1000 });
  limiter.process(0);
  limiter.process(3000);

  const decision = limiter.process(3000);
  assert.equal(decision.previousWindowCount, 0);
  assert.equal(decision.estimatedCount, 1);
  assert.equal(decision.accepted, true);
});

test('epoch-window models reject unrepresentable window indices without corrupting state', () => {
  const fixed = new FixedWindowLimiter({ limit: 1, windowMs: Number.MIN_VALUE });
  const counter = new SlidingCounterLimiter({ limit: 1, windowMs: Number.MIN_VALUE });

  assert.throws(() => fixed.process(Number.MAX_VALUE), /unsafe window index/);
  assert.throws(() => counter.process(Number.MAX_VALUE), /unsafe window index/);
  assert.equal(fixed.process(0).accepted, true);
  assert.equal(counter.process(0).accepted, true);
});

test('token bucket starts full, exhausts, refills at exact boundaries, and caps at capacity', () => {
  const limiter = new TokenBucketLimiter({ capacity: 2, refillRatePerSecond: 1 });

  assert.equal(limiter.process(0).tokens, 1);
  assert.equal(limiter.process(0).tokens, 0);
  assert.equal(limiter.process(0).accepted, false);
  assert.equal(limiter.process(1000).tokens, 0);
  assert.equal(limiter.process(1000).accepted, false);

  const afterLongIdle = limiter.process(20000);
  assert.equal(afterLongIdle.accepted, true);
  assert.equal(afterLongIdle.tokens, 1);
  assert.ok(afterLongIdle.tokens <= afterLongIdle.capacity);
});

test('token bucket rejects capacities that cannot lose one token exactly', () => {
  for (const create of [
    (capacity) => new TokenBucketLimiter({ capacity, refillRatePerSecond: 1 }),
    (capacity) => createReferenceModel('token-bucket', { capacity, refillRatePerSecond: 1 }),
  ]) {
    assert.throws(() => create(1e16), /capacity/);
    const limiter = create(Number.MAX_SAFE_INTEGER);
    const first = 'process' in limiter ? limiter.process(0) : limiter.decide(0);
    assert.equal(first.tokens, Number.MAX_SAFE_INTEGER - 1);
  }
});

test('token bucket tolerates floating-point rounding at a theoretical one-token boundary', () => {
  const limiter = new TokenBucketLimiter({ capacity: 1, refillRatePerSecond: 3 });
  assert.equal(limiter.process(0).accepted, true);

  const decision = limiter.process(1000 / 3);
  assert.equal(decision.accepted, true);
  assert.equal(decision.tokens, 0);
});

test('leaky bucket schedules FIFO completions and frees capacity at completion boundaries', () => {
  const limiter = new LeakyBucketLimiter({ maxQueueSize: 2, leakRatePerSecond: 2 });

  assert.equal(limiter.process(0).estimatedCompletionTimeMs, 500);
  assert.equal(limiter.process(0).estimatedCompletionTimeMs, 1000);
  const overflow = limiter.process(0);
  assert.equal(overflow.accepted, false);
  assert.equal(overflow.reason, 'queue-full');
  assert.equal(overflow.queueDepth, 2);
  assert.equal(overflow.nextCompletionTimeMs, 500);

  assert.equal(limiter.process(499).accepted, false);
  const atCompletion = limiter.process(500);
  assert.equal(atCompletion.accepted, true);
  assert.equal(atCompletion.queueDepth, 2);
  assert.equal(atCompletion.estimatedCompletionTimeMs, 1500);
  assert.equal(atCompletion.nextCompletionTimeMs, 1000);
});

test('leaky bucket rejects unrepresentable completion times without changing its queue', () => {
  const limiter = new LeakyBucketLimiter({ maxQueueSize: 1, leakRatePerSecond: 2 });

  assert.throws(() => limiter.process(Number.MAX_VALUE), /cannot be represented/);
  const decision = limiter.process(0);
  assert.equal(decision.accepted, true);
  assert.equal(decision.estimatedCompletionTimeMs, 500);
});

test('each limiter rejects invalid and backward request timestamps but permits identical times', () => {
  const limiters = [
    new FixedWindowLimiter({ limit: 2, windowMs: 100 }),
    new SlidingLogLimiter({ limit: 2, windowMs: 100 }),
    new SlidingCounterLimiter({ limit: 2, windowMs: 100 }),
    new TokenBucketLimiter({ capacity: 2, refillRatePerSecond: 1 }),
    new LeakyBucketLimiter({ maxQueueSize: 2, leakRatePerSecond: 1 }),
  ];

  for (const limiter of limiters) {
    assert.equal(limiter.process(10).accepted, true);
    assert.equal(limiter.process(10).timestampMs, 10);
    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => limiter.process(invalid), RangeError);
    }
    assert.throws(() => limiter.process(9), /backwards/);
  }
});

test('limiter instances keep independent state', () => {
  const first = new FixedWindowLimiter({ limit: 1, windowMs: 100 });
  const second = new FixedWindowLimiter({ limit: 1, windowMs: 100 });

  assert.equal(first.process(0).accepted, true);
  assert.equal(first.process(0).accepted, false);
  assert.equal(second.process(0).accepted, true);
});

test('factory-created limiter runs produce identical structured decisions', () => {
  const run = () => {
    const limiter = createLimiter('sliding-log', { limit: 2, windowMs: 100 });
    return [0, 25, 99, 100, 125].map((timestampMs) => limiter.process(timestampMs));
  };

  assert.deepEqual(run(), run());
});

test('policy simulation reports improvement.isRegression accurately', () => {
  // Scenario 1: Regression (pacedRejected > naiveRejected)
  const regression = simulatePolicy({
    parameters: { limit: 1, windowMs: 10 },
    policy: { suggestedIntervalMs: { value: 1 } },
    workload: { count: 30 },
  });
  assert.equal(regression.improvement.isRegression, true);
  assert.ok(regression.paced.rejected > regression.naive.rejected);

  // Scenario 2: Improvement (pacedRejected <= naiveRejected)
  const improvement = simulatePolicy({
    model: 'fixed-window',
    parameters: { limit: 5, windowMs: 1000 },
    policy: { suggestedIntervalMs: { value: 120 } },
    workload: { count: 20 },
  });
  assert.equal(improvement.improvement.isRegression, false);
  assert.ok(improvement.paced.rejected <= improvement.naive.rejected);
});

test('sliding counter clamps previousWeight to [0, 1] on large timestamp boundaries', () => {
  const limiter = new SlidingCounterLimiter({ limit: 10, windowMs: 1000 });
  const refLimiter = createReferenceModel('sliding-counter', { limit: 10, windowMs: 1000 });

  const largeTimestamp = 1_000_000_000_000_000;
  const d1 = limiter.process(largeTimestamp);
  const r1 = refLimiter.decide(largeTimestamp);
  assert.equal(d1.accepted, true);
  assert.equal(r1.accepted, true);

  // Window boundary with large timestamp
  const d2 = limiter.process(largeTimestamp + 1000);
  const r2 = refLimiter.decide(largeTimestamp + 1000);
  assert.equal(d2.accepted, true);
  assert.equal(r2.accepted, true);
  assert.ok(d2.estimatedCount >= 0 && d2.estimatedCount <= 10);
  assert.ok(r2.estimatedCount >= 0 && r2.estimatedCount <= 10);
});

function decisions(model, parameters) {
  const limiter = createLimiter(model, parameters);
  const reference = createReferenceModel(model, parameters);
  return [limiter.process.bind(limiter), reference.decide.bind(reference)];
}

test('window models reject timestamps that cannot represent distinct windows', () => {
  for (const model of ['fixed-window', 'sliding-counter', 'sliding-log']) {
    for (const decide of decisions(model, { limit: 1, windowMs: 1 })) {
      assert.throws(() => decide(2 ** 55), RangeError, model);
      assert.equal(decide(0).accepted, true);
      assert.equal(decide(0).accepted, false);
    }
  }
});

test('sliding counter admits the exact weighted boundary and rejects early arrivals', () => {
  for (const decide of decisions('sliding-counter', { limit: 100, windowMs: 11 })) {
    for (let i = 0; i < 100; i++) assert.equal(decide(0).accepted, true);
    assert.equal(decide(11.109999).accepted, false);
    assert.equal(decide(11.11).accepted, true);
  }
});

test('token buckets sustain fractional refill rates without admitting sub-token capacity', () => {
  assert.throws(() => decisions('token-bucket', { capacity: 0.5, refillRatePerSecond: 7 }), RangeError);
  assert.throws(() => createReferenceModel('token-bucket', { capacity: 0.5, refillRatePerSecond: 7 }), RangeError);
  for (const decide of decisions('token-bucket', { capacity: 1, refillRatePerSecond: 7 })) {
    assert.equal(decide(0).accepted, true);
    for (let i = 1; i <= 1000; i++) {
      const timestamp = i * 1000 / 7;
      assert.equal(decide(timestamp - 0.001).accepted, false, `before refill ${i}`);
      assert.equal(decide(timestamp).accepted, true, `refill ${i}`);
    }
  }
});

test('leaky bucket computes FIFO completions without accumulating fractional interval drift', () => {
  for (const decide of decisions('leaky-bucket', { maxQueueSize: 100, leakRatePerSecond: 7 })) {
    for (let i = 1; i <= 100; i++) {
      assert.equal(decide(0).estimatedCompletionTimeMs, i * 1000 / 7);
    }
    assert.equal(decide(1000).queueDepth, 94);
  }
});

test('policy simulation measures elapsed time from the first request', () => {
  const policy = { suggestedIntervalMs: { value: 150 } };
  const single = simulatePolicy({ policy, workload: { count: 1 } });
  assert.equal(single.naive.durationMs, 0);
  assert.equal(single.paced.durationMs, 0);
  const three = simulatePolicy({ policy, workload: { count: 3 } });
  assert.equal(three.naive.durationMs, 10);
  assert.equal(three.paced.durationMs, 300);
});

test('omitting the workload count consistently uses the default simulation size', () => {
  const expected = simulatePolicy();
  assert.equal(expected.requestCount, 30);
  assert.deepEqual(simulatePolicy({ workload: {} }), expected);
  assert.deepEqual(simulatePolicy({ workload: { arrivalPattern: 'burst_then_steady' } }), expected);
});
