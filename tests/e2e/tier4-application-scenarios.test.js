import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { describe, it, before, after, beforeEach } from 'node:test';
import { createTestHarness } from './support/test-harness.js';
import { createMockRepository } from './support/mock-repository.js';
import {
  VALID_USERS,
  SAMPLE_TRACES,
  SAMPLE_SEARCH_SPACES,
} from './support/fixtures.js';
import { buildObservableTrace } from '../../src/simulation/observable-trace.js';
import { resetOutboundConcurrencyState } from '../../src/server/inspection/budget-guard.js';

function computeTraceHash(trace) {
  return createHash('sha256').update(JSON.stringify(trace)).digest('hex');
}

describe('Tier 4: Synthetic Application Workflow Suite', () => {
  let harness;
  let devUser;
  let adminUser;

  before(async () => {
    harness = await createTestHarness();
    devUser = await harness.createAuthenticatedUser(VALID_USERS.alice);
    adminUser = await harness.createAuthenticatedUser(VALID_USERS.bob);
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
  // Scenario 1: Analyzing a Synthetic API Rate-Limit Trace (F1, F2, F3, F5, F6)
  // =========================================================================
  describe('Scenario 1: Analyzing a Synthetic API Rate-Limit Trace', () => {
    it('previews and imports telemetry, scores candidates, generates a policy, and checks a simulated workload', async () => {
      // 1. Create API Profile for external payment vendor
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: {
          name: 'PaymentVendor Checkout Gateway',
          baseUrl: 'https://api.paymentvendor.test',
          notes: 'Analyzing a synthetic rate-limit trace',
        },
        headers: devUser.authHeaders,
      });
      assert.equal(profRes.status, 201);
      const profileId = profRes.data.id;

      // 2. Realistic 30-entry CSV telemetry representing token bucket behavior:
      // Capacity 10, refillRate 2 tokens/sec
      // Burst of 10 requests at t=0..450ms accepted; request 11 at 500ms rejected (429);
      // after 1s refill, requests at 1500ms accepted.
      const csvTelemetry =
        'timestamp,status,duration_ms,requestId\n' +
        '1704067200000,200,25,req-001\n' +
        '1704067200050,200,22,req-002\n' +
        '1704067200100,200,18,req-003\n' +
        '1704067200150,200,20,req-004\n' +
        '1704067200200,200,24,req-005\n' +
        '1704067200250,200,21,req-006\n' +
        '1704067200300,200,19,req-007\n' +
        '1704067200350,200,23,req-008\n' +
        '1704067200400,200,22,req-009\n' +
        '1704067200450,200,26,req-010\n' +
        '1704067200500,429,12,req-011\n' +
        '1704067200550,429,11,req-012\n' +
        '1704067201500,200,25,req-013\n' +
        '1704067201550,200,20,req-014\n' +
        '1704067201600,429,15,req-015\n';

      // 3. Preview telemetry before importing
      const previewRes = await harness.request(`/api-profiles/${profileId}/import-preview`, {
        method: 'POST',
        body: { format: 'csv', content: csvTelemetry },
        headers: devUser.authHeaders,
      });
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.data.records.length, 15);
      assert.equal(previewRes.data.trace.observations.length, 15);

      // 4. Ingest telemetry into API Profile
      const importRes = await harness.request(`/api-profiles/${profileId}/imports`, {
        method: 'POST',
        body: {
          format: 'csv',
          content: csvTelemetry,
          statusMapping: { accepted: [200], rejected: [429] },
        },
        headers: devUser.authHeaders,
      });
      assert.equal(importRes.status, 201);
      const importId = importRes.data.id;
      const importedTrace = importRes.data.trace;
      assert.equal(importedTrace.observations.length, 15);
      assert.equal(importedTrace.observations[0].accepted, true);
      assert.equal(importedTrace.observations[10].accepted, false);

      // 5. Score a multi-model candidate grid against the imported trace
      const obsTrace = buildObservableTrace(importedTrace);
      const searchSpace = {
        'token-bucket': {
          capacity: [10, 20],
          refillRatePerSecond: [2, 5],
        },
        'fixed-window': {
          limit: [10, 20],
          windowMs: [1000, 2000],
        },
        'leaky-bucket': {
          maxQueueSize: [10],
          leakRatePerSecond: [2],
        },
      };

      const infRes = await harness.request('/inference', {
        method: 'POST',
        body: { trace: obsTrace, searchSpace },
        headers: devUser.authHeaders,
      });
      assert.equal(infRes.status, 201);
      const inferenceId = infRes.data.id;
      const ranking = infRes.data.result.ranking;
      assert.ok(ranking.length > 0);
      assert.equal(infRes.data.traceHash, computeTraceHash(obsTrace));

      // 6. Generate optimized Client Policy
      const polRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'POST',
        body: { inferenceId, importId },
        headers: devUser.authHeaders,
      });
      assert.equal(polRes.status, 201);
      const policy = polRes.data;

      assert.ok(policy.leadingModel);
      assert.ok(Number.isSafeInteger(policy.suggestedIntervalMs) && policy.suggestedIntervalMs > 0);
      assert.ok(Number.isSafeInteger(policy.cooldownMs) && policy.cooldownMs > 0);
      assert.ok(policy.safeEffectiveLimit >= 1);
      assert.ok(policy.markdownReport.includes('LimitScope Client Policy Advisory Report'));
      assert.ok(policy.clientCodeSnippet.includes('class RateLimitedApiClient'));

      // 7. Run Counterfactual Policy Simulation with inferred pacing
      const simRes = await harness.request(`/api-profiles/${profileId}/simulate-policy`, {
        method: 'POST',
        body: {
          model: ranking[0].model,
          parameters: ranking[0].parameters,
          policy: { suggestedIntervalMs: { value: policy.suggestedIntervalMs } },
          workload: { count: 20 },
        },
        headers: devUser.authHeaders,
      });
      assert.equal(simRes.status, 200);
      const sim = simRes.data;

      // This simulated workload reports no pacing regression
      assert.equal(sim.improvement.isRegression, false, 'Inferred policy must not cause regression');
      assert.ok(sim.paced.rejected <= sim.naive.rejected);

      // 8. Verify complete policy retrieval symmetry via GET
      const getPolRes = await harness.request(`/api-profiles/${profileId}/policy`, {
        method: 'GET',
        headers: devUser.authHeaders,
      });
      assert.equal(getPolRes.status, 200);
      assert.equal(getPolRes.data.leadingModel, policy.leadingModel);
      assert.equal(getPolRes.data.suggestedIntervalMs, policy.suggestedIntervalMs);
      assert.equal(getPolRes.data.cooldownMs, policy.cooldownMs);
      assert.equal(getPolRes.data.safeEffectiveLimit, policy.safeEffectiveLimit);
    });
  });

  // =========================================================================
  // Scenario 2: Multi-Tenant Team Security & Quota Isolation (F7, F5, F6, F9)
  // =========================================================================
  describe('Scenario 2: Multi-Tenant Team Security & Quota Isolation', () => {
    it('strictly isolates resources between concurrent organizations and enforces fail-closed storage capacity limits', async () => {
      // 1. Team Alpha creates sensitive proprietary profile
      const alphaProfRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: {
          name: 'Alpha Core Settlement API',
          baseUrl: 'https://api.alpha-settlement.test',
          notes: 'Confidential settlement endpoints',
        },
        headers: devUser.authHeaders,
      });
      assert.equal(alphaProfRes.status, 201);
      const alphaProfileId = alphaProfRes.data.id;

      // Team Alpha imports telemetry
      const alphaImpRes = await harness.request(`/api-profiles/${alphaProfileId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.tokenBucket),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: devUser.authHeaders,
      });
      assert.equal(alphaImpRes.status, 201);
      const alphaImportId = alphaImpRes.data.id;

      // Team Alpha generates policy
      const alphaPolRes = await harness.request(`/api-profiles/${alphaProfileId}/policy`, {
        method: 'POST',
        body: {},
        headers: devUser.authHeaders,
      });
      assert.equal(alphaPolRes.status, 201);

      // 2. Team Beta creates their independent profile
      const betaProfRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: {
          name: 'Beta Public Routing API',
          baseUrl: 'https://api.beta-routing.test',
        },
        headers: adminUser.authHeaders,
      });
      assert.equal(betaProfRes.status, 201);
      const betaProfileId = betaProfRes.data.id;

      // 3. Assert Strict Cross-Tenant Boundaries:
      // Beta cannot list Alpha's profile in their profile list
      const betaListRes = await harness.request('/api-profiles', {
        method: 'GET',
        headers: adminUser.authHeaders,
      });
      assert.equal(betaListRes.status, 200);
      const betaProfileIds = betaListRes.data.items.map((p) => p.id);
      assert.ok(betaProfileIds.includes(betaProfileId));
      assert.ok(!betaProfileIds.includes(alphaProfileId), 'Alpha profile must not appear in Beta profile list');

      // Beta cannot view Alpha profile details -> 404
      const betaGetAlpha = await harness.request(`/api-profiles/${alphaProfileId}`, {
        method: 'GET',
        headers: adminUser.authHeaders,
      });
      assert.equal(betaGetAlpha.status, 404);

      // Beta cannot delete Alpha profile -> 404
      const betaDelAlpha = await harness.request(`/api-profiles/${alphaProfileId}`, {
        method: 'DELETE',
        headers: adminUser.authHeaders,
      });
      assert.equal(betaDelAlpha.status, 404);

      // Beta cannot view Alpha telemetry import -> 404
      const betaGetImport = await harness.request(`/observation-imports/${alphaImportId}`, {
        method: 'GET',
        headers: adminUser.authHeaders,
      });
      assert.equal(betaGetImport.status, 404);

      // Beta cannot delete Alpha telemetry import -> 404
      const betaDelImport = await harness.request(`/observation-imports/${alphaImportId}`, {
        method: 'DELETE',
        headers: adminUser.authHeaders,
      });
      assert.equal(betaDelImport.status, 404);

      // Beta cannot view Alpha policy -> 404
      const betaGetPolicy = await harness.request(`/api-profiles/${alphaProfileId}/policy`, {
        method: 'GET',
        headers: adminUser.authHeaders,
      });
      assert.equal(betaGetPolicy.status, 404);

      // Beta cannot overwrite Alpha policy -> 404
      const betaPostPolicy = await harness.request(`/api-profiles/${alphaProfileId}/policy`, {
        method: 'POST',
        body: {},
        headers: adminUser.authHeaders,
      });
      assert.equal(betaPostPolicy.status, 404);

      // Alpha's resources remain intact
      const alphaVerify = await harness.request(`/api-profiles/${alphaProfileId}`, {
        method: 'GET',
        headers: devUser.authHeaders,
      });
      assert.equal(alphaVerify.status, 200);

      // 4. Test Fail-Closed Storage Capacity Limit in isolated harness
      const quotaRepo = createMockRepository({ limits: { api_profiles: 1 } });
      const quotaHarness = await createTestHarness({ repository: quotaRepo });
      try {
        const u = await quotaHarness.createAuthenticatedUser({
          email: 'quota.tester@example.test',
          password: 'Password123!',
        });

        // 1st profile creation succeeds (limit: 1)
        const p1 = await quotaHarness.request('/api-profiles', {
          method: 'POST',
          body: { name: 'Profile 1', baseUrl: 'https://api.p1.test' },
          headers: u.authHeaders,
        });
        assert.equal(p1.status, 201);

        // 2nd profile creation exceeds limit -> 503 STORAGE_CAPACITY_REACHED
        const p2 = await quotaHarness.request('/api-profiles', {
          method: 'POST',
          body: { name: 'Profile 2', baseUrl: 'https://api.p2.test' },
          headers: u.authHeaders,
        });
        assert.equal(p2.status, 503);
        assert.equal(p2.data.error.code, 'STORAGE_CAPACITY_REACHED');
      } finally {
        await quotaHarness.close();
      }
    });
  });

  // =========================================================================
  // Scenario 3: Resilient Client Integration Under Heavy 429 Throttling (F4, F1, F6)
  // =========================================================================
  describe('Scenario 3: Resilient Client Integration Under Heavy 429 Throttling', () => {
    it('executes generated RateLimitedApiClient against live HTTP server, draining backpressure queues through multiple 429 bursts with Retry-After and jitter', async () => {
      // 1. Generate client policy
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Live Mock API', baseUrl: 'https://api.mock-live.test' },
        headers: devUser.authHeaders,
      });
      const polRes = await harness.request(`/api-profiles/${profRes.data.id}/policy`, {
        method: 'POST',
        body: {},
        headers: devUser.authHeaders,
      });
      assert.equal(polRes.status, 201);

      // 2. Dynamically import RateLimitedApiClient
      const mod = await import(`data:text/javascript,${encodeURIComponent(polRes.data.clientCodeSnippet)}`);
      const RateLimitedApiClient = mod.RateLimitedApiClient;

      // 3. Spin up an in-process HTTP mock server on loopback
      const requestLog = [];
      let serverCallCount = 0;

      const mockServer = createServer((req, res) => {
        serverCallCount += 1;
        const count = serverCallCount;
        requestLog.push({ url: req.url, count, time: Date.now() });

        if (count === 3) {
          // 3rd request receives 429 with delta-seconds Retry-After: 1
          res.writeHead(429, {
            'content-type': 'application/json',
            'retry-after': '1',
          });
          res.end(JSON.stringify({ error: 'Too Many Requests' }));
          return;
        }

        if (count === 6) {
          // 6th request receives 429 with HTTP-date Retry-After 1.5s in the future
          const gmtDate = new Date(Date.now() + 1500).toUTCString();
          res.writeHead(429, {
            'content-type': 'application/json',
            'retry-after': gmtDate,
          });
          res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, count }));
      });

      await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
      const port = mockServer.address().port;
      const mockBaseUrl = `http://127.0.0.1:${port}`;

      try {
        // 4. Instantiate client pointing to mock server with custom pacing and cooldown
        const client = new RateLimitedApiClient({
          baseUrl: mockBaseUrl,
          fetchFn: globalThis.fetch,
        });
        client.intervalMs = 25;
        client.cooldownMs = 50;
        client.queueLimit = 20;

        // 5. Dispatch batch of 6 sequential-pacing requests
        const batch = [];
        for (let i = 1; i <= 6; i += 1) {
          batch.push(client.request(`/item-${i}`));
        }

        const results = await Promise.all(batch);

        // Verify all 6 requests completed with 200 OK
        assert.equal(results.length, 6);
        for (const res of results) {
          assert.equal(res.status, 200);
        }

        // Server processed at least 8 requests (6 successful + 2 retried 429s)
        assert.ok(requestLog.length >= 8);

        // 6. Test Backpressure Queue Overflow
        let holdResolve;
        const holdingClient = new RateLimitedApiClient({
          baseUrl: mockBaseUrl,
          fetchFn: () => new Promise((resolve) => { holdResolve = resolve; }),
        });
        holdingClient.queueLimit = 2;

        const req1 = holdingClient.request('/blocker'); // active
        const req2 = holdingClient.request('/queued');  // queued
        req2.catch(() => {});

        // 3rd request exceeds queue limit (active:1 + queue:1 = 2) -> immediate rejection
        await assert.rejects(
          holdingClient.request('/rejected'),
          /Request queue is full/i
        );

        holdResolve({ status: 200, headers: new Headers() });
        await req1;
        holdingClient.destroy();

        // 7. Verify Lifecycle destroy()
        client.destroy();
        assert.equal(client.halted, true);
        await assert.rejects(
          client.request('/after-destroy'),
          /Rate-limited client is halted/i
        );
      } finally {
        await new Promise((resolve, reject) => mockServer.close((err) => (err ? reject(err) : resolve())));
      }
    });
  });

  // =========================================================================
  // Scenario 4: Adversarial SSRF, Tamper, and Injection Resistance (F8, F7, F5, F2)
  // =========================================================================
  describe('Scenario 4: Adversarial SSRF, Tamper, and Injection Resistance', () => {
    it('defends fail-closed against cloud metadata SSRF, loopback attacks, trace tampering, and corrupted telemetry', async () => {
      // 1. SSRF Attack Suite
      const prev = process.env.ENABLE_OUTBOUND_INSPECTION;
      process.env.ENABLE_OUTBOUND_INSPECTION = 'true';

      try {
        const attackVectors = [
          { url: 'https://169.254.169.254:443/latest/meta-data/', code: 'SSRF_BLOCKED_IP', label: 'AWS Metadata' },
          { url: 'https://127.0.0.1:443/admin', code: 'SSRF_BLOCKED_IP', label: 'IPv4 Loopback' },
          { url: 'https://[::1]:443/internal', code: 'SSRF_BLOCKED_IP', label: 'IPv6 Loopback' },
          { url: 'https://[::ffff:127.0.0.1]:443', code: 'SSRF_BLOCKED_IP', label: 'IPv4-mapped IPv6 Loopback' },
          { url: 'https://10.0.0.1:443/secret', code: 'SSRF_BLOCKED_IP', label: 'RFC 1918 Private 10/8' },
          { url: 'https://192.168.1.1:443/router', code: 'SSRF_BLOCKED_IP', label: 'RFC 1918 Private 192.168/16' },
          { url: 'https://100.64.0.1:443/cgnat', code: 'SSRF_BLOCKED_IP', label: 'Carrier-Grade NAT 100.64/10' },
          { url: 'https://api.example.test:8080', code: 'DISALLOWED_PORT', label: 'Non-Standard Port 8080' },
          { url: 'https://api.example.test:22', code: 'DISALLOWED_PORT', label: 'SSH Port 22' },
        ];

        for (const vector of attackVectors) {
          const prof = await harness.request('/api-profiles', {
            method: 'POST',
            body: { name: `Adversarial ${vector.label}`, baseUrl: vector.url },
            headers: devUser.authHeaders,
          });
          assert.equal(prof.status, 201);

          const attackRes = await harness.request(`/api-profiles/${prof.data.id}/inspect`, {
            method: 'POST',
            body: { authAck: true },
            headers: devUser.authHeaders,
          });

          assert.ok(
            attackRes.status === 400 || attackRes.status === 403,
            `Expected fail-closed 400/403 for ${vector.label}, got ${attackRes.status}`
          );
          assert.equal(attackRes.data.error.code, vector.code);
        }

        // Embedded credentials, queries, and unsupported schemes rejected at profile boundary
        const credRes = await harness.request('/api-profiles', {
          method: 'POST',
          body: { name: 'Creds Target', baseUrl: 'https://admin:secret@api.example.test' },
          headers: devUser.authHeaders,
        });
        assert.equal(credRes.status, 422);

        const queryRes = await harness.request('/api-profiles', {
          method: 'POST',
          body: { name: 'Query Target', baseUrl: 'https://api.example.test?token=secret' },
          headers: devUser.authHeaders,
        });
        assert.equal(queryRes.status, 422);

        const ftpRes = await harness.request('/api-profiles', {
          method: 'POST',
          body: { name: 'FTP Target', baseUrl: 'ftp://api.example.test' },
          headers: devUser.authHeaders,
        });
        assert.equal(ftpRes.status, 422);

        // Insecure HTTP protocol blocked fail-closed during active inspection
        const httpProf = await harness.request('/api-profiles', {
          method: 'POST',
          body: { name: 'Insecure HTTP Target', baseUrl: 'http://api.example.test' },
          headers: devUser.authHeaders,
        });
        assert.equal(httpProf.status, 201);

        const inspectHttpRes = await harness.request(`/api-profiles/${httpProf.data.id}/inspect`, {
          method: 'POST',
          body: { authAck: true },
          headers: devUser.authHeaders,
        });
        assert.equal(inspectHttpRes.status, 400);
        assert.equal(inspectHttpRes.data.error.code, 'INSECURE_PROTOCOL');
      } finally {
        if (prev === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
        else process.env.ENABLE_OUTBOUND_INSPECTION = prev;
      }

      // 2. Tampering: Pairing an Import with a Mismatched Inference Trace
      const profRes = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Tamper Target API', baseUrl: 'https://api.tamper-target.test' },
        headers: devUser.authHeaders,
      });
      const profId = profRes.data.id;

      // Ingest Trace 1 (fixed window)
      const imp1 = await harness.request(`/api-profiles/${profId}/imports`, {
        method: 'POST',
        body: {
          format: 'json',
          content: JSON.stringify(SAMPLE_TRACES.fixedWindow),
          mapping: { timestamp: 'timestampMs' },
        },
        headers: devUser.authHeaders,
      });
      assert.equal(imp1.status, 201);

      // Run inference on Trace 2 (token bucket)
      const inf2 = await harness.request('/inference', {
        method: 'POST',
        body: {
          trace: SAMPLE_TRACES.tokenBucket,
          searchSpace: SAMPLE_SEARCH_SPACES.minimal,
        },
        headers: devUser.authHeaders,
      });
      assert.equal(inf2.status, 201);

      // Attempt to generate policy pairing import 1 with inference 2 -> 422 Unprocessable Entity
      const tamperRes = await harness.request(`/api-profiles/${profId}/policy`, {
        method: 'POST',
        body: { importId: imp1.data.id, inferenceId: inf2.data.id },
        headers: devUser.authHeaders,
      });
      assert.equal(tamperRes.status, 422);
      assert.match(tamperRes.data.error.message, /Inference trace does not match/i);

      // 3. Corrupted Telemetry Injection:
      // Exceeding 24-hour trace duration cap (> 86,400,000ms)
      const over24hCsv =
        'timestamp,status\n' +
        '1704067200000,200\n' +
        '1704153600001,200\n'; // 86,400,001 ms difference

      const over24Res = await harness.request(`/api-profiles/${profId}/imports`, {
        method: 'POST',
        body: { format: 'csv', content: over24hCsv },
        headers: devUser.authHeaders,
      });
      assert.equal(over24Res.status, 422);
      assert.match(over24Res.data.error.message, /Import duration cannot exceed 86400000 milliseconds/i);

      // 4. Missing Operator Authorization Acknowledgement -> 400
      const noAckRes = await harness.request(`/api-profiles/${profId}/inspect`, {
        method: 'POST',
        body: {},
        headers: devUser.authHeaders,
      });
      assert.equal(noAckRes.status, 400);
      assert.equal(noAckRes.data.error.code, 'AUTHORIZATION_ACK_REQUIRED');
    });
  });

  // =========================================================================
  // Scenario 5: Disaster Recovery, Database Outage, and Atomic Account Recovery (F7, F9, F6)
  // =========================================================================
  describe('Scenario 5: Disaster Recovery, Database Outage, and Atomic Account Recovery', () => {
    it('maintains operational probe transitions during database outages, executes atomic password reset, and revokes sessions', async () => {
      // 1. Health & Readiness Probe State Machine during simulated DB outage
      const readyBefore = await harness.request('/ready');
      assert.equal(readyBefore.status, 200);
      assert.deepEqual(readyBefore.data, { status: 'ready' });

      // Simulate Database Disconnect / Maintenance Outage
      harness.repository.setReady(false);

      // Liveness probe (/health) continues responding 200 OK (process is alive)
      const healthDuring = await harness.request('/health');
      assert.equal(healthDuring.status, 200);
      assert.deepEqual(healthDuring.data, { status: 'ok' });

      // Readiness probe (/ready) transitions immediately to 503 unavailable
      const readyDuring = await harness.request('/ready');
      assert.equal(readyDuring.status, 503);
      assert.deepEqual(readyDuring.data, { status: 'unavailable' });

      // Private routes fail with 503 DATABASE_UNAVAILABLE during outage
      const privateDuring = await harness.request('/api-profiles', {
        method: 'GET',
        headers: devUser.authHeaders,
      });
      assert.equal(privateDuring.status, 503);
      assert.equal(privateDuring.data.error.code, 'DATABASE_UNAVAILABLE');

      // Database recovers
      harness.repository.setReady(true);

      const readyAfter = await harness.request('/ready');
      assert.equal(readyAfter.status, 200);
      assert.deepEqual(readyAfter.data, { status: 'ready' });

      // 2. Atomic Password Reset & Single-Use Token Consumption
      // Create a dedicated user for recovery test
      const recoveryUser = await harness.createAuthenticatedUser({
        email: 'recovery.candidate@example.test',
        password: 'InitialPassword123!',
      });

      // User creates profile prior to password reset
      const preProf = await harness.request('/api-profiles', {
        method: 'POST',
        body: { name: 'Pre-Reset API Profile', baseUrl: 'https://api.pre-reset.test' },
        headers: recoveryUser.authHeaders,
      });
      assert.equal(preProf.status, 201);
      const preProfileId = preProf.data.id;

      // Request Password Reset
      const forgotRes = await harness.request('/auth/forgot-password', {
        method: 'POST',
        body: { email: 'recovery.candidate@example.test' },
      });
      assert.equal(forgotRes.status, 200);

      // Extract single-use token from delivered email
      const resetEmail = harness.sentEmails.find(
        (e) => e.type === 'reset' && e.email === 'recovery.candidate@example.test'
      );
      assert.ok(resetEmail && resetEmail.token);
      const resetToken = resetEmail.token;

      // Reset password to new password
      const resetRes = await harness.request('/auth/reset-password', {
        method: 'POST',
        body: { token: resetToken, password: 'UpdatedSecurePassword456!' },
      });
      assert.equal(resetRes.status, 200);

      // Single-use token enforcement: immediate second attempt to use the same token must fail
      const reuseRes = await harness.request('/auth/reset-password', {
        method: 'POST',
        body: { token: resetToken, password: 'ThirdPassword789!' },
      });
      assert.equal(reuseRes.status, 400);
      assert.equal(reuseRes.data.error.code, 'INVALID_OR_EXPIRED_TOKEN');

      // 3. Immediate Session Revocation:
      // Old session token must no longer be authenticated
      const oldSessionMe = await harness.request('/auth/me', {
        headers: recoveryUser.authHeaders,
      });
      assert.equal(oldSessionMe.status, 200);
      assert.equal(oldSessionMe.data.authenticated, false);

      const oldSessionProf = await harness.request('/api-profiles', {
        headers: recoveryUser.authHeaders,
      });
      assert.equal(oldSessionProf.status, 401);

      // Old password sign-in must fail
      const oldSigninRes = await harness.request('/auth/signin', {
        method: 'POST',
        body: { email: 'recovery.candidate@example.test', password: 'InitialPassword123!' },
      });
      assert.equal(oldSigninRes.status, 401);

      // Sign in with new password succeeds
      const newSigninRes = await harness.request('/auth/signin', {
        method: 'POST',
        body: { email: 'recovery.candidate@example.test', password: 'UpdatedSecurePassword456!' },
      });
      assert.equal(newSigninRes.status, 200);

      // Extract new session headers
      const rawCookies = newSigninRes.headers.getSetCookie
        ? newSigninRes.headers.getSetCookie()
        : [newSigninRes.headers.get('set-cookie')].filter(Boolean);

      let newSessionToken = null;
      let newCsrfToken = null;
      let sName = 'limitscope_session';
      let cName = 'limitscope_csrf';
      for (const c of rawCookies) {
        const matchSession = c.match(/(?:^|;\s*)(__Host-limitscope_session|limitscope_session)=([^;]+)/);
        if (matchSession) { sName = matchSession[1]; newSessionToken = matchSession[2]; }
        const matchCsrf = c.match(/(?:^|;\s*)(__Host-limitscope_csrf|limitscope_csrf)=([^;]+)/);
        if (matchCsrf) { cName = matchCsrf[1]; newCsrfToken = matchCsrf[2]; }
      }
      const newAuthHeaders = {
        cookie: `${sName}=${newSessionToken}; ${cName}=${newCsrfToken}`,
        'x-csrf-token': newCsrfToken,
        authorization: `Bearer ${newSessionToken}`,
      };

      // 4. Data Persistence & Integrity Post-Recovery:
      // User can access their profile created prior to password reset
      const postRecoveryProf = await harness.request(`/api-profiles/${preProfileId}`, {
        method: 'GET',
        headers: newAuthHeaders,
      });
      assert.equal(postRecoveryProf.status, 200);
      assert.equal(postRecoveryProf.data.id, preProfileId);
      assert.equal(postRecoveryProf.data.name, 'Pre-Reset API Profile');
    });
  });
});
