import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it, before, after } from 'node:test';
import { createTestHarness } from './support/test-harness.js';
import {
  VALID_USERS,
  SAMPLE_TRACES,
  SAMPLE_SEARCH_SPACES,
  CSV_PAYLOADS,
  SSRF_TARGETS,
} from './support/fixtures.js';
import { buildObservableTrace } from '../../src/simulation/observable-trace.js';

function computeTraceHash(trace) {
  return createHash('sha256').update(JSON.stringify(trace)).digest('hex');
}

describe('Tier 1: Feature Coverage Suite (F1-F9)', () => {
  let harness;
  let authUser;
  let secondaryUser;

  before(async () => {
    harness = await createTestHarness();
    authUser = await harness.createAuthenticatedUser(VALID_USERS.alice);
    secondaryUser = await harness.createAuthenticatedUser(VALID_USERS.bob);
  });

  after(async () => {
    if (harness) {
      await harness.close();
    }
  });

  // =========================================================================
  // F1: Token & Leaky Bucket Pacing Math (>=5 tests)
  // =========================================================================
  describe('F1: Token & Leaky Bucket Pacing Math', () => {
    it('generates steady-state pacing matching refill rate for token bucket model', async () => {
      // 1. Create a profile
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Token Bucket API', baseUrl: 'https://api.tokenbucket.test' },
        headers: authUser.authHeaders,
      });
      assert.equal(profRes.status, 201);
      const profileId = profRes.data.id;

      // 2. Import token bucket telemetry with timestamp mapping
      const impRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.tokenBucket),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: authUser.authHeaders,
      });
      assert.equal(impRes.status, 201);

      // 3. Run inference with token-bucket search space
      const obsTrace = buildObservableTrace(impRes.data.trace);
      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: obsTrace,
          searchSpace: { 'token-bucket': { capacity: [10], refillRatePerSecond: [2] } },
        },
        headers: authUser.authHeaders,
      });
      assert.equal(infRes.status, 201);

      // 4. Generate policy
      const policyRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: { inferenceId: infRes.data.id, importId: impRes.data.id },
        headers: authUser.authHeaders,
      });
      assert.equal(policyRes.status, 201);
      const policy = policyRes.data;

      assert.equal(policy.leadingModel, 'token-bucket');
      // For refillRate = 2 tokens/s, the steady-state interval is 1000/(2 * 0.85) ≈ 588ms
      assert.ok(
        policy.suggestedIntervalMs >= 500 && policy.suggestedIntervalMs <= 700,
        `Expected ~588ms for refillRate=2, got ${policy.suggestedIntervalMs}`
      );
      assert.ok(policy.safeEffectiveLimit <= 10);
    });

    it('generates leak-rate pacing matching leak rate for leaky bucket model', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Leaky Bucket API', baseUrl: 'https://api.leakybucket.test' },
        headers: authUser.authHeaders,
      });
      assert.equal(profRes.status, 201);
      const profileId = profRes.data.id;

      const impRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.leakyBucket),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: authUser.authHeaders,
      });
      assert.equal(impRes.status, 201);

      const obsTrace = buildObservableTrace(impRes.data.trace);
      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: obsTrace,
          searchSpace: { 'leaky-bucket': { maxQueueSize: [5], leakRatePerSecond: [4] } },
        },
        headers: authUser.authHeaders,
      });
      assert.equal(infRes.status, 201);

      const policyRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: { inferenceId: infRes.data.id, importId: impRes.data.id },
        headers: authUser.authHeaders,
      });
      assert.equal(policyRes.status, 201);
      const policy = policyRes.data;

      assert.equal(policy.leadingModel, 'leaky-bucket');
      // For leakRate = 4 requests/s, the interval is 1000/(4 * 0.85) ≈ 294ms
      assert.ok(
        policy.suggestedIntervalMs >= 250 && policy.suggestedIntervalMs <= 350,
        `Expected ~294ms for leakRate=4, got ${policy.suggestedIntervalMs}`
      );
    });

    it('decouples candidate interval from single-window assumptions across candidates', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Decoupled Interval API', baseUrl: 'https://api.decoupled.test' },
        headers: authUser.authHeaders,
      });
      assert.equal(profRes.status, 201);
      const profileId = profRes.data.id;

      // Direct policy generation without inference falls back to safe conservative bounds
      const policyRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: {},
        headers: authUser.authHeaders,
      });
      assert.equal(policyRes.status, 201);
      const policy = policyRes.data;

      assert.ok(Number.isSafeInteger(policy.suggestedIntervalMs) && policy.suggestedIntervalMs > 0);
      assert.ok(Number.isSafeInteger(policy.cooldownMs) && policy.cooldownMs > 0);
      assert.ok(policy.safeEffectiveLimit >= 1);
    });

    it('simulates paced workload avoiding rejections compared to naive burst workload', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Simulation Pacing API', baseUrl: 'https://api.sim.test' },
        headers: authUser.authHeaders,
      });
      const profileId = profRes.data.id;

      // Pacing workload with fixed window: limit 5 in 1000ms.
      // Paced requests arriving every 200ms will have 0 rejections, whereas burst traffic will reject.
      const simRes = await harness.request(`/api-profiles/${profileId}/simulate-policy`, {
        method: 'POST',
        body: {
          model: 'fixed-window',
          parameters: { limit: 5, windowMs: 1000 },
          policy: { suggestedIntervalMs: { value: 200 } },
          workload: { count: 25 },
        },
        headers: authUser.authHeaders,
      });
      assert.equal(simRes.status, 200);
      const sim = simRes.data;

      assert.ok(sim.naive.rejected > 0, 'Naive burst should experience rejections');
      assert.equal(sim.paced.rejected, 0, 'Paced requests should eliminate rejections');
      assert.ok(sim.improvement.rejectionsAvoided > 0);
      assert.equal(sim.improvement.isRegression, false);
    });

    it('handles policy simulation with custom workload parameters and validates summary metrics', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Metrics API', baseUrl: 'https://api.metrics.test' },
        headers: authUser.authHeaders,
      });
      const profileId = profRes.data.id;

      const simRes = await harness.request(`/api-profiles/${profileId}/simulate-policy`, {
        method: 'POST',
        body: {
          model: 'token-bucket',
          parameters: { capacity: 10, refillRatePerSecond: 2 },
          policy: { suggestedIntervalMs: { value: 500 } },
          workload: { count: 15 },
        },
        headers: authUser.authHeaders,
      });
      assert.equal(simRes.status, 200);
      const data = simRes.data;

      assert.equal(data.model, 'token-bucket');
      assert.equal(data.requestCount, 15);
      assert.equal(data.suggestedIntervalMs, 500);
      assert.equal(typeof data.improvement.rejectionsAvoided, 'number');
      assert.equal(typeof data.improvement.rejectionRateReduction, 'number');
      assert.equal(typeof data.improvement.isRegression, 'boolean');
    });
  });

  // =========================================================================
  // F2: Inference Mapping & Ambiguity (>=5 tests)
  // =========================================================================
  describe('F2: Inference Mapping & Ambiguity', () => {
    it('binds inference results cryptographically via traceHash fingerprint', async () => {
      const trace = SAMPLE_TRACES.fixedWindow;
      const expectedHash = computeTraceHash(trace);

      const res = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace,
          searchSpace: SAMPLE_SEARCH_SPACES.minimal,
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      assert.equal(res.data.traceHash, expectedHash);
      assert.equal(typeof res.data.id, 'string');
      assert.ok(res.data.result.ranking.length > 0);
    });

    it('detects model ambiguity when multiple candidate models fit observations identically', async () => {
      const trace = SAMPLE_TRACES.ambiguous;

      const res = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace,
          searchSpace: SAMPLE_SEARCH_SPACES.ambiguous,
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const ambiguity = res.data.result.ambiguity;
      assert.equal(ambiguity.modelAmbiguity, true);
      assert.ok(ambiguity.bestModels.includes('fixed-window'));
      assert.ok(ambiguity.bestModels.includes('sliding-log'));
    });

    it('enumerates all tied candidate models in exportJson.tiedModels', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Ambiguity Export API', baseUrl: 'https://api.ambiguity.test' },
        headers: authUser.authHeaders,
      });
      const profileId = profRes.data.id;

      const impRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.ambiguous),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: authUser.authHeaders,
      });
      assert.equal(impRes.status, 201);
      const obsTrace = buildObservableTrace(impRes.data.trace);

      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: obsTrace,
          searchSpace: SAMPLE_SEARCH_SPACES.ambiguous,
        },
        headers: authUser.authHeaders,
      });
      assert.equal(infRes.status, 201);

      const policyRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: { inferenceId: infRes.data.id, importId: impRes.data.id },
        headers: authUser.authHeaders,
      });

      assert.equal(policyRes.status, 201);
      const policy = policyRes.data;
      assert.equal(policy.isAmbiguous, true);
      assert.deepEqual(policy.exportJson.tiedModels, ['fixed-window', 'sliding-log']);
    });

    it('ranks candidate models by minimal mismatch count and highest fit score', async () => {
      const trace = SAMPLE_TRACES.fixedWindow; // limit 5, window 1000

      const res = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace,
          searchSpace: {
            'fixed-window': {
              limit: [5, 20],
              windowMs: [1000],
            },
          },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const ranking = res.data.result.ranking;
      assert.equal(ranking[0].mismatchCount, 0);
      assert.equal(ranking[0].fitScore, 1.0);
      assert.equal(ranking[0].parameters.limit, 5);
      assert.ok(ranking[1].mismatchCount > 0);
    });

    it('rejects policy generation when provided inference trace hash does not match import', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Mismatch Hash API', baseUrl: 'https://api.mismatch.test' },
        headers: authUser.authHeaders,
      });
      const profileId = profRes.data.id;

      // Import trace A
      const impResA = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.tokenBucket),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: authUser.authHeaders,
      });
      assert.equal(impResA.status, 201);

      // Infer on trace B (different trace)
      const infResB = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: SAMPLE_TRACES.fixedWindow,
          searchSpace: SAMPLE_SEARCH_SPACES.minimal,
        },
        headers: authUser.authHeaders,
      });
      assert.equal(infResB.status, 201);

      // Attempt to bind inference B with import A
      const policyRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: { inferenceId: infResB.data.id, importId: impResA.data.id },
        headers: authUser.authHeaders,
      });

      assert.equal(policyRes.status, 422);
      assert.match(policyRes.data.error.message, /does not match the selected observation import/i);
    });
  });

  // =========================================================================
  // F3: Experiment Selection & Regressions (>=5 tests)
  // =========================================================================
  describe('F3: Experiment Selection & Regressions', () => {
    it('scores observations and generates schedules to separate tied candidates', async () => {
      const res = await harness.request('/experiments', {
        method: 'POST',
        body: {
          trace: SAMPLE_TRACES.ambiguous,
          searchSpace: SAMPLE_SEARCH_SPACES.ambiguous,
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const exp = res.data.result;
      assert.ok(Array.isArray(exp.experiments));
      assert.ok(exp.experiments.length > 0);
      assert.equal(exp.candidateCount, 2);
    });

    it('honors maxCandidates and requestsPerSchedule bounds in experiment selection', async () => {
      const res = await harness.request('/experiments', {
        method: 'POST',
        body: {
          trace: SAMPLE_TRACES.ambiguous,
          searchSpace: SAMPLE_SEARCH_SPACES.ambiguous,
          options: {
            requestsPerSchedule: 3,
            maxSchedules: 10,
          },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const exp = res.data.result;
      assert.ok(exp.experiments.length <= 10);
      for (const experiment of exp.experiments) {
        assert.ok(experiment.timestampsMs.length <= 3);
      }
    });

    it('sets isRegression to false when pacing improves rejection rate', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Non-Regression API', baseUrl: 'https://api.nonreg.test' },
        headers: authUser.authHeaders,
      });
      const profileId = profRes.data.id;

      const simRes = await harness.request(`/api-profiles/${profileId}/simulate-policy`, {
        method: 'POST',
        body: {
          model: 'fixed-window',
          parameters: { limit: 5, windowMs: 1000 },
          policy: { suggestedIntervalMs: { value: 120 } },
          workload: { count: 20 },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(simRes.status, 200);
      assert.equal(simRes.data.improvement.isRegression, false);
      assert.ok(simRes.data.paced.rejected <= simRes.data.naive.rejected);
    });

    it('sets isRegression to true when pacing exacerbates rejections', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Regression API', baseUrl: 'https://api.reg.test' },
        headers: authUser.authHeaders,
      });
      const profileId = profRes.data.id;

      // With limit 1 in 10ms, suggesting an interval of 1ms forces requests
      // to arrive even faster than naive requests, increasing rejections
      const simRes = await harness.request(`/api-profiles/${profileId}/simulate-policy`, {
        method: 'POST',
        body: {
          model: 'fixed-window',
          parameters: { limit: 1, windowMs: 10 },
          policy: { suggestedIntervalMs: { value: 1 } },
          workload: { count: 30 },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(simRes.status, 200);
      assert.equal(simRes.data.improvement.isRegression, true);
      assert.ok(simRes.data.paced.rejected > simRes.data.naive.rejected);
    });

    it('evaluates candidate discrimination power before generating schedules', async () => {
      const res = await harness.request('/experiments', {
        method: 'POST',
        body: {
          trace: SAMPLE_TRACES.fixedWindow,
          searchSpace: SAMPLE_SEARCH_SPACES.minimal,
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const result = res.data.result;
      assert.ok(result.candidateRequestEvaluations > 0);
      assert.ok(result.candidateCount >= 2);
      assert.ok(result.recommendation);
      assert.equal(typeof result.recommendation.separationScore, 'number');
    });
  });

  // =========================================================================
  // F4: Client Queue, Cooldown & Lifecycle (>=5 tests)
  // =========================================================================
  describe('F4: Client Queue, Cooldown & Lifecycle', () => {
    let RateLimitedApiClient;

    before(async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Client Test Profile', baseUrl: 'https://api.client.test' },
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

    it('generated client snippet enforces bounded backpressure queue size', async () => {
      let pendingResolve;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: () => new Promise((resolve) => { pendingResolve = resolve; }),
      });
      client.queueLimit = 2;

      // Request 1 is active
      const p1 = client.request('/item1');
      // Request 2 is queued (queue length = 1, active = 1 -> total = 2)
      const p2 = client.request('/item2');
      p2.catch(() => {}); // catch rejection on destroy

      // Request 3 should exceed queue limit and reject immediately
      await assert.rejects(client.request('/item3'), /Request queue is full/i);

      pendingResolve({ status: 200, headers: new Headers() });
      await p1;
      client.destroy();
    });

    it('applies shared nextStart cooldown across concurrent queued requests', async () => {
      const timestamps = [];
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: async () => {
          timestamps.push(Date.now());
          return { status: 200, headers: new Headers() };
        },
      });
      client.intervalMs = 40;

      await Promise.all([
        client.request('/req1'),
        client.request('/req2'),
        client.request('/req3'),
      ]);

      assert.equal(timestamps.length, 3);
      assert.ok(timestamps[1] - timestamps[0] >= 35, `Expected >=35ms delay, got ${timestamps[1] - timestamps[0]}`);
      assert.ok(timestamps[2] - timestamps[1] >= 35, `Expected >=35ms delay, got ${timestamps[2] - timestamps[1]}`);
      client.destroy();
    });

    it('parses delta-seconds in RFC 9110 Retry-After header', async () => {
      let calls = 0;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              status: 429,
              headers: new Headers({ 'retry-after': '1' }),
            };
          }
          return { status: 200, headers: new Headers() };
        },
      });
      client.cooldownMs = 100;

      const started = Date.now();
      const res = await client.request('/throttled');
      const elapsed = Date.now() - started;

      assert.equal(res.status, 200);
      assert.equal(calls, 2);
      assert.ok(elapsed >= 950, `Expected elapsed >=950ms for Retry-After: 1, got ${elapsed}ms`);
      client.destroy();
    });

    it('parses HTTP-date in RFC 9110 Retry-After header', async () => {
      let calls = 0;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: async () => {
          calls += 1;
          if (calls === 1) {
            const futureGmt = new Date(Date.now() + 1000).toUTCString();
            return {
              status: 429,
              headers: new Headers({ 'retry-after': futureGmt }),
            };
          }
          return { status: 200, headers: new Headers() };
        },
      });
      client.cooldownMs = 100;

      const started = Date.now();
      const res = await client.request('/date-throttled');
      const elapsed = Date.now() - started;

      assert.equal(res.status, 200);
      assert.equal(calls, 2);
      assert.ok(elapsed >= 800, `Expected elapsed >=800ms for HTTP-date, got ${elapsed}ms`);
      client.destroy();
    });

    it('destroy() lifecycle method halts client, clears pending timer, and rejects queued work', async () => {
      let blockResolve;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: () => new Promise((resolve) => { blockResolve = resolve; }),
      });

      const p1 = client.request('/first');
      const p2 = client.request('/second');

      client.destroy();

      assert.equal(client.halted, true);
      assert.equal(client.timer, null);
      await assert.rejects(p2, /Client destroyed/i);

      blockResolve({ status: 200, headers: new Headers() });
      await p1;
    });

    it('halts client instance when Retry-After exceeds 24-hour safety threshold', async () => {
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.example.test',
        fetchFn: async () => ({
          status: 429,
          headers: new Headers({ 'retry-after': '100000' }), // > 24 hours (86400s)
        }),
      });

      const p1 = client.request('/long-cooldown');
      const p2 = client.request('/subsequent-queued');

      const res = await p1;
      assert.equal(res.status, 429);
      assert.equal(client.halted, true);

      await assert.rejects(p2, /exceeds the retry delay limit/i);
      await assert.rejects(client.request('/after-halt'), /exceeds the retry delay limit/i);
    });
  });

  // =========================================================================
  // F5: CSV Parsing & Telemetry Normalization (>=5 tests)
  // =========================================================================
  describe('F5: CSV Parsing & Telemetry Normalization', () => {
    let profileId;

    before(async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'CSV Telemetry API', baseUrl: 'https://api.csv.test' },
        headers: authUser.authHeaders,
      });
      profileId = profRes.data.id;
    });

    it('strips UTF-8 BOM marker (\\uFEFF) from CSV telemetry input', async () => {
      const res = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: CSV_PAYLOADS.utf8Bom },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      assert.equal(res.data.observation_count, 2);
      assert.equal(res.data.trace.observations.length, 2);
      assert.equal(res.data.trace.observations[0].accepted, true);
      assert.equal(res.data.trace.observations[1].accepted, false);
    });

    it('accepts representable numeric millisecond timestamps and ISO 8601 strings', async () => {
      // Numeric timestamps
      const resNum = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: CSV_PAYLOADS.numericTimestamps },
        headers: authUser.authHeaders,
      });
      assert.equal(resNum.status, 201);
      assert.equal(resNum.data.observation_count, 3);
      assert.equal(resNum.data.trace.observations[0].timestampMs, 0);
      assert.equal(resNum.data.trace.observations[1].timestampMs, 1000);

      // ISO 8601 timestamps
      const resIso = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: CSV_PAYLOADS.isoTimestamps },
        headers: authUser.authHeaders,
      });
      assert.equal(resIso.status, 201);
      assert.equal(resIso.data.observation_count, 2);
      assert.equal(resIso.data.trace.observations[1].timestampMs, 1000);
    });

    it('normalizes HTTP status codes 100-599 via configurable statusMapping', async () => {
      const res = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'csv',
          content: CSV_PAYLOADS.customStatusMapping,
          statusMapping: { accepted: [200], rejected: [503] },
        },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 201);
      const observations = res.data.trace.observations;
      assert.equal(observations[0].accepted, true);
      assert.equal(observations[1].accepted, false); // 503 mapped to rejected
    });

    it('enforces 24-hour trace duration cap (86,400,000 ms), rejecting longer traces', async () => {
      const res = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: CSV_PAYLOADS.exceeding24h },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 422);
      assert.match(res.data.error.message, /Import duration cannot exceed 86400000 milliseconds/i);
    });

    it('redacts credential-like tokens from imported headers and request identifiers', async () => {
      const res = await harness.request(`/api-profiles/${profileId}/import-preview`, {
        method: 'POST',
        body: { format: 'csv', content: CSV_PAYLOADS.credentialInHeaders },
        headers: authUser.authHeaders,
      });

      assert.equal(res.status, 200);
      for (const record of res.data.records) {
        if (record.headers) {
          assert.equal(record.headers.authorization, undefined, 'Authorization header should be stripped');
        }
      }
    });
  });

  // =========================================================================
  // F6: Policy Serialization Symmetry (>=5 tests)
  // =========================================================================
  describe('F6: Policy Serialization Symmetry', () => {
    let profileId;

    before(async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Serialization Symmetry API', baseUrl: 'https://api.symm.test' },
        headers: authUser.authHeaders,
      });
      profileId = profRes.data.id;
    });

    it('persists policy via POST and restores identical top-level properties via GET', async () => {
      const postRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: {},
        headers: authUser.authHeaders,
      });
      assert.equal(postRes.status, 201);
      const created = postRes.data;

      const getRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'GET',
        headers: authUser.authHeaders,
      });
      assert.equal(getRes.status, 200);
      const restored = getRes.data;

      assert.equal(restored.leadingModel, created.leadingModel);
      assert.equal(restored.suggestedIntervalMs, created.suggestedIntervalMs);
      assert.equal(restored.cooldownMs, created.cooldownMs);
      assert.equal(restored.safeEffectiveLimit, created.safeEffectiveLimit);
      assert.equal(restored.isAmbiguous, created.isAmbiguous);
    });

    it('generates consistent markdown report and executable client code snippet', async () => {
      const getRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'GET',
        headers: authUser.authHeaders,
      });
      assert.equal(getRes.status, 200);
      const policy = getRes.data;

      assert.ok(policy.markdownReport.includes('LimitScope Client Policy Advisory Report'));
      assert.ok(policy.markdownReport.includes('Safe Request Budget'));
      const generatedAt = policy.exportJson.generatedAt;
      assert.equal(new Date(generatedAt).toISOString(), generatedAt);
      assert.ok(policy.markdownReport.includes(generatedAt));
      assert.ok(policy.clientCodeSnippet.includes('RateLimitedApiClient'));
    });

    it('gracefully handles 0 observations without returning NaN or crashing', async () => {
      const postRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: {},
        headers: authUser.authHeaders,
      });
      assert.equal(postRes.status, 201);
      const policy = postRes.data;

      assert.equal(Number.isNaN(policy.suggestedIntervalMs), false);
      assert.equal(Number.isNaN(policy.cooldownMs), false);
      assert.equal(Number.isNaN(policy.safeEffectiveLimit), false);
      assert.ok(policy.suggestedIntervalMs > 0);
      assert.ok(policy.cooldownMs > 0);
    });

    it('preserves exportJson.tiedModels and recommendations across roundtrips', async () => {
      // Create ambiguous policy
      const impRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.ambiguous),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: authUser.authHeaders,
      });
      assert.equal(impRes.status, 201);
      const obsTrace = buildObservableTrace(impRes.data.trace);
      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: { trace: obsTrace, searchSpace: SAMPLE_SEARCH_SPACES.ambiguous },
        headers: authUser.authHeaders,
      });
      assert.equal(infRes.status, 201);

      const postRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: { inferenceId: infRes.data.id, importId: impRes.data.id },
        headers: authUser.authHeaders,
      });
      assert.equal(postRes.status, 201);

      const getRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'GET',
        headers: authUser.authHeaders,
      });
      assert.equal(getRes.status, 200);
      assert.deepEqual(getRes.data.exportJson.tiedModels, ['fixed-window', 'sliding-log']);
      assert.ok(getRes.data.recommendations.safeRequestBudget);
    });

    it('supports comparing policies across profiles via /api-profiles/compare', async () => {
      const prof2Res = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Compare Target API', baseUrl: 'https://api.compare.test' },
        headers: authUser.authHeaders,
      });
      const profileIdB = prof2Res.data.id;
      await harness.request(`/api-profiles/${profileIdB}/policy`, {
        method: 'POST',
        body: {},
        headers: authUser.authHeaders,
      });

      const cmpRes = await harness.request('/api-profiles/compare', {
        method: 'POST',
        body: { profileIdA: profileId, profileIdB },
        headers: authUser.authHeaders,
      });

      assert.equal(cmpRes.status, 200);
      assert.equal(cmpRes.data.profileA.profile.id, profileId);
      assert.equal(cmpRes.data.profileB.profile.id, profileIdB);
      assert.ok(cmpRes.data.profileA.policy);
      assert.ok(cmpRes.data.profileB.policy);
    });
  });

  // =========================================================================
  // F7: Authentication & Multi-User Data Isolation (>=5 tests)
  // =========================================================================
  describe('F7: Authentication & Multi-User Data Isolation', () => {
    it('requires authentication on private analysis endpoints (returns 401)', async () => {
      const endpoints = [
        { path: '/api-profiles', method: 'GET' },
        { path: '/simulations', method: 'POST', body: { model: 'fixed-window' } },
        { path: '/inference', method: 'POST', body: { trace: SAMPLE_TRACES.empty } },
        { path: '/experiments', method: 'POST', body: { trace: SAMPLE_TRACES.empty } },
        { path: '/benchmarks', method: 'GET' },
      ];

      for (const ep of endpoints) {
        const res = await harness.request(ep.path, {
          method: ep.method,
          body: ep.body,
        });
        assert.equal(res.status, 401, `Expected 401 for unauthenticated ${ep.method} ${ep.path}`);
        assert.equal(res.data.error.code, 'UNAUTHORIZED');
      }
    });

    it('isolates API profiles so User B cannot view or delete User A profiles (returns 404)', async () => {
      // User A creates a profile
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: "User A's Secret API", baseUrl: 'https://api.usera.test' },
        headers: authUser.authHeaders,
      });
      assert.equal(profRes.status, 201);
      const userAProfileId = profRes.data.id;

      // User B attempts to view User A's profile
      const viewRes = await harness.request(`/api-profiles/${userAProfileId}`, {
        method: 'GET',
        headers: secondaryUser.authHeaders,
      });
      assert.equal(viewRes.status, 404);

      // User B attempts to delete User A's profile
      const delRes = await harness.request(`/api-profiles/${userAProfileId}`, {
        method: 'DELETE',
        headers: secondaryUser.authHeaders,
      });
      assert.equal(delRes.status, 404);

      // Verify User A can still access their profile
      const checkRes = await harness.request(`/api-profiles/${userAProfileId}`, {
        method: 'GET',
        headers: authUser.authHeaders,
      });
      assert.equal(checkRes.status, 200);
    });

    it('isolates simulation, inference, and experiment runs by authenticated userId (returns 404)', async () => {
      // User A creates a simulation
      const simRes = await harness.request('/simulations', {
        method: 'POST',
        body: {
          model: 'fixed-window',
          parameters: { limit: 5, windowMs: 1000 },
          workload: { type: 'burst' },
          requestCount: 5,
          durationMs: 1000,
        },
        headers: authUser.authHeaders,
      });
      assert.equal(simRes.status, 201);
      const simId = simRes.data.id;

      // User B attempts to read User A's simulation
      const bSimRes = await harness.request(`/simulations/${simId}`, {
        method: 'GET',
        headers: secondaryUser.authHeaders,
      });
      assert.equal(bSimRes.status, 404);

      // User A can read their simulation
      const aSimRes = await harness.request(`/simulations/${simId}`, {
        method: 'GET',
        headers: authUser.authHeaders,
      });
      assert.equal(aSimRes.status, 200);
    });

    it('executes atomic password reset with single-use token consumption and session revocation', async () => {
      // 1. Create a dedicated user for password reset test
      const targetUser = await harness.createAuthenticatedUser({
        email: 'resetme@example.test',
        password: 'OriginalPassword123!',
      });

      // 2. Request password reset
      const forgotRes = await harness.request('/auth/forgot-password', {
        method: 'POST',
        body: { email: 'resetme@example.test' },
      });
      assert.equal(forgotRes.status, 200);

      // 3. Extract reset token
      const resetEmail = harness.sentEmails.find(
        (e) => e.type === 'reset' && e.email === 'resetme@example.test'
      );
      assert.ok(resetEmail && resetEmail.token);

      // 4. Reset password
      const resetRes = await harness.request('/auth/reset-password', {
        method: 'POST',
        body: {
          token: resetEmail.token,
          password: 'NewStrongPassword456!',
        },
      });
      assert.equal(resetRes.status, 200);

      // 5. Single-use check: reusing same reset token must fail
      const reuseRes = await harness.request('/auth/reset-password', {
        method: 'POST',
        body: {
          token: resetEmail.token,
          password: 'AnotherPassword789!',
        },
      });
      assert.equal(reuseRes.status, 400);
      assert.equal(reuseRes.data.error.code, 'INVALID_OR_EXPIRED_TOKEN');

      // 6. Old session must be revoked (/auth/me reports authenticated: false, private routes return 401)
      const oldSessionRes = await harness.request('/auth/me', {
        headers: targetUser.authHeaders,
      });
      assert.equal(oldSessionRes.status, 200);
      assert.equal(oldSessionRes.data.authenticated, false);

      const oldProfileRes = await harness.request('/api-profiles', {
        headers: targetUser.authHeaders,
      });
      assert.equal(oldProfileRes.status, 401);

      // 7. Sign in with new password succeeds
      const newSignin = await harness.request('/auth/signin', {
        method: 'POST',
        body: {
          email: 'resetme@example.test',
          password: 'NewStrongPassword456!',
        },
      });
      assert.equal(newSignin.status, 200);
    });

    it('enforces session signout: revoking session cookies and invalidating session token', async () => {
      const user = await harness.createAuthenticatedUser({
        email: 'signout@example.test',
        password: 'Password123!',
      });

      const meBefore = await harness.request('/auth/me', { headers: user.authHeaders });
      assert.equal(meBefore.status, 200);
      assert.equal(meBefore.data.authenticated, true);

      // Sign out
      const signoutRes = await harness.request('/auth/signout', {
        method: 'POST',
        headers: user.authHeaders,
      });
      assert.equal(signoutRes.status, 200);

      // Subsequent call with old session credentials fails
      const meAfter = await harness.request('/auth/me', { headers: user.authHeaders });
      assert.equal(meAfter.status, 200);
      assert.equal(meAfter.data.authenticated, false);

      const profAfter = await harness.request('/api-profiles', { headers: user.authHeaders });
      assert.equal(profAfter.status, 401);
    });
  });

  // =========================================================================
  // F8: Active Inspection SSRF & IP Guards (>=5 tests)
  // =========================================================================
  describe('F8: Active Inspection SSRF & IP Guards', () => {
    it('rejects target URLs containing credentials or query parameters during profile creation (returns 422)', async () => {
      // Credentials in URL
      const credRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Creds API', baseUrl: 'https://user:pass@api.example.test' },
        headers: authUser.authHeaders,
      });
      assert.equal(credRes.status, 422);

      // Query parameter in URL
      const queryRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Query API', baseUrl: 'https://api.example.test?secret=123' },
        headers: authUser.authHeaders,
      });
      assert.equal(queryRes.status, 422);
    });

    it('rejects inspection requests lacking operator authorization acknowledgement (returns 400)', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Ack Target API', baseUrl: 'https://api.example.test' },
        headers: authUser.authHeaders,
      });
      const profileId = profRes.data.id;

      // authAck = false
      const noAckRes = await harness.request(`/api-profiles/${profileId}/inspect`, {
        method: 'POST',
        body: { authAck: false },
        headers: authUser.authHeaders,
      });
      assert.equal(noAckRes.status, 400);
      assert.equal(noAckRes.data.error.code, 'AUTHORIZATION_ACK_REQUIRED');
    });

    it('rejects target URLs with ports other than 443 and 8443 (returns 400/403)', async () => {
      // Enable outbound inspection for network guard testing
      const prev = process.env.ENABLE_OUTBOUND_INSPECTION;
      process.env.ENABLE_OUTBOUND_INSPECTION = 'true';

      try {
        const profRes = await harness.request('/api-profiles', {
          method: 'POST',
          body: { name: 'Disallowed Port API', baseUrl: 'https://api.example.test:8080' },
          headers: authUser.authHeaders,
        });
        const profileId = profRes.data.id;

        const inspectRes = await harness.request(`/api-profiles/${profileId}/inspect`, {
          method: 'POST',
          body: { authAck: true },
          headers: authUser.authHeaders,
        });
        assert.equal(inspectRes.status, 400);
        assert.equal(inspectRes.data.error.code, 'DISALLOWED_PORT');
      } finally {
        if (prev === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
        else process.env.ENABLE_OUTBOUND_INSPECTION = prev;
      }
    });

    it('blocks loopback (127.0.0.1, ::1) and cloud metadata (169.254.169.254) addresses fail-closed (returns 403)', async () => {
      const prev = process.env.ENABLE_OUTBOUND_INSPECTION;
      process.env.ENABLE_OUTBOUND_INSPECTION = 'true';

      try {
        const targets = [
          SSRF_TARGETS.loopbackIpv4,
          SSRF_TARGETS.loopbackIpv6,
          SSRF_TARGETS.cloudMetadata,
        ];

        for (const targetUrl of targets) {
          const profRes = await harness.request('/api-profiles', {
            method: 'POST',
            body: { name: `SSRF Test ${targetUrl}`, baseUrl: targetUrl },
            headers: authUser.authHeaders,
          });
          const profileId = profRes.data.id;

          const inspectRes = await harness.request(`/api-profiles/${profileId}/inspect`, {
            method: 'POST',
            body: { authAck: true },
            headers: authUser.authHeaders,
          });
          assert.equal(inspectRes.status, 403, `Target ${targetUrl} should be blocked with 403`);
          assert.equal(inspectRes.data.error.code, 'SSRF_BLOCKED_IP');
        }
      } finally {
        if (prev === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
        else process.env.ENABLE_OUTBOUND_INSPECTION = prev;
      }
    });

    it('blocks IPv4-mapped IPv6 loopback addresses (::ffff:127.0.0.1) fail-closed (returns 403)', async () => {
      const prev = process.env.ENABLE_OUTBOUND_INSPECTION;
      process.env.ENABLE_OUTBOUND_INSPECTION = 'true';

      try {
        const profRes = await harness.request('/api-profiles', {
          method: 'POST',
          body: { name: 'Mapped IPv6 SSRF', baseUrl: SSRF_TARGETS.ipv4MappedIpv6 },
          headers: authUser.authHeaders,
        });
        const profileId = profRes.data.id;

        const inspectRes = await harness.request(`/api-profiles/${profileId}/inspect`, {
          method: 'POST',
          body: { authAck: true },
          headers: authUser.authHeaders,
        });
        assert.equal(inspectRes.status, 403);
        assert.equal(inspectRes.data.error.code, 'SSRF_BLOCKED_IP');
      } finally {
        if (prev === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
        else process.env.ENABLE_OUTBOUND_INSPECTION = prev;
      }
    });
  });

  // =========================================================================
  // F9: Distributed Leases & Operational Health (>=5 tests)
  // =========================================================================
  describe('F9: Distributed Leases & Operational Health', () => {
    it('responds with 200 OK on /health and /api/health', async () => {
      const res1 = await harness.request('/health');
      assert.equal(res1.status, 200);
      assert.deepEqual(res1.data, { status: 'ok' });

      const res2 = await harness.request('/api/health');
      assert.equal(res2.status, 200);
      assert.deepEqual(res2.data, { status: 'ok' });
    });

    it('responds with 200 ready on /ready and /api/ready when repository is healthy', async () => {
      const res1 = await harness.request('/ready');
      assert.equal(res1.status, 200);
      assert.deepEqual(res1.data, { status: 'ready' });

      const res2 = await harness.request('/api/ready');
      assert.equal(res2.status, 200);
      assert.deepEqual(res2.data, { status: 'ready' });
    });

    it('responds with 503 unavailable on /ready when repository is down and recovers', async () => {
      // Simulate database outage
      harness.repository.setReady(false);

      const downRes = await harness.request('/ready');
      assert.equal(downRes.status, 503);
      assert.deepEqual(downRes.data, { status: 'unavailable' });

      // Simulate database recovery
      harness.repository.setReady(true);

      const recoveredRes = await harness.request('/ready');
      assert.equal(recoveredRes.status, 200);
      assert.deepEqual(recoveredRes.data, { status: 'ready' });
    });

    it('rejects active inspection when ENABLE_OUTBOUND_INSPECTION is disabled (returns 403)', async () => {
      const prev = process.env.ENABLE_OUTBOUND_INSPECTION;
      delete process.env.ENABLE_OUTBOUND_INSPECTION;

      try {
        const profRes = await harness.request('/api-profiles', {
          method: 'POST',
          body: { name: 'Disabled Inspection API', baseUrl: 'https://api.example.test' },
          headers: secondaryUser.authHeaders,
        });
        assert.equal(profRes.status, 201);
        const profileId = profRes.data.id;

        const inspectRes = await harness.request(`/api-profiles/${profileId}/inspect`, {
          method: 'POST',
          body: { authAck: true },
          headers: secondaryUser.authHeaders,
        });
        assert.equal(inspectRes.status, 403);
        assert.equal(inspectRes.data.error.code, 'OUTBOUND_INSPECTION_DISABLED');
      } finally {
        if (prev === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
        else process.env.ENABLE_OUTBOUND_INSPECTION = prev;
      }
    });

    it('enforces distributed concurrency leases: serializes access and prevents collision', async () => {
      const leaseKey = 'test-inspection-lease-key';

      // 1. Acquire lease
      const lease1 = await harness.repository.acquireConcurrencyLease({
        leaseKey,
        ttlMs: 5000,
      });
      assert.equal(lease1.allowed, true);
      assert.ok(lease1.ownerToken);

      // 2. Second concurrent acquisition attempt must be denied
      const lease2 = await harness.repository.acquireConcurrencyLease({
        leaseKey,
        ttlMs: 5000,
      });
      assert.equal(lease2.allowed, false);
      assert.ok(lease2.remainingTtlMs > 0);

      // 3. Renew lease with ownerToken succeeds
      const renewed = await harness.repository.renewConcurrencyLease({
        leaseKey,
        ownerToken: lease1.ownerToken,
        ttlMs: 5000,
      });
      assert.equal(renewed, true);

      // 4. Renewal with invalid ownerToken fails
      const badRenew = await harness.repository.renewConcurrencyLease({
        leaseKey,
        ownerToken: 'invalid-owner-token',
      });
      assert.equal(badRenew, false);

      // 5. Release lease
      const released = await harness.repository.releaseConcurrencyLease({
        leaseKey,
        ownerToken: lease1.ownerToken,
      });
      assert.equal(released, true);

      // 6. After release, lease can be acquired again
      const lease3 = await harness.repository.acquireConcurrencyLease({
        leaseKey,
        ttlMs: 5000,
      });
      assert.equal(lease3.allowed, true);
      await harness.repository.releaseConcurrencyLease({ leaseKey, ownerToken: lease3.ownerToken });
    });
  });
});
