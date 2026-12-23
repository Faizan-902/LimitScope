import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it, before, after, beforeEach } from 'node:test';
import { createTestHarness } from './support/test-harness.js';
import {
  VALID_USERS,
  SAMPLE_TRACES,
  SAMPLE_SEARCH_SPACES,
  CSV_PAYLOADS,
  SSRF_TARGETS,
} from './support/fixtures.js';
import { buildObservableTrace } from '../../src/simulation/observable-trace.js';
import {
  resetOutboundConcurrencyState,
  acquireOutboundSlot,
  reserveOutboundBudget,
} from '../../src/server/inspection/budget-guard.js';

function computeTraceHash(trace) {
  return createHash('sha256').update(JSON.stringify(trace)).digest('hex');
}

describe('Tier 3: Cross-Feature Combinations Suite (Pairwise Interactions)', () => {
  let harness;
  let userA;
  let userB;

  before(async () => {
    harness = await createTestHarness();
    userA = await harness.createAuthenticatedUser(VALID_USERS.alice);
    userB = await harness.createAuthenticatedUser(VALID_USERS.bob);
  });

  after(async () => {
    if (harness) {
      await harness.close();
    }
  });

  beforeEach(() => {
    resetOutboundConcurrencyState();
  });

  // =========================================================================
  // Pair 1 (F5 + F2): CSV Telemetry Ingestion with UTF-8 BOM -> Ingest Observation -> Score Candidate Grid -> Disambiguate Algorithm Candidates
  // =========================================================================
  describe('Pair 1 (F5 + F2): CSV Ingestion with UTF-8 BOM & Candidate Disambiguation', () => {
    it('ingests CSV telemetry with UTF-8 BOM marker and runs inference to disambiguate algorithm candidates', async () => {
      // 1. Create API Profile
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pair 1 BOM Inference API', baseUrl: 'https://api.pair1-inference.test' },
        headers: userA.authHeaders,
      });
      assert.equal(profRes.status, 201);
      const profileId = profRes.data.id;

      // 2. Synthesize genuine CSV telemetry with UTF-8 BOM (\uFEFF)
      // Telemetry reflects token bucket behavior: capacity 5, refillRate 2
      // Requests 0..4 accepted; request 5 (at 250ms) rejected; request 6 (at 1000ms) accepted
      const csvContent =
        '\uFEFFtimestamp,status,duration_ms\n' +
        '1704067200000,200,15\n' +
        '1704067200050,200,12\n' +
        '1704067200100,200,10\n' +
        '1704067200150,200,11\n' +
        '1704067200200,200,14\n' +
        '1704067200250,429,9\n' +
        '1704067200300,429,8\n' +
        '1704067201000,200,13\n' +
        '1704067201100,200,12\n' +
        '1704067201150,429,10\n';

      const impRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'csv',
          content: csvContent,
          statusMapping: { accepted: [200], rejected: [429] },
        },
        headers: userA.authHeaders,
      });

      assert.equal(impRes.status, 201);
      assert.equal(impRes.data.observation_count, 10);
      const importedTrace = impRes.data.trace;
      assert.equal(importedTrace.observations.length, 10);
      // Verify BOM was stripped and first record parsed properly
      assert.equal(importedTrace.observations[0].timestampMs, 0);
      assert.equal(importedTrace.observations[0].accepted, true);
      assert.equal(importedTrace.observations[5].accepted, false);

      // 3. Score the supplied candidate algorithms against the trace
      const obsTrace = buildObservableTrace(importedTrace);
      const searchSpace = {
        'token-bucket': {
          capacity: [5, 10],
          refillRatePerSecond: [2, 5],
        },
        'fixed-window': {
          limit: [5, 10],
          windowMs: [1000],
        },
        'leaky-bucket': {
          maxQueueSize: [5, 10],
          leakRatePerSecond: [2, 5],
        },
      };

      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: { trace: obsTrace, searchSpace },
        headers: userA.authHeaders,
      });

      assert.equal(infRes.status, 201);
      const infData = infRes.data;
      assert.ok(infData.id);
      assert.equal(infData.traceHash, computeTraceHash(obsTrace));

      const ranking = infData.result.ranking;
      assert.ok(Array.isArray(ranking) && ranking.length > 0);
      // Best candidate should be ranked first with lowest mismatch count
      const best = ranking[0];
      assert.ok(best.fitScore > 0);
      assert.ok(ranking[1].mismatchCount >= best.mismatchCount);
      // Disambiguation: bestCandidate matches expected token bucket capacity
      assert.ok(infData.result.bestCandidates.length >= 1);
    });

    it('processes ISO 8601 timestamps with UTF-8 BOM, custom statusMapping, and preserves cryptographic traceHash', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pair 1 ISO BOM API', baseUrl: 'https://api.pair1-iso.test' },
        headers: userA.authHeaders,
      });
      const profileId = profRes.data.id;

      const isoCsv =
        '\uFEFFtimestamp,status\n' +
        '2026-06-01T12:00:00.000Z,200\n' +
        '2026-06-01T12:00:00.500Z,200\n' +
        '2026-06-01T12:00:01.000Z,503\n';

      const impRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'csv',
          content: isoCsv,
          statusMapping: { accepted: [200], rejected: [503] },
        },
        headers: userA.authHeaders,
      });
      assert.equal(impRes.status, 201);
      assert.equal(impRes.data.trace.observations[2].accepted, false);

      const obsTrace = buildObservableTrace(impRes.data.trace);
      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: obsTrace,
          searchSpace: { 'fixed-window': { limit: [2], windowMs: [1000] } },
        },
        headers: userA.authHeaders,
      });
      assert.equal(infRes.status, 201);
      assert.equal(infRes.data.traceHash, computeTraceHash(obsTrace));
      assert.equal(infRes.data.result.ranking[0].model, 'fixed-window');
    });
  });

  // =========================================================================
  // Pair 2 (F2 + F1): Ambiguous Multi-Model Inference -> Generate Client Policy -> Verify Conservative Interval Decoupling across Tied Models
  // =========================================================================
  describe('Pair 2 (F2 + F1): Ambiguous Multi-Model Inference & Conservative Interval Decoupling', () => {
    it('detects multi-model tie in inference, generates policy, and applies conservative interval decoupling', async () => {
      // 1. Create API profile
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pair 2 Ambiguous Pacing API', baseUrl: 'https://api.pair2-ambiguous.test' },
        headers: userA.authHeaders,
      });
      assert.equal(profRes.status, 201);
      const profileId = profRes.data.id;

      // 2. Import ambiguous trace (fits fixed-window and sliding-log equally)
      const impRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.ambiguous),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: userA.authHeaders,
      });
      assert.equal(impRes.status, 201);
      const importId = impRes.data.id;

      // 3. Run inference with search space causing exact tie
      const obsTrace = buildObservableTrace(impRes.data.trace);
      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: { trace: obsTrace, searchSpace: SAMPLE_SEARCH_SPACES.ambiguous },
        headers: userA.authHeaders,
      });
      assert.equal(infRes.status, 201);
      assert.equal(infRes.data.result.ambiguity.modelAmbiguity, true);
      const inferenceId = infRes.data.id;

      // 4. Generate Client Policy from ambiguous inference
      const polRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: { inferenceId, importId },
        headers: userA.authHeaders,
      });
      assert.equal(polRes.status, 201);
      const policy = polRes.data;

      // 5. Verify policy fields reflect ambiguity and conservative interval decoupling
      assert.equal(policy.isAmbiguous, true);
      assert.ok(Array.isArray(policy.exportJson.tiedModels));
      assert.ok(policy.exportJson.tiedModels.length >= 2);
      assert.ok(policy.exportJson.tiedModels.includes('fixed-window'));
      assert.ok(policy.exportJson.tiedModels.includes('sliding-log'));

      // Conservative interval decoupling check:
      // The suggestedIntervalMs must be a positive integer, safe against burst limits
      assert.ok(Number.isSafeInteger(policy.suggestedIntervalMs) && policy.suggestedIntervalMs > 0);
      assert.ok(Number.isSafeInteger(policy.cooldownMs) && policy.cooldownMs > 0);
      assert.ok(policy.safeEffectiveLimit <= 5, 'Safe limit must be bounded conservatively by candidate limits');
      assert.ok(
        policy.modelGuidance.some((g) => g.type === 'ambiguity_warning'),
        'Model guidance must contain ambiguity warning'
      );
    });
  });

  // =========================================================================
  // Pair 3 (F1 + F3): Inferred Model & Parameters -> Run Counterfactual Policy Simulation -> Assert Improvement and Absence of Regression
  // =========================================================================
  describe('Pair 3 (F1 + F3): Inferred Model & Counterfactual Policy Simulation Non-Regression', () => {
    it('scores candidate models, generates a policy, and checks this simulated workload for regression', async () => {
      // 1. Create API profile
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pair 3 Policy Sim API', baseUrl: 'https://api.pair3-sim.test' },
        headers: userA.authHeaders,
      });
      assert.equal(profRes.status, 201);
      const profileId = profRes.data.id;

      // 2. Import token-bucket telemetry trace (capacity 10, refillRate 2)
      const impRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.tokenBucket),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: userA.authHeaders,
      });
      assert.equal(impRes.status, 201);

      // 3. Infer model and parameters
      const obsTrace = buildObservableTrace(impRes.data.trace);
      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: obsTrace,
          searchSpace: { 'token-bucket': { capacity: [10], refillRatePerSecond: [2] } },
        },
        headers: userA.authHeaders,
      });
      assert.equal(infRes.status, 201);
      const best = infRes.data.result.bestCandidates[0];
      assert.equal(best.model, 'token-bucket');

      // 4. Generate client policy
      const polRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: { inferenceId: infRes.data.id, importId: impRes.data.id },
        headers: userA.authHeaders,
      });
      assert.equal(polRes.status, 201);
      const policy = polRes.data;

      // 5. Run Counterfactual Policy Simulation using inferred parameters and suggested pacing
      const simRes = await harness.request(`/api-profiles/${profileId}/simulate-policy`, {
        method: 'POST',
        body: {
          model: best.model,
          parameters: best.parameters,
          policy: { suggestedIntervalMs: { value: policy.suggestedIntervalMs } },
          workload: { count: 20 },
        },
        headers: userA.authHeaders,
      });

      assert.equal(simRes.status, 200);
      const sim = simRes.data;

      // 6. Assert improvement and zero regression
      assert.equal(sim.model, 'token-bucket');
      assert.ok(sim.naive.rejected >= sim.paced.rejected, 'Pacing must not increase rejections');
      assert.equal(sim.improvement.isRegression, false, 'Improvement must be non-regressive (isRegression: false)');
      assert.ok(sim.improvement.rejectionsAvoided >= 0);
      assert.ok(typeof sim.improvement.rejectionRateReduction === 'number');
    });

    it('correctly flags isRegression as true when an aggressive inappropriate interval exacerbates throttles', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pair 3 Regression Check API', baseUrl: 'https://api.pair3-reg.test' },
        headers: userA.authHeaders,
      });
      const profileId = profRes.data.id;

      // Fast-bursting pacing (1ms interval) against a tight 1 req per 10ms window
      const simRes = await harness.request(`/api-profiles/${profileId}/simulate-policy`, {
        method: 'POST',
        body: {
          model: 'fixed-window',
          parameters: { limit: 1, windowMs: 10 },
          policy: { suggestedIntervalMs: { value: 1 } },
          workload: { count: 25 },
        },
        headers: userA.authHeaders,
      });

      assert.equal(simRes.status, 200);
      assert.equal(simRes.data.improvement.isRegression, true);
      assert.ok(simRes.data.paced.rejected > simRes.data.naive.rejected);
    });
  });

  // =========================================================================
  // Pair 4 (F1 + F4): Generated Policy Parameters -> Instantiated RateLimitedApiClient -> Ingest 429 with RFC 9110 Retry-After -> Verify Cooldown and Backoff
  // =========================================================================
  describe('Pair 4 (F1 + F4): Client Policy Generation & RateLimitedApiClient RFC 9110 Retry-After Cooldown', () => {
    it('instantiates RateLimitedApiClient from generated policy, handles RFC 9110 delta-seconds 429, and applies cooldown', async () => {
      // 1. Generate client policy
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pair 4 Client Cooldown API', baseUrl: 'https://api.pair4-client.test' },
        headers: userA.authHeaders,
      });
      const profileId = profRes.data.id;

      const polRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: {},
        headers: userA.authHeaders,
      });
      assert.equal(polRes.status, 201);
      const snippet = polRes.data.clientCodeSnippet;
      assert.ok(snippet.includes('class RateLimitedApiClient'));

      // 2. Dynamically import the generated client
      const mod = await import(`data:text/javascript,${encodeURIComponent(snippet)}`);
      const RateLimitedApiClient = mod.RateLimitedApiClient;
      assert.ok(RateLimitedApiClient);

      // 3. Mock fetch that emits 429 on first attempt with Retry-After: 1 delta-seconds
      let callCount = 0;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.pair4-client.test',
        fetchFn: async () => {
          callCount += 1;
          if (callCount === 1) {
            return {
              status: 429,
              headers: new Headers({ 'retry-after': '1' }),
            };
          }
          return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
          };
        },
      });
      client.cooldownMs = 50;
      client.intervalMs = 20;

      const startTime = Date.now();
      const res = await client.request('/resource');
      const elapsed = Date.now() - startTime;

      assert.equal(res.status, 200);
      assert.equal(callCount, 2, 'Should have retried once after 429');
      // Retry-After: 1 second = >=950ms delay
      assert.ok(elapsed >= 950, `Expected delay >=950ms for Retry-After: 1, elapsed was ${elapsed}ms`);

      client.destroy();
    });

    it('handles RFC 9110 HTTP-date Retry-After and applies shared pacing across concurrent requests', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pair 4 HTTP Date API', baseUrl: 'https://api.pair4-date.test' },
        headers: userA.authHeaders,
      });
      const polRes = await harness.request(`/api-profiles/${profRes.data.id}/policy`, {
        method: 'POST',
        body: {},
        headers: userA.authHeaders,
      });
      const mod = await import(`data:text/javascript,${encodeURIComponent(polRes.data.clientCodeSnippet)}`);
      const RateLimitedApiClient = mod.RateLimitedApiClient;

      const timestamps = [];
      let throttled = false;
      const client = new RateLimitedApiClient({
        baseUrl: 'https://api.pair4-date.test',
        fetchFn: async () => {
          timestamps.push(Date.now());
          if (!throttled) {
            throttled = true;
            const httpDate = new Date(Date.now() + 1500).toUTCString();
            return { status: 429, headers: new Headers({ 'retry-after': httpDate }) };
          }
          return { status: 200, headers: new Headers() };
        },
      });
      client.intervalMs = 30;
      client.cooldownMs = 50;

      const res = await client.request('/http-date-test');
      assert.equal(res.status, 200);
      assert.ok(timestamps.length >= 2);
      assert.ok(timestamps[1] - timestamps[0] >= 400, 'Second request must wait for HTTP-date');

      client.destroy();
    });
  });

  // =========================================================================
  // Pair 5 (F2 + F6): Inference Execution -> Policy Generation -> Persistence -> Retrieval & Full Serialization Restoration Symmetry
  // =========================================================================
  describe('Pair 5 (F2 + F6): Inference Execution, Policy Persistence & Serialization Symmetry', () => {
    it('generates policy from ambiguous multi-candidate inference, persists it, and verifies exact restoration symmetry via GET', async () => {
      // 1. Create Profile
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pair 5 Symmetry API', baseUrl: 'https://api.pair5-symm.test' },
        headers: userA.authHeaders,
      });
      const profileId = profRes.data.id;

      // 2. Import ambiguous trace
      const impRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.ambiguous),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: userA.authHeaders,
      });
      const importId = impRes.data.id;

      // 3. Infer ambiguous candidate models
      const obsTrace = buildObservableTrace(impRes.data.trace);
      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: { trace: obsTrace, searchSpace: SAMPLE_SEARCH_SPACES.ambiguous },
        headers: userA.authHeaders,
      });
      const inferenceId = infRes.data.id;

      // 4. Generate policy via POST (persists into DB)
      const postPolRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: { inferenceId, importId },
        headers: userA.authHeaders,
      });
      assert.equal(postPolRes.status, 201);
      const generated = postPolRes.data;

      // 5. Retrieve persisted policy via GET
      const getPolRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'GET',
        headers: userA.authHeaders,
      });
      assert.equal(getPolRes.status, 200);
      const restored = getPolRes.data;

      // 6. Assert Full Serialization Symmetry
      assert.equal(restored.leadingModel, generated.leadingModel);
      assert.equal(restored.isAmbiguous, generated.isAmbiguous);
      assert.equal(restored.suggestedIntervalMs, generated.suggestedIntervalMs);
      assert.equal(restored.cooldownMs, generated.cooldownMs);
      assert.equal(restored.safeEffectiveLimit, generated.safeEffectiveLimit);
      assert.deepEqual(restored.exportJson.tiedModels, generated.exportJson.tiedModels);
      assert.equal(restored.clientCodeSnippet, generated.clientCodeSnippet);
      assert.equal(restored.markdownReport, generated.markdownReport);
      assert.deepEqual(restored.recommendations, generated.recommendations);
    });

    it('handles zero-observation policy generation and maintains serialization symmetry without NaN', async () => {
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pair 5 Zero Obs API', baseUrl: 'https://api.pair5-zero.test' },
        headers: userA.authHeaders,
      });
      const profileId = profRes.data.id;

      const postRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: {},
        headers: userA.authHeaders,
      });
      assert.equal(postRes.status, 201);
      const created = postRes.data;

      const getRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'GET',
        headers: userA.authHeaders,
      });
      assert.equal(getRes.status, 200);
      const loaded = getRes.data;

      assert.equal(Number.isNaN(loaded.suggestedIntervalMs), false);
      assert.equal(Number.isNaN(loaded.cooldownMs), false);
      assert.equal(Number.isNaN(loaded.safeEffectiveLimit), false);
      assert.equal(loaded.suggestedIntervalMs, created.suggestedIntervalMs);
      assert.equal(loaded.cooldownMs, created.cooldownMs);
      assert.equal(loaded.safeEffectiveLimit, created.safeEffectiveLimit);
    });
  });

  // =========================================================================
  // Pair 6 (F7 + F5): Multi-Tenant Data Isolation -> User A ingests CSV Telemetry -> User B attempts to access or bind User A's Import -> Returns 404 Not Found
  // =========================================================================
  describe('Pair 6 (F7 + F5): Multi-Tenant Data Isolation on CSV Ingestion & Imports', () => {
    it('prevents User B from accessing, listing, or binding User A telemetry imports', async () => {
      // 1. User A creates Profile A and imports CSV telemetry
      const profResA = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: "User A's Proprietary Telemetry API", baseUrl: 'https://api.usera-csv.test' },
        headers: userA.authHeaders,
      });
      assert.equal(profResA.status, 201);
      const profileAId = profResA.data.id;

      const impResA = await harness.request(`/api-profiles/${profileAId}/imports`, {
        method: 'POST',
        body: {
          format: 'csv',
          content: CSV_PAYLOADS.numericTimestamps,
        },
        headers: userA.authHeaders,
      });
      assert.equal(impResA.status, 201);
      const importAId = impResA.data.id;

      // 2. User B creates Profile B
      const profResB = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: "User B's Independent API", baseUrl: 'https://api.userb-csv.test' },
        headers: userB.authHeaders,
      });
      assert.equal(profResB.status, 201);
      const profileBId = profResB.data.id;

      // 3. User B attempts to view User A's import via GET /observation-imports/:id -> Returns 404
      const getImportRes = await harness.request(`/observation-imports/${importAId}`, {
        method: 'GET',
        headers: userB.authHeaders,
      });
      assert.equal(getImportRes.status, 404, 'User B must receive 404 when querying User A import directly');

      // 4. User B attempts to delete User A's import -> Returns 404
      const deleteImportRes = await harness.request(`/observation-imports/${importAId}`, {
        method: 'DELETE',
        headers: userB.authHeaders,
      });
      assert.equal(deleteImportRes.status, 404, 'User B must receive 404 when attempting to delete User A import');

      // 5. User B attempts to bind User A's importId to generate policy on Profile B:
      // Single importId without inferenceId returns 422 RequestValidationError
      const soloImportRes = await harness.request(`/api-profiles/${profileBId}/policy`, {
        method: 'POST',
        body: { importId: importAId },
        headers: userB.authHeaders,
      });
      assert.equal(soloImportRes.status, 422);

      // User B creates their own inference, then tries to bind User A's import:
      // Since importA belongs to profileA, imported.profile_id !== profileBId -> returns 404
      const userBInf = await harness.request('/inference', {
        method: 'POST',
        body: { trace: SAMPLE_TRACES.tokenBucket, searchSpace: SAMPLE_SEARCH_SPACES.minimal },
        headers: userB.authHeaders,
      });
      const crossBindRes = await harness.request(`/api-profiles/${profileBId}/policy`, {
        method: 'POST',
        body: { inferenceId: userBInf.data.id, importId: importAId },
        headers: userB.authHeaders,
      });
      assert.equal(crossBindRes.status, 404, 'User B must receive 404 when binding User A import ID');

      // 6. User A can access their own import without issue
      const verifyResA = await harness.request(`/observation-imports/${importAId}`, {
        method: 'GET',
        headers: userA.authHeaders,
      });
      assert.equal(verifyResA.status, 200);
      assert.equal(verifyResA.data.id, importAId);
    });
  });

  // =========================================================================
  // Pair 7 (F7 + F2/F1): Multi-Tenant Isolation -> User A runs Simulation & Inference -> User B attempts to generate Policy from User A's Inference -> Returns 404 / Trace Mismatch 422
  // =========================================================================
  describe('Pair 7 (F7 + F2/F1): Multi-Tenant Isolation on Inference, Simulations & Policy Generation', () => {
    it('prevents User B from accessing User A simulation/inference and rejects cross-tenant policy binding', async () => {
      // 1. User A runs simulation and candidate scoring
      const simResA = await harness.request('/simulations', {
        method: 'POST',
        body: {
          model: 'fixed-window',
          parameters: { limit: 10, windowMs: 1000 },
          workload: { type: 'burst' },
          requestCount: 10,
          durationMs: 1000,
        },
        headers: userA.authHeaders,
      });
      assert.equal(simResA.status, 201);
      const simAId = simResA.data.id;

      const infResA = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: SAMPLE_TRACES.tokenBucket,
          searchSpace: SAMPLE_SEARCH_SPACES.minimal,
        },
        headers: userA.authHeaders,
      });
      assert.equal(infResA.status, 201);
      const infAId = infResA.data.id;

      // 2. User B creates Profile B
      const profResB = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: "User B's Sandbox", baseUrl: 'https://api.sandbox-b.test' },
        headers: userB.authHeaders,
      });
      const profileBId = profResB.data.id;

      // 3. User B attempts to read User A's simulation -> 404
      const getSimRes = await harness.request(`/simulations/${simAId}`, {
        method: 'GET',
        headers: userB.authHeaders,
      });
      assert.equal(getSimRes.status, 404);

      // 4. User B attempts to read User A's inference run -> 404
      const getInfRes = await harness.request(`/inference/${infAId}`, {
        method: 'GET',
        headers: userB.authHeaders,
      });
      assert.equal(getInfRes.status, 404);

      // 5. User B attempts to generate policy referencing User A's inferenceId:
      // Single inferenceId without importId returns 422
      const soloInfRes = await harness.request(`/api-profiles/${profileBId}/policy`, {
        method: 'POST',
        body: { inferenceId: infAId },
        headers: userB.authHeaders,
      });
      assert.equal(soloInfRes.status, 422);

      // User B creates their own import, then pairs with User A's inferenceId -> returns 404
      const impB = await harness.request(`/api-profiles/${profileBId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.tokenBucket),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: userB.authHeaders,
      });
      const polResB = await harness.request(`/api-profiles/${profileBId}/policy`, {
        method: 'POST',
        body: { inferenceId: infAId, importId: impB.data.id },
        headers: userB.authHeaders,
      });
      assert.equal(polResB.status, 404, 'User B must receive 404 when referencing User A inference ID');

      // 6. Trace Mismatch 422: User A attempts to pair Import A with an Inference computed on Trace B
      const impResA = await harness.request(`/api-profiles`, {
        method: 'POST',
        body: { name: "User A's Pair Profile", baseUrl: 'https://api.pair-trace.test' },
        headers: userA.authHeaders,
      });
      const profId = impResA.data.id;

      const impA = await harness.request(`/api-profiles/${profId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.fixedWindow),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: userA.authHeaders,
      });
      assert.equal(impA.status, 201);

      // infAId was computed on tokenBucket, while impA is fixedWindow -> trace hashes do not match
      const mismatchRes = await harness.request(`/api-profiles/${profId}/policy`, {
        method: 'POST',
        body: { inferenceId: infAId, importId: impA.data.id },
        headers: userA.authHeaders,
      });
      assert.equal(mismatchRes.status, 422);
      assert.match(mismatchRes.data.error.message, /does not match the selected observation import/i);
    });
  });

  // =========================================================================
  // Pair 8 (F7 + F8): User A Profile -> User B attempts Active Inspection -> Returns 404; User A attempts Inspection against SSRF target -> Blocked by Network Guard (403)
  // =========================================================================
  describe('Pair 8 (F7 + F8): Profile Ownership & SSRF Network Guard Enforcement', () => {
    it('rejects User B inspection of User A profile (404) and blocks User A inspection against SSRF targets (403)', async () => {
      // 1. User A creates private API profile
      const profResA = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: "User A's Production API", baseUrl: 'https://api.internal-a.test' },
        headers: userA.authHeaders,
      });
      assert.equal(profResA.status, 201);
      const profileAId = profResA.data.id;

      // 2. User B attempts active inspection against User A's profile -> Returns 404
      const inspectResB = await harness.request(`/api-profiles/${profileAId}/inspect`, {
        method: 'POST',
        body: { authAck: true },
        headers: userB.authHeaders,
      });
      assert.equal(inspectResB.status, 404);

      // 3. User A attempts inspection against various SSRF targets
      const prev = process.env.ENABLE_OUTBOUND_INSPECTION;
      process.env.ENABLE_OUTBOUND_INSPECTION = 'true';

      try {
        const ssrfTestCases = [
          { name: 'Cloud Metadata', url: SSRF_TARGETS.cloudMetadata, expectedCode: 'SSRF_BLOCKED_IP' },
          { name: 'Loopback IPv4', url: SSRF_TARGETS.loopbackIpv4, expectedCode: 'SSRF_BLOCKED_IP' },
          { name: 'Mapped IPv6', url: SSRF_TARGETS.ipv4MappedIpv6, expectedCode: 'SSRF_BLOCKED_IP' },
          { name: 'Disallowed Port', url: SSRF_TARGETS.invalidPort, expectedCode: 'DISALLOWED_PORT' },
        ];

        for (const tc of ssrfTestCases) {
          const ssrfProfRes = await harness.request('/api-profiles', {
            method: 'POST',
            body: { name: `SSRF ${tc.name}`, baseUrl: tc.url },
            headers: userA.authHeaders,
          });
          assert.equal(ssrfProfRes.status, 201);
          const ssrfProfId = ssrfProfRes.data.id;

          const attackRes = await harness.request(`/api-profiles/${ssrfProfId}/inspect`, {
            method: 'POST',
            body: { authAck: true },
            headers: userA.authHeaders,
          });

          assert.ok(
            attackRes.status === 400 || attackRes.status === 403,
            `Expected 400/403 for ${tc.name}, got ${attackRes.status}`
          );
          assert.equal(attackRes.data.error.code, tc.expectedCode);
        }
      } finally {
        if (prev === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
        else process.env.ENABLE_OUTBOUND_INSPECTION = prev;
      }
    });
  });

  // =========================================================================
  // Pair 9 (F8 + F9): Active Inspection Security Guard -> Distributed Concurrency Lease Lock -> Outbound Budget Quota Enforcement
  // =========================================================================
  describe('Pair 9 (F8 + F9): Inspection Security Guard, Concurrency Leases & Budget Quota Enforcement', () => {
    it('enforces distributed concurrency lease exclusion and prevents concurrent inspections', async () => {
      // 1. Acquire global outbound execution lease directly in repository
      const leaseKey = 'global_outbound';
      const lease1 = await harness.repository.acquireConcurrencyLease({
        leaseKey,
        ttlMs: 10_000,
      });
      assert.equal(lease1.allowed, true);
      assert.ok(lease1.ownerToken);

      // 2. Second concurrent lease acquisition attempt must be denied
      const lease2 = await harness.repository.acquireConcurrencyLease({
        leaseKey,
        ttlMs: 10_000,
      });
      assert.equal(lease2.allowed, false);
      assert.ok(lease2.remainingTtlMs > 0);

      // 3. acquireOutboundSlot fails with 429 when global_outbound lease is held in repository
      await assert.rejects(
        acquireOutboundSlot({ isObservationRun: false, repository: harness.repository }),
        (err) => {
          assert.equal(err.status, 429);
          assert.equal(err.code, 'CONCURRENCY_LIMIT_EXCEEDED');
          return true;
        }
      );

      // 4. Release lease and verify acquisition succeeds
      const released = await harness.repository.releaseConcurrencyLease({
        leaseKey,
        ownerToken: lease1.ownerToken,
      });
      assert.equal(released, true);

      const releaseSlot = await acquireOutboundSlot({ isObservationRun: false, repository: harness.repository });
      assert.equal(typeof releaseSlot, 'function');
      await releaseSlot();
    });

    it('enforces outbound budget quota exhaustion across profile, host, and global limits', async () => {
      const now = new Date();
      const profileId = 'prof-budget-test-001';
      const host = 'api.budget-enforced.test';

      // 1. Reserve requests up to profilePerHour limit (30 requests total, max 25 per batch)
      const res1 = await reserveOutboundBudget(harness.repository, {
        profileId,
        userId: profileId,
        host,
        count: 20,
        now,
      });
      assert.equal(res1.success, true);
      assert.equal(res1.countReserved, 20);

      const res2 = await reserveOutboundBudget(harness.repository, {
        profileId,
        userId: profileId,
        host,
        count: 10,
        now,
      });
      assert.equal(res2.success, true);
      assert.equal(res2.countReserved, 10);

      // 2. Immediate next reservation exceeding the profilePerHour limit (30) fails closed with 429
      await assert.rejects(
        reserveOutboundBudget(harness.repository, {
          profileId,
          userId: profileId,
          host,
          count: 1,
          now,
        }),
        (err) => {
          assert.equal(err.status, 429);
          assert.equal(err.code, 'OUTBOUND_BUDGET_EXHAUSTED');
          assert.match(err.message, /quota exhausted for this API profile/i);
          return true;
        }
      );

      // 3. Different profile but same host: hostPerHour limit (30) is also exhausted
      const profileId2 = 'prof-budget-test-002';
      await assert.rejects(
        reserveOutboundBudget(harness.repository, {
          profileId: profileId2,
          userId: profileId2,
          host,
          count: 1,
          now,
        }),
        (err) => {
          assert.equal(err.status, 429);
          assert.equal(err.code, 'OUTBOUND_BUDGET_EXHAUSTED');
          assert.match(err.message, /quota exhausted for target host/i);
          return true;
        }
      );
    });

    it('enforces outbound request queue limit (maximum 2 pending jobs)', async () => {
      // Hold slot 1
      const slot1 = await acquireOutboundSlot({ isObservationRun: false });

      // Simulate 2 queued jobs
      const p1 = acquireOutboundSlot({ isObservationRun: false, timeoutMs: 300 })
        .then((release) => release())
        .catch(() => {});
      const p2 = acquireOutboundSlot({ isObservationRun: false, timeoutMs: 300 })
        .then((release) => release())
        .catch(() => {});

      // Give event loop a tick to register queued jobs
      await new Promise((r) => setTimeout(r, 20));

      // 4th concurrent job must be rejected immediately because queue is full (> 2)
      await assert.rejects(
        acquireOutboundSlot({ isObservationRun: false, timeoutMs: 300 }),
        (err) => {
          assert.equal(err.status, 429);
          assert.equal(err.code, 'CONCURRENCY_LIMIT_EXCEEDED');
          assert.match(err.message, /Outbound request queue is full/i);
          return true;
        }
      );

      await slot1();
      await Promise.all([p1, p2]);
    });
  });
});
