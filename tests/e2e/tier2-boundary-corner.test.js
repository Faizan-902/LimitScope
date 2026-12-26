import dns from 'node:dns/promises';
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import { createTestHarness } from './support/test-harness.js';
import { VALID_USERS, SAMPLE_SEARCH_SPACES } from './support/fixtures.js';
import { TokenBucketLimiter } from '../../src/simulation/limiters/token-bucket.js';
import { LeakyBucketLimiter } from '../../src/simulation/limiters/leaky-bucket.js';
import { FixedWindowLimiter } from '../../src/simulation/limiters/fixed-window.js';
import { generateClientPolicy, restoreClientPolicy } from '../../src/simulation/client-policy.js';
import {
  isDisallowedIp,
  validateTargetUrl,
  resolveAndValidateHost,
} from '../../src/server/inspection/network-guard.js';
import {
  acquireOutboundSlot,
  reserveOutboundBudget,
  OUTBOUND_BUDGETS,
  resetOutboundConcurrencyState,
} from '../../src/server/inspection/budget-guard.js';
import { performControlledObservationRun } from '../../src/server/inspection/inspector.js';
import { IMPORT_LIMITS, normalizeImport } from '../../src/server/observations.js';

describe('Tier 2: Boundary & Corner Cases Suite (F1-F9)', () => {
  let harness;
  let authUser;

  before(async () => {
    harness = await createTestHarness();
    authUser = await harness.createAuthenticatedUser(VALID_USERS.alice);
  });

  after(async () => {
    if (harness) {
      await harness.close();
    }
  });

  // =========================================================================
  // F1: Token & Leaky Bucket Pacing Math Boundaries (>=5 tests)
  // =========================================================================
  describe('F1: Token & Leaky Bucket Pacing Math Boundaries', () => {
    it('rejects zero burst (capacity = 0) with positive refill rate in token bucket limiter and API', async () => {
      // 1. Direct limiter construction boundary
      assert.throws(
        () => new TokenBucketLimiter({ capacity: 0, refillRatePerSecond: 2 }),
        /capacity must be a positive finite number/
      );

      // 2. Negative capacity boundary
      assert.throws(
        () => new TokenBucketLimiter({ capacity: -5, refillRatePerSecond: 2 }),
        /capacity must be a positive finite number/
      );

      // 3. API endpoint validation boundary
      const res = await harness.request('/simulations', {
        method: 'POST',
        body: {
          model: 'token-bucket',
          parameters: { capacity: 0, refillRatePerSecond: 2 },
          workload: { type: 'burst' },
          requestCount: 5,
          durationMs: 1000,
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 422);
      assert.equal(res.data.error.code, 'INVALID_REQUEST');
      assert.match(res.data.error.message, /capacity must be a positive finite number/i);
    });

    it('enforces MAX_SAFE_INTEGER bounds on windowMs and rejects unrepresentable timers', async () => {
      // TokenBucketLimiter accepts Number.MAX_SAFE_INTEGER
      const maxSafeLimiter = new TokenBucketLimiter({
        capacity: Number.MAX_SAFE_INTEGER,
        refillRatePerSecond: 1,
      });
      const firstDecision = maxSafeLimiter.process(0);
      assert.equal(firstDecision.accepted, true);
      assert.equal(firstDecision.tokens, Number.MAX_SAFE_INTEGER - 1);

      // TokenBucketLimiter rejects values exceeding MAX_SAFE_INTEGER (e.g. 1e16)
      assert.throws(
        () => new TokenBucketLimiter({ capacity: 1e16, refillRatePerSecond: 1 }),
        /capacity cannot exceed the largest safely representable token count/
      );

      // Policy generation rejects intervals exceeding MAX_POLICY_DELAY_MS
      assert.throws(
        () =>
          generateClientPolicy({
            inferenceResult: {
              bestCandidates: [{ model: 'fixed-window', parameters: { limit: 1, windowMs: 1e308 } }],
            },
          }),
        /Inferred pacing interval exceeds safe timer arithmetic/
      );

      // Policy simulation rejects duration exceeding TRACE_LIMITS.maxDurationMs (86,400,000ms)
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Max Safe Boundary API', baseUrl: 'https://api.bounds.test' },
        headers: authUser.authHeaders,
      });
      const simRes = await harness.request(`/api-profiles/${profRes.data.id}/simulate-policy`, {
        method: 'POST',
        body: {
          model: 'fixed-window',
          parameters: { limit: 10, windowMs: 1000 },
          policy: { suggestedIntervalMs: { value: 10_000_000 } },
          workload: { count: 10 }, // 10 * 10,000,000 = 100,000,000 > 86,400,000
        },
        headers: authUser.authHeaders,
      });
      assert.equal(simRes.status, 422);
      assert.equal(simRes.data.error.code, 'INVALID_REQUEST');
      assert.match(simRes.data.error.message, /Policy simulation duration cannot exceed/i);
    });

    it('handles floating-point leak rates producing large service intervals without truncation', async () => {
      // 0.001 requests/sec = 1 request every 1,000,000ms (1000 seconds)
      const lb = new LeakyBucketLimiter({ maxQueueSize: 2, leakRatePerSecond: 0.001 });
      assert.equal(lb.serviceIntervalMs, 1_000_000);

      // First request queued and accepted at t=0
      const d1 = lb.process(0);
      assert.equal(d1.accepted, true);
      assert.equal(d1.queueDepth, 1);
      assert.equal(d1.estimatedCompletionTimeMs, 1_000_000);

      // Second request queued and accepted at t=0
      const d2 = lb.process(0);
      assert.equal(d2.accepted, true);
      assert.equal(d2.queueDepth, 2);
      assert.equal(d2.estimatedCompletionTimeMs, 2_000_000);

      // Third request at t=0 rejected (queue is full)
      const d3 = lb.process(0);
      assert.equal(d3.accepted, false);
      assert.equal(d3.reason, 'queue-full');
      assert.equal(d3.remainingSlots, 0);

      // At t=999,999ms, still full
      assert.equal(lb.process(999_999).accepted, false);

      // At t=1,000,000ms, first request completes, freeing 1 slot
      const d4 = lb.process(1_000_000);
      assert.equal(d4.accepted, true);
      assert.equal(d4.estimatedCompletionTimeMs, 3_000_000);
    });

    it('resets request count exactly at 1ms window boundaries in fixed-window limiter', async () => {
      // Limit 1 request per 1 millisecond window
      const fw = new FixedWindowLimiter({ limit: 1, windowMs: 1 });

      // Window 0 (t = 0ms)
      const w0_req1 = fw.process(0);
      assert.equal(w0_req1.accepted, true);
      assert.equal(w0_req1.windowIndex, 0);
      assert.equal(w0_req1.remaining, 0);

      const w0_req2 = fw.process(0);
      assert.equal(w0_req2.accepted, false);
      assert.equal(w0_req2.reason, 'limit-reached');

      // Window 1 (t = 1ms) - discrete reset
      const w1_req1 = fw.process(1);
      assert.equal(w1_req1.accepted, true);
      assert.equal(w1_req1.windowIndex, 1);
      assert.equal(w1_req1.remaining, 0);

      const w1_req2 = fw.process(1);
      assert.equal(w1_req2.accepted, false);

      // Window 2 (t = 2ms) - another discrete reset
      const w2_req1 = fw.process(2);
      assert.equal(w2_req1.accepted, true);
      assert.equal(w2_req1.windowIndex, 2);
    });

    it('bounds policy recommendations when capacity is huge but refill rate is tiny', async () => {
      // High capacity (10,000 tokens) with tiny refill rate (0.01 tokens/sec = 1 per 100s)
      const policy = generateClientPolicy({
        inferenceResult: {
          bestCandidates: [
            {
              model: 'token-bucket',
              parameters: { capacity: 10_000, refillRatePerSecond: 0.01 },
            },
          ],
        },
      });

      // safeEffectiveLimit reflects 85% headroom on capacity
      assert.equal(policy.safeEffectiveLimit, 8500);

      // suggestedIntervalMs reflects sustained refill rate: 1000 / (0.01 * 0.85) ≈ 117648ms
      assert.ok(
        policy.suggestedIntervalMs >= 110_000 && policy.suggestedIntervalMs <= 125_000,
        `Expected interval ~117648ms, got ${policy.suggestedIntervalMs}`
      );

      // Client backpressure queue size is capped at MAX_RECOMMENDED_QUEUE_SIZE (1000)
      assert.equal(policy.recommendations.backpressureQueueSize.value, 1000);

      // Max in-flight concurrency is capped at MAX_RECOMMENDED_CONCURRENCY (5)
      assert.equal(policy.recommendations.maxInFlightRequests.value, 5);
    });
  });

  // =========================================================================
  // F2: Inference Mapping & Ambiguity Boundaries (>=5 tests)
  // =========================================================================
  describe('F2: Inference Mapping & Ambiguity Boundaries', () => {
    it('breaks ties deterministically across multiple algorithms with identical observation fits', async () => {
      // 2 accepted requests well within 1000ms: fits fixed-window, sliding-log, and token-bucket identically
      const trace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 2,
          durationMs: 50,
          seed: 42,
          workload: { type: 'sequential', interArrivalMs: [50] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [
          { requestId: 'request-000001', timestampMs: 0, accepted: true },
          { requestId: 'request-000002', timestampMs: 50, accepted: true },
        ],
      };

      const res = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace,
          searchSpace: {
            'token-bucket': { capacity: [5], refillRatePerSecond: [2] },
            'sliding-log': { limit: [5], windowMs: [1000] },
            'fixed-window': { limit: [5], windowMs: [1000] },
          },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const ranking = res.data.result.ranking;
      assert.equal(ranking.length, 3);
      // All three candidates have 0 mismatches
      assert.equal(ranking[0].mismatchCount, 0);
      assert.equal(ranking[1].mismatchCount, 0);
      assert.equal(ranking[2].mismatchCount, 0);

      // Deterministic alphabetical tie-breaking: fixed-window < sliding-log < token-bucket
      assert.equal(ranking[0].model, 'fixed-window');
      assert.equal(ranking[1].model, 'sliding-log');
      assert.equal(ranking[2].model, 'token-bucket');

      // Ambiguity flags accurately reported
      assert.equal(res.data.result.ambiguity.modelAmbiguity, true);
      assert.deepEqual(res.data.result.ambiguity.bestModels, [
        'fixed-window',
        'sliding-log',
        'token-bucket',
      ]);
    });

    it('rejects empty observation sets fail-closed with HTTP 422', async () => {
      const emptyTrace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 0,
          durationMs: 0,
          seed: null,
          workload: { type: 'sequential', interArrivalMs: [] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [],
      };

      const res = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: emptyTrace,
          searchSpace: SAMPLE_SEARCH_SPACES.minimal,
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 422);
      assert.equal(res.data.error.code, 'INVALID_REQUEST');
      assert.match(res.data.error.message, /Inference requires at least one trace observation/i);
    });

    it('correctly fits single-observation traces without division by zero or NaN', async () => {
      const singleObsTrace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 1,
          durationMs: 0,
          seed: null,
          workload: { type: 'sequential', interArrivalMs: [] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [{ requestId: 'request-000001', timestampMs: 0, accepted: true }],
      };

      const res = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: singleObsTrace,
          searchSpace: {
            'fixed-window': { limit: [5], windowMs: [1000] },
          },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const top = res.data.result.ranking[0];
      assert.equal(top.mismatchCount, 0);
      assert.equal(top.mismatchRate, 0);
      assert.equal(top.fitScore, 1.0);
      assert.equal(Number.isNaN(top.fitScore), false);
      assert.equal(res.data.result.observationCount, 1);
    });

    it('discriminates candidate models on 100% all-accepted traces', async () => {
      // 3 requests arriving within 100ms, all accepted
      const allAcceptedTrace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 3,
          durationMs: 100,
          seed: 42,
          workload: { type: 'sequential', interArrivalMs: [50, 50] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [
          { requestId: 'request-000001', timestampMs: 0, accepted: true },
          { requestId: 'request-000002', timestampMs: 50, accepted: true },
          { requestId: 'request-000003', timestampMs: 100, accepted: true },
        ],
      };

      const res = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: allAcceptedTrace,
          searchSpace: {
            'fixed-window': { limit: [1, 5], windowMs: [1000] },
          },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const ranking = res.data.result.ranking;
      // limit: 5 candidate accepts all 3 (mismatchCount = 0)
      assert.equal(ranking[0].parameters.limit, 5);
      assert.equal(ranking[0].mismatchCount, 0);
      assert.equal(ranking[0].fitScore, 1.0);

      // limit: 1 candidate rejects requests 2 and 3 (mismatchCount = 2)
      assert.equal(ranking[1].parameters.limit, 1);
      assert.equal(ranking[1].mismatchCount, 2);
    });

    it('discriminates candidate models on 100% all-rejected traces', async () => {
      // 3 requests arriving at t=0, all rejected
      const allRejectedTrace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 3,
          durationMs: 100,
          seed: 42,
          workload: { type: 'sequential', interArrivalMs: [50, 50] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [
          { requestId: 'request-000001', timestampMs: 0, accepted: false },
          { requestId: 'request-000002', timestampMs: 50, accepted: false },
          { requestId: 'request-000003', timestampMs: 100, accepted: false },
        ],
      };

      const res = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: allRejectedTrace,
          searchSpace: {
            'fixed-window': { limit: [1, 10], windowMs: [1000] },
          },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const ranking = res.data.result.ranking;
      // Both candidates predict at least 1 acceptance because limit >= 1 at initial window,
      // but limit: 1 has fewer mismatches than limit: 10
      assert.ok(ranking[0].mismatchCount <= ranking[1].mismatchCount);
      assert.equal(ranking[0].parameters.limit, 1);
    });
  });

  // =========================================================================
  // F3: Experiment Selection & Regressions Boundaries (>=5 tests)
  // =========================================================================
  describe('F3: Experiment Selection & Regressions Boundaries', () => {
    it('handles candidate search space with exactly 1 candidate', async () => {
      const trace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 2,
          durationMs: 100,
          seed: 42,
          workload: { type: 'sequential', interArrivalMs: [100] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [
          { requestId: 'request-000001', timestampMs: 0, accepted: true },
          { requestId: 'request-000002', timestampMs: 100, accepted: true },
        ],
      };

      const res = await harness.request('/experiments', {
        method: 'POST',
        body: {
          trace,
          searchSpace: { 'fixed-window': { limit: [5], windowMs: [1000] } },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const result = res.data.result;
      assert.equal(result.candidateCount, 1);
      assert.equal(result.noDistinguishingExperiment, true);
      assert.equal(result.recommendation.totalCandidatePairs, 0);
      assert.equal(result.recommendation.separationScore, 0);
    });

    it('hits maxExperimentEvaluations ceiling and rejects fail-closed with HTTP 422', async () => {
      const trace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 3,
          durationMs: 100,
          seed: 42,
          workload: { type: 'sequential', interArrivalMs: [50, 50] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [
          { requestId: 'request-000001', timestampMs: 0, accepted: true },
          { requestId: 'request-000002', timestampMs: 50, accepted: true },
          { requestId: 'request-000003', timestampMs: 100, accepted: true },
        ],
      };

      // Set maxCandidateRequestEvaluations unrealistically low (5) to trigger ceiling
      const res = await harness.request('/experiments', {
        method: 'POST',
        body: {
          trace,
          searchSpace: { 'fixed-window': { limit: [5, 10], windowMs: [1000] } },
          options: { maxCandidateRequestEvaluations: 5 },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 422);
      assert.equal(res.data.error.code, 'INVALID_REQUEST');
      assert.match(res.data.error.message, /Selection requires at least/i);
    });

    it('caps generated experiment schedules at maxSchedules boundary (20)', async () => {
      const trace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 2,
          durationMs: 50,
          seed: 42,
          workload: { type: 'sequential', interArrivalMs: [50] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [
          { requestId: 'request-000001', timestampMs: 0, accepted: true },
          { requestId: 'request-000002', timestampMs: 50, accepted: true },
        ],
      };

      const res = await harness.request('/experiments', {
        method: 'POST',
        body: {
          trace,
          searchSpace: {
            'fixed-window': { limit: [5], windowMs: [500, 1000, 1500, 2000] },
            'token-bucket': { capacity: [5], refillRatePerSecond: [1, 2, 3] },
          },
          options: { maxSchedules: 20 },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const experiments = res.data.result.experiments;
      assert.ok(experiments.length <= 20);
      assert.ok(experiments.length > 0);

      // Verify all schedule IDs are unique
      const ids = experiments.map((e) => e.scheduleId);
      assert.equal(new Set(ids).size, ids.length);
    });

    it('correctly evaluates zero-duration burst schedule without division by zero', async () => {
      const trace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 2,
          durationMs: 100,
          seed: 42,
          workload: { type: 'sequential', interArrivalMs: [100] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [
          { requestId: 'request-000001', timestampMs: 0, accepted: true },
          { requestId: 'request-000002', timestampMs: 100, accepted: true },
        ],
      };

      const res = await harness.request('/experiments', {
        method: 'POST',
        body: {
          trace,
          searchSpace: {
            'fixed-window': { limit: [1, 5], windowMs: [1000] },
          },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const burst = res.data.result.experiments.find((e) => e.type === 'burst');
      assert.ok(burst, 'Burst schedule should be generated');
      // All timestamps equal startMs (duration = 0)
      const duration = Math.max(...burst.timestampsMs) - Math.min(...burst.timestampsMs);
      assert.equal(duration, 0);
      assert.equal(Number.isNaN(burst.separationScore), false);
    });

    it('breaks ties deterministically when schedules produce identical separation scores', async () => {
      const trace = {
        schemaVersion: 1,
        metadata: {
          requestCount: 2,
          durationMs: 50,
          seed: 42,
          workload: { type: 'sequential', interArrivalMs: [50] },
          noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
        },
        observations: [
          { requestId: 'request-000001', timestampMs: 0, accepted: true },
          { requestId: 'request-000002', timestampMs: 50, accepted: true },
        ],
      };

      const res = await harness.request('/experiments', {
        method: 'POST',
        body: {
          trace,
          searchSpace: {
            'fixed-window': { limit: [5], windowMs: [1000] },
            'sliding-log': { limit: [5], windowMs: [1000] },
          },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const experiments = res.data.result.experiments;
      assert.ok(experiments.length >= 2);

      // Verify that sorting satisfies compareExperiments contract
      for (let i = 0; i < experiments.length - 1; i += 1) {
        const cur = experiments[i];
        const next = experiments[i + 1];
        if (cur.separationScore === next.separationScore) {
          if (cur.timestampsMs.length === next.timestampsMs.length) {
            if (cur.type === next.type) {
              assert.ok(cur.scheduleId <= next.scheduleId);
            }
          }
        }
      }
    });
  });

  // =========================================================================
  // F4: Client Queue, Cooldown & Lifecycle Boundaries (>=5 tests)
  // =========================================================================
  describe('F4: Client Queue, Cooldown & Lifecycle Boundaries', () => {
    let RateLimitedApiClient;

    before(async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Tier 2 Client Test Profile', baseUrl: 'https://api.client2.test' },
        headers: authUser.authHeaders,
      });
      const policyRes = await harness.request(`/api-profiles/${profRes.data.id}/policy`, {
        method: 'POST',
        body: {},
        headers: authUser.authHeaders,
      });
      const snippet = policyRes.data.clientCodeSnippet;
      const mod = await import(`data:text/javascript,${encodeURIComponent(snippet)}`);
      RateLimitedApiClient = mod.RateLimitedApiClient;
    });

    it('enforces client queue at exact capacity limit', async () => {
      let pendingResolve;
      let callCount = 0;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: () => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise((resolve) => { pendingResolve = resolve; });
          }
          return Promise.resolve({ status: 200, headers: new Headers() });
        },
      });
      client.queueLimit = 3;
      client.intervalMs = 5;

      const p1 = client.request('/item1');
      const p2 = client.request('/item2');
      const p3 = client.request('/item3');

      // Request 4 should be rejected immediately because queue is full
      await assert.rejects(client.request('/item4'), /Request queue is full/i);

      // Resolve the active request to allow the queue to drain
      pendingResolve({ status: 200, headers: new Headers() });
      await Promise.all([p1, p2, p3]);
      client.destroy();
    });

    it('triggers immediate client halt when Retry-After exceeds 24-hour ceiling (86,400s)', async () => {
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: async () => ({
          status: 429,
          headers: new Headers({ 'retry-after': '86401' }), // 1 second over 24 hours
        }),
      });

      const p1 = client.request('/over-one-day');
      const p2 = client.request('/pending-in-queue').catch((err) => err);

      const res = await p1;
      assert.equal(res.status, 429);
      assert.equal(client.halted, true);

      // The queued item must be rejected because client halted
      const err2 = await p2;
      assert.match(err2.message, /exceeds the retry delay limit/i);

      // Any subsequent request must be rejected immediately
      await assert.rejects(
        client.request('/after-halt'),
        /exceeds the retry delay limit/i
      );
    });

    it('handles negative Retry-After headers safely without crashing', async () => {
      let calls = 0;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              status: 429,
              headers: new Headers({ 'retry-after': '-60' }), // Negative Retry-After
            };
          }
          return { status: 200, headers: new Headers() };
        },
      });
      client.cooldownMs = 10;
      client.intervalMs = 5;

      const res = await client.request('/negative-retry-after');
      assert.equal(res.status, 200);
      assert.equal(calls, 2);
      assert.equal(client.halted, false);
      client.destroy();
    });

    it('handles HTTP-date in the past safely in Retry-After header', async () => {
      let calls = 0;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: async () => {
          calls += 1;
          if (calls === 1) {
            // An HTTP-date well in the past
            return {
              status: 429,
              headers: new Headers({ 'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT' }),
            };
          }
          return { status: 200, headers: new Headers() };
        },
      });
      client.cooldownMs = 10;
      client.intervalMs = 5;

      const res = await client.request('/past-date');
      assert.equal(res.status, 200);
      assert.equal(calls, 2);
      assert.equal(client.halted, false);
      client.destroy();
    });

    it('destroy() halts client, cancels pending timers, and rejects queued work immediately', async () => {
      let activeResolver;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: () => new Promise((resolve) => { activeResolver = resolve; }),
      });
      client.intervalMs = 10;

      const p1 = client.request('/active-job');
      const p2 = client.request('/queued-job-1').catch((err) => err);
      const p3 = client.request('/queued-job-2').catch((err) => err);

      assert.equal(client.queue.length, 2);
      client.destroy();

      assert.equal(client.halted, true);
      assert.equal(client.timer, null);
      assert.equal(client.queue.length, 0);

      const err2 = await p2;
      assert.match(err2.message, /Client destroyed/i);
      const err3 = await p3;
      assert.match(err3.message, /Client destroyed/i);

      activeResolver({ status: 200, headers: new Headers() });
      await p1;
    });
  });

  // =========================================================================
  // F5: CSV Parsing & Telemetry Normalization Boundaries (>=5 tests)
  // =========================================================================
  describe('F5: CSV Parsing & Telemetry Normalization Boundaries', () => {
    let profileId;

    before(async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Tier 2 CSV API', baseUrl: 'https://api.csv2.test' },
        headers: authUser.authHeaders,
      });
      profileId = profRes.data.id;
    });

    it('accepts full-size files through both authenticated JSON envelopes only', async () => {
      const send = (route, body) => harness.request(route, { method: 'POST', body, headers: authUser.authHeaders });
      for (const [format, prefix] of [['csv', 'timestamp,status,note\n0,200,'], ['json', '[{"timestamp":0,"status":200}]']]) {
        const content = prefix.padEnd(IMPORT_LIMITS.maxBytes, format === 'csv' ? '\t' : ' ');
        for (const route of ['imports', 'import-preview']) {
          const url = `/api-profiles/${profileId}/${route}`;
          const res = await send(url, { format, content });
          assert.equal(res.status, route === 'imports' ? 201 : 200);
          assert.deepEqual(res.data.trace.observations.map(o => o.accepted), [true]);
          assert.equal((await send(url, { format, content: content + ' ' })).status, 422);
        }
        assert.equal((await send('/simulations', { format, content })).status, 413);
      }
    });

    it('accepts CSV at exact 256KB body limit and rejects 256KB + 1 byte', () => {
      const maxBytes = IMPORT_LIMITS.maxBytes; // 262144 bytes
      const header = 'timestamp,status,note\n';
      const prefix = '1704067200000,200,"';
      const suffix = '"\n';
      const padLen = maxBytes - header.length - prefix.length - suffix.length;
      const validCsv = header + prefix + 'a'.repeat(padLen) + suffix;

      assert.equal(Buffer.byteLength(validCsv), maxBytes);

      // Exact 256KB payload succeeds
      const valid = normalizeImport(validCsv, { format: 'csv' });
      assert.equal(valid.trace.observations.length, 1);

      // 256KB + 1 byte fails
      const invalidCsv = validCsv + 'x';
      assert.equal(Buffer.byteLength(invalidCsv), maxBytes + 1);

      assert.throws(
        () => normalizeImport(invalidCsv, { format: 'csv' }),
        (err) => err.status === 422 && /Import exceeds 262144 bytes/i.test(err.message)
      );
    });

    it('accepts CSV with exactly 2000 records and rejects 2001 records', async () => {
      // 2000 records boundary
      const lines2000 = ['timestamp,status'];
      for (let i = 0; i < 2000; i += 1) {
        lines2000.push(`1704067200000,${i % 2 === 0 ? '200' : '429'}`);
      }
      const csv2000 = lines2000.join('\n');

      const res2000 = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: csv2000 },
        headers: authUser.authHeaders,
      });
      assert.equal(res2000.status, 201);
      assert.equal(res2000.data.observation_count, 2000);

      // 2001 records boundary (exceeds maxRecords limit)
      lines2000.push('1704067200000,200');
      const csv2001 = lines2000.join('\n');

      const res2001 = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: csv2001 },
        headers: authUser.authHeaders,
      });
      assert.equal(res2001.status, 422);
      assert.match(res2001.data.error.message, /Import must contain 1 through 2000 records/i);
    });

    it('accepts timestamp span of exactly 86,400,000ms and rejects 86,400,001ms', async () => {
      const t0 = 1704067200000;
      const tExact = t0 + 86_400_000;
      const csvExact = `timestamp,status\n${t0},200\n${tExact},200\n`;

      const resExact = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: csvExact },
        headers: authUser.authHeaders,
      });
      assert.equal(resExact.status, 201);
      assert.equal(resExact.data.trace.metadata.durationMs, 86_400_000);

      const tOver = t0 + 86_400_001;
      const csvOver = `timestamp,status\n${t0},200\n${tOver},200\n`;

      const resOver = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: csvOver },
        headers: authUser.authHeaders,
      });
      assert.equal(resOver.status, 422);
      assert.match(resOver.data.error.message, /Import duration cannot exceed 86400000 milliseconds/i);
    });

    it('parses multi-line quoted CSV cells with CRLF without row splitting', async () => {
      const multiLineCsv =
        'timestamp,status,note\r\n' +
        '1704067200000,200,"First line\r\nSecond line with comma, and text"\r\n' +
        '1704067201000,429,"Another\r\nmultiline cell"\r\n';

      const res = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: multiLineCsv },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      assert.equal(res.data.observation_count, 2);
      assert.equal(res.data.trace.observations.length, 2);
      assert.equal(res.data.trace.observations[0].accepted, true);
      assert.equal(res.data.trace.observations[1].accepted, false);
    });

    it('strips UTF-8 BOM immediately preceding header row', async () => {
      const bomCsv = '\uFEFFtimestamp,status\n1704067200000,200\n';

      const res = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: bomCsv },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      assert.equal(res.data.observation_count, 1);
      assert.equal(res.data.trace.observations[0].accepted, true);
    });
  });

  // =========================================================================
  // F6: Policy Serialization Symmetry Boundaries (>=5 tests)
  // =========================================================================
  describe('F6: Policy Serialization Symmetry Boundaries', () => {
    it('restores client policy with missing optional fields using safe defaults', () => {
      const minimalSaved = {
        exportJson: {
          recommendations: {
            safeRequestBudget: { value: 10 },
            suggestedIntervalMs: { value: 200 },
            cooldownMs: { value: 2000 },
            maxInFlightRequests: { value: 1 },
            backpressureQueueSize: { value: 20 },
          },
        },
      };

      const restored = restoreClientPolicy(minimalSaved);
      assert.equal(restored.leadingModel, 'generic');
      assert.equal(restored.isAmbiguous, false);
      assert.deepEqual(restored.modelGuidance, []);
      assert.ok(restored.clientCodeSnippet.includes('RateLimitedApiClient'));
      assert.equal(restored.safeEffectiveLimit, 10);
      assert.equal(restored.suggestedIntervalMs, 200);
      assert.equal(restored.cooldownMs, 2000);
      assert.equal(restored.maxInFlight, 1);
    });

    it('handles latestSnapshot with all null rate-limit headers gracefully', () => {
      const policy = generateClientPolicy({
        profile: { name: 'Null Snapshot API' },
        latestSnapshot: {
          extractedLimits: { resetSeconds: null, retryAfterSeconds: null, limit: null },
        },
      });

      assert.equal(Number.isNaN(policy.safeEffectiveLimit), false);
      assert.equal(Number.isNaN(policy.suggestedIntervalMs), false);
      assert.equal(Number.isNaN(policy.cooldownMs), false);
      assert.ok(policy.safeEffectiveLimit >= 1);
      assert.ok(policy.suggestedIntervalMs > 0);
      assert.ok(policy.cooldownMs > 0);
    });

    it('preserves unicode and special characters in exportJson serialization', () => {
      const specialName = 'Special <Chars> & "Quotes" \' 🚀 API';
      const policy = generateClientPolicy({
        profile: { name: specialName },
      });

      assert.equal(policy.exportJson.apiName, specialName);
      const jsonString = JSON.stringify(policy.exportJson);
      const parsed = JSON.parse(jsonString);
      assert.equal(parsed.apiName, specialName);
      assert.ok(policy.markdownReport.includes('Special &#60;Chars&#62; &#38; &#34;Quotes&#34; &#39; 🚀 API'));
    });

    it('guarantees safeEffectiveLimit rounds to at least 1 at lower boundary', () => {
      const policy = generateClientPolicy({
        inferenceResult: {
          bestCandidates: [
            { model: 'fixed-window', parameters: { limit: 1, windowMs: 1000 } },
          ],
        },
      });

      // 1 * 0.85 = 0.85; Math.floor(0.85) = 0, but safeEffectiveLimit must be at least 1
      assert.equal(policy.safeEffectiveLimit, 1);
    });

    it('rejects policy restoration when recommendations object is missing', () => {
      assert.throws(
        () => restoreClientPolicy({}),
        /Saved policy is missing recommendations/
      );
      assert.throws(
        () => restoreClientPolicy({ exportJson: {} }),
        /Saved policy is missing recommendations/
      );
    });
  });

  // =========================================================================
  // F7: Authentication & Multi-User Data Isolation Boundaries (>=5 tests)
  // =========================================================================
  describe('F7: Authentication & Multi-User Data Isolation Boundaries', () => {
    it('accepts password of exact minimum length (8 chars) and rejects 7 chars', async () => {
      // 8 chars password succeeds
      const okRes = await harness.request('/auth/signup', {
        method: 'POST',
        body: { email: 'pass8@example.test', password: 'P@ssw0rd' },
      });
      assert.equal(okRes.status, 201);

      // 7 chars password fails
      const failRes = await harness.request('/auth/signup', {
        method: 'POST',
        body: { email: 'pass7@example.test', password: 'P@ssw0r' },
      });
      assert.equal(failRes.status, 400);
      assert.match(failRes.data.error.message, /Password must be at least 8 characters long/i);
    });

    it('accepts maximum email length of 254 chars and rejects 255 chars', async () => {
      const localPart = 'a'.repeat(64);
      const domainPart = 'b'.repeat(185) + '.com';
      const email254 = `${localPart}@${domainPart}`;
      assert.equal(email254.length, 254);

      // 254 characters email succeeds
      const okRes = await harness.request('/auth/signup', {
        method: 'POST',
        body: { email: email254, password: 'Password123!' },
      });
      assert.equal(okRes.status, 201);

      // 255 characters email fails validation
      const email255 = `${localPart}@${'b'.repeat(186)}.com`;
      assert.equal(email255.length, 255);

      const failRes = await harness.request('/auth/signup', {
        method: 'POST',
        body: { email: email255, password: 'Password123!' },
      });
      assert.equal(failRes.status, 400);
    });

    it('revokes all concurrent active sessions upon password reset', async () => {
      const email = 'concurrent-rot@example.test';
      const initialPassword = 'InitialPassword123!';

      // 1. Create authenticated user (Session A)
      const userA = await harness.createAuthenticatedUser({
        email,
        password: initialPassword,
      });

      // 2. Client 2 signs in concurrently (Session B)
      const signinB = await harness.request('/auth/signin', {
        method: 'POST',
        body: { email, password: initialPassword },
      });
      assert.equal(signinB.status, 200);
      const cookieB = signinB.headers.get('set-cookie');
      const tokenB = cookieB.match(/limitscope_session=([^;]+)/)?.[1];
      const tokenA = userA.sessionToken;

      assert.notEqual(tokenA, tokenB, 'Sessions A and B should have distinct tokens');

      // Verify both sessions are currently active
      const meA1 = await harness.request('/auth/me', { headers: userA.authHeaders });
      assert.equal(meA1.data.authenticated, true);
      const meB1 = await harness.request('/auth/me', {
        headers: { cookie: `limitscope_session=${tokenB}` },
      });
      assert.equal(meB1.data.authenticated, true);

      // 3. Perform password reset
      await harness.request('/auth/forgot-password', {
        method: 'POST',
        body: { email },
      });
      const resetEmail = harness.sentEmails.find(
        (e) => e.type === 'reset' && e.email === email
      );
      const resetRes = await harness.request('/auth/reset-password', {
        method: 'POST',
        body: { token: resetEmail.token, password: 'RotatedPassword456!' },
      });
      assert.equal(resetRes.status, 200);

      // 4. Verify BOTH Session A and Session B are now revoked
      const meA2 = await harness.request('/auth/me', { headers: userA.authHeaders });
      assert.equal(meA2.data.authenticated, false);

      const meB2 = await harness.request('/auth/me', {
        headers: { cookie: `limitscope_session=${tokenB}` },
      });
      assert.equal(meB2.data.authenticated, false);

      // 5. Signing in with old password fails
      const badSignin = await harness.request('/auth/signin', {
        method: 'POST',
        body: { email, password: initialPassword },
      });
      assert.equal(badSignin.status, 401);

      // 6. Signing in with new password succeeds
      const goodSignin = await harness.request('/auth/signin', {
        method: 'POST',
        body: { email, password: 'RotatedPassword456!' },
      });
      assert.equal(goodSignin.status, 200);
    });

    it('rejects requests presenting an expired session token', async () => {
      const expiredSessionToken = 'expired-session-token-random-12345';
      const res = await harness.request('/api-profiles', {
        method: 'GET',
        headers: { authorization: `Bearer ${expiredSessionToken}` },
      });
      assert.equal(res.status, 401);
      assert.equal(res.data.error.code, 'UNAUTHORIZED');
    });

    it('rejects state-changing POST requests on CSRF token mismatch', async () => {
      // 1. Missing CSRF header while presenting session cookie
      const missingCsrfRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'CSRF Missing API', baseUrl: 'https://api.csrfmissing.test' },
        headers: {
          cookie: authUser.cookie,
          // Omitting x-csrf-token
        },
      });
      assert.equal(missingCsrfRes.status, 403);
      assert.equal(missingCsrfRes.data.error.code, 'CSRF_TOKEN_INVALID');

      // 2. Mismatched CSRF header
      const mismatchCsrfRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'CSRF Mismatch API', baseUrl: 'https://api.csrfmismatch.test' },
        headers: {
          cookie: authUser.cookie,
          'x-csrf-token': 'completely-wrong-csrf-token',
        },
      });
      assert.equal(mismatchCsrfRes.status, 403);
      assert.equal(mismatchCsrfRes.data.error.code, 'CSRF_TOKEN_INVALID');

      // 3. Valid CSRF header succeeds
      const validCsrfRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'CSRF Valid API', baseUrl: 'https://api.csrfvalid.test' },
        headers: authUser.authHeaders,
      });
      assert.equal(validCsrfRes.status, 201);
    });
  });

  // =========================================================================
  // F8: Active Inspection SSRF & IP Guards Boundaries (>=5 tests)
  // =========================================================================
  describe('F8: Active Inspection SSRF & IP Guards Boundaries', () => {
    it('rejects target URLs with embedded user credentials (userinfo)', async () => {
      // Direct validation
      assert.throws(
        () => validateTargetUrl('https://user:pass@example.com'),
        (err) => err.code === 'CREDENTIALS_IN_URL'
      );

      // Route-level validation on profile creation
      const res = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Creds API', baseUrl: 'https://admin:secret@api.vendor.test' },
        headers: authUser.authHeaders,
      });
      assert.equal(res.status, 422);
    });

    it('normalizes and blocks hex-encoded IPv4 loopback (0x7f000001)', () => {
      // URL standard normalizes 0x7f000001 to 127.0.0.1
      assert.throws(
        () => validateTargetUrl('https://0x7f000001'),
        (err) => err.code === 'SSRF_BLOCKED_IP'
      );
    });

    it('blocks IPv6 addresses outside global unicast boundary or in documentation prefixes', () => {
      // Documentation prefix 2001:db8::1 (disallowed)
      assert.equal(isDisallowedIp('2001:db8::1'), true);

      // Link-local prefix fe80::1 (disallowed)
      assert.equal(isDisallowedIp('fe80::1'), true);

      // Unique local prefix fc00::1 (disallowed)
      assert.equal(isDisallowedIp('fc00::1'), true);

      // Global unicast address in 2000::/3 range (allowed)
      assert.equal(isDisallowedIp('2600:1f18:43b7::1'), false);
    });

    it('handles DNS resolution failure cleanly with 502 DNS_RESOLUTION_FAILED', async (t) => {
      t.mock.method(dns, 'lookup', async () => { throw new Error('Synthetic DNS failure'); });
      await assert.rejects(
        resolveAndValidateHost('nonexistent-domain-that-does-not-exist-limitscope.invalid'),
        (err) => err.code === 'DNS_RESOLUTION_FAILED' && err.status === 502
      );
    });

    it('accepts allowed port 8443 and rejects adjacent port 8444', () => {
      // Port 8443 is permitted
      const valid = validateTargetUrl('https://api.example.test:8443');
      assert.equal(valid.port, 8443);

      // Adjacent port 8444 is disallowed
      assert.throws(
        () => validateTargetUrl('https://api.example.test:8444'),
        (err) => err.code === 'DISALLOWED_PORT'
      );
    });
  });

  // =========================================================================
  // F9: Distributed Leases & Operational Health Boundaries (>=5 tests)
  // =========================================================================
  describe('F9: Distributed Leases & Operational Health Boundaries', () => {
    it('rejects outbound requests when concurrency queue exceeds capacity (> 2 pending jobs)', async () => {
      resetOutboundConcurrencyState();

      // 1. Acquire active job slot (active = 1)
      const release1 = await acquireOutboundSlot({ timeoutMs: 100 });

      // 2. Queue job 2 and job 3 (queued = 2)
      const p2 = acquireOutboundSlot({ timeoutMs: 100 });
      const p3 = acquireOutboundSlot({ timeoutMs: 100 });

      // Small tick to ensure promises are queued
      await new Promise((resolve) => setTimeout(resolve, 10));

      // 3. Attempting 4th job must be rejected immediately with 429 CONCURRENCY_LIMIT_EXCEEDED
      await assert.rejects(
        acquireOutboundSlot({ timeoutMs: 100 }),
        (err) => err.code === 'CONCURRENCY_LIMIT_EXCEEDED' && err.status === 429
      );

      // Cleanup
      await release1();
      const release2 = await p2;
      await release2();
      const release3 = await p3;
      await release3();
      resetOutboundConcurrencyState();
    });

    it('handles lease renewal failure cleanly by invalidating execution', async () => {
      resetOutboundConcurrencyState();
      const mockRepo = {
        async acquireConcurrencyLease() {
          return { allowed: true, ownerToken: 'owner-token-mock-123' };
        },
        async renewConcurrencyLease() {
          return false; // Simulate lease lost
        },
        async releaseConcurrencyLease() {
          return true;
        },
      };

      const release = await acquireOutboundSlot({ repository: mockRepo, ttlMs: 50 });

      // When lease renewal fails, assertValid detects the loss and throws 503
      await assert.rejects(
        release.assertValid(),
        (err) => err.code === 'INSPECTION_LEASE_LOST' && err.status === 503
      );

      await release();
      resetOutboundConcurrencyState();
    });

    it('resets hourly outbound quota when timestamp rolls over to the next hour window', async () => {
      const budgetStore = new Map();
      const mockRepo = {
        async checkAndReserveBudgetBatch(checks, count) {
          for (const check of checks) {
            const key = `${check.scopeType}:${check.scopeKey}:${check.windowType}:${check.windowStart.getTime()}`;
            const current = budgetStore.get(key) ?? 0;
            if (current + count > check.limit) {
              return { allowed: false, current, failedCheck: check };
            }
          }
          for (const check of checks) {
            const key = `${check.scopeType}:${check.scopeKey}:${check.windowType}:${check.windowStart.getTime()}`;
            budgetStore.set(key, (budgetStore.get(key) ?? 0) + count);
          }
          return { allowed: true };
        },
      };

      const t0 = new Date('2026-06-01T12:00:00.000Z');
      // Reserve full hourly quota (30) in two chunks (20 and 10 <= 25)
      const res1 = await reserveOutboundBudget(mockRepo, {
        profileId: 'prof-quota-1',
        userId: 'quota-user',
        host: 'api.quota.test',
        count: 20,
        now: t0,
      });
      assert.equal(res1.success, true);

      const res2 = await reserveOutboundBudget(mockRepo, {
        profileId: 'prof-quota-1',
        userId: 'quota-user',
        host: 'api.quota.test',
        count: 10,
        now: t0,
      });
      assert.equal(res2.success, true);

      // 31st request in same hour is rejected
      await assert.rejects(
        reserveOutboundBudget(mockRepo, {
          profileId: 'prof-quota-1',
          userId: 'quota-user',
          host: 'api.quota.test',
          count: 1,
          now: t0,
        }),
        (err) => err.code === 'OUTBOUND_BUDGET_EXHAUSTED' && err.status === 429
      );

      // Advance clock by 1 hour (hour 13)
      const t1 = new Date('2026-06-01T13:00:00.000Z');
      const resNextHour = await reserveOutboundBudget(mockRepo, {
        profileId: 'prof-quota-1',
        userId: 'quota-user',
        host: 'api.quota.test',
        count: 1,
        now: t1,
      });
      assert.equal(resNextHour.success, true);
    });

    it('enforces 240-second hosted execution budget cutoff warning on Vercel', async () => {
      process.env.VERCEL = '1';
      process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
      process.env.ENABLE_HOSTED_ACTIVE_INSPECTION = 'true';

      try {
        // Schedule: 25 requests with 10,000ms inter-arrival:
        // 25 * 5000 + 24 * 10000 = 125,000 + 240,000 = 365,000ms > 240,000ms (budget)
        await assert.rejects(
          performControlledObservationRun(
            {},
            {
              profileId: 'prof-vercel-test',
              targetUrl: 'https://api.vercel-budget.test',
              authAck: true,
              requestCount: 25,
              interArrivalMs: 10000,
            }
          ),
          (err) =>
            err.code === 'OBSERVATION_SCHEDULE_TOO_LONG' &&
            err.status === 422 &&
            /Observation schedule exceeds the hosted execution budget/i.test(err.message)
        );
      } finally {
        delete process.env.VERCEL;
        delete process.env.ENABLE_OUTBOUND_INSPECTION;
        delete process.env.ENABLE_HOSTED_ACTIVE_INSPECTION;
      }
    });

    it('fails closed on invalid budget reservation parameters', async () => {
      // Missing profile ID
      await assert.rejects(
        reserveOutboundBudget({}, { profileId: '', host: 'api.test', count: 1 }),
        (err) => err.code === 'INVALID_BUDGET_SCOPE' && err.status === 400
      );

      // Count <= 0
      await assert.rejects(
        reserveOutboundBudget({}, { profileId: 'p1', userId: 'uid', host: 'api.test', count: 0 }),
        (err) => err.code === 'INVALID_BUDGET_COUNT' && err.status === 422
      );

      // Count exceeding maxObservationRun
      await assert.rejects(
        reserveOutboundBudget(
          {},
          { profileId: 'p1', userId: 'uid', host: 'api.test', count: OUTBOUND_BUDGETS.maxObservationRun + 1 }
        ),
        (err) => err.code === 'INVALID_BUDGET_COUNT' && err.status === 422
      );
    });
  });
});
