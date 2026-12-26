import assert from 'node:assert/strict';
import test from 'node:test';
import { generateClientPolicy, restoreClientPolicy, RECOMMENDATION_TAGS } from '../src/simulation/client-policy.js';
import { simulatePolicy } from '../src/simulation/policy-simulator.js';

test('policy generation uses explicit metadata from the caller and otherwise produces stable output', () => {
  const generatedAt = '2026-11-30T00:00:00.000Z';
  const policy = generateClientPolicy({ generatedAt });
  assert.equal(policy.exportJson.generatedAt, generatedAt);
  assert.ok(policy.markdownReport.includes(generatedAt));
  const undated = generateClientPolicy();
  assert.equal(undated.exportJson.generatedAt, null);
  assert.equal(undated.markdownReport.includes('**Generated:**'), false);
  assert.deepEqual(undated, generateClientPolicy());
});

test('Client Policy Advisor: Generates evidence-based recommendations and model-specific advice', () => {
  const inferenceResult = {
    bestCandidates: [
      {
        candidateId: 'fixed-window:limit=10,windowMs=1000',
        model: 'fixed-window',
        parameters: { limit: 10, windowMs: 1000 },
        fitScore: 1.0,
        mismatchCount: 0,
      },
    ],
    ambiguity: {
      modelAmbiguity: false,
      bestModels: ['fixed-window'],
    },
  };

  const snapshot = {
    extractedLimits: {
      limit: 10,
      remaining: 8,
      resetSeconds: 1,
      retryAfterSeconds: 5,
    },
  };

  const policy = generateClientPolicy({
    profile: { name: 'Acme API' },
    inferenceResult,
    latestSnapshot: snapshot,
  });

  assert.equal(policy.leadingModel, 'fixed-window');
  assert.equal(policy.isAmbiguous, false);
  assert.ok(policy.safeEffectiveLimit <= 10);
  assert.ok(policy.suggestedIntervalMs > 0);
  assert.equal(policy.cooldownMs, 5000); // 5s from retry-after

  // Check tags
  assert.equal(policy.recommendations.safeRequestBudget.tag, RECOMMENDATION_TAGS.EVIDENCE_SUPPORTED);
  assert.equal(policy.recommendations.cooldownMs.tag, RECOMMENDATION_TAGS.EVIDENCE_SUPPORTED);

  // Model guidance for fixed-window
  assert.ok(policy.modelGuidance.some((g) => g.title.includes('Fixed Window Reset Risk')));

  // Markdown report contains key terms
  assert.ok(policy.markdownReport.includes('LimitScope Client Policy Advisory Report'));
  assert.ok(policy.markdownReport.includes('Safe Request Budget'));

  // Client code snippet includes parameters
  assert.ok(policy.clientCodeSnippet.includes('RateLimitedApiClient'));
  assert.ok(policy.clientCodeSnippet.includes(`this.cooldownMs = 5000`));
});

test('client policy does not turn malformed persisted reset hints into negative or non-finite delays', () => {
  for (const retryAfterSeconds of [-5, 1e307]) {
    const policy = generateClientPolicy({ latestSnapshot: { extractedLimits: { retryAfterSeconds } } });
    assert.ok(Number.isSafeInteger(policy.cooldownMs) && policy.cooldownMs > 0);
    assert.ok(!policy.clientCodeSnippet.includes('this.cooldownMs = Infinity'));
  }
});

test('Client Policy Advisor: Handles ambiguous models with conservative fallback', () => {
  const inferenceResult = {
    bestCandidates: [
      { candidateId: 'fixed-window:limit=10,windowMs=1000', model: 'fixed-window', parameters: { limit: 10, windowMs: 1000 } },
      { candidateId: 'sliding-log:limit=10,windowMs=1000', model: 'sliding-log', parameters: { limit: 10, windowMs: 1000 } },
    ],
    ambiguity: {
      modelAmbiguity: true,
      bestModels: ['fixed-window', 'sliding-log'],
    },
  };

  const policy = generateClientPolicy({
    profile: { name: 'Ambiguous API' },
    inferenceResult,
    latestSnapshot: null,
  });

  assert.equal(policy.isAmbiguous, true);
  assert.ok(policy.modelGuidance.some((g) => g.type === 'ambiguity_warning'));
});

test('Policy Simulator: Simulates workload with and without policy pacing', () => {
  const policy = {
    suggestedIntervalMs: { value: 120 },
  };

  const result = simulatePolicy({
    model: 'fixed-window',
    parameters: { limit: 5, windowMs: 1000 },
    policy,
    workload: { count: 20 },
  });

  assert.equal(result.model, 'fixed-window');
  assert.equal(result.requestCount, 20);
  assert.ok(result.naive.rejected > 0);
  // Paced execution spaces requests by 120ms (>= 8 requests per second, within window limits), avoiding burst rejections
  assert.ok(result.improvement.rejectionsAvoided >= 0);
  assert.ok(result.paced.accepted > result.naive.accepted);
});

test('policy simulator rejects invalid counts and pacing instead of returning malformed results', () => {
  for (const count of [0, 101, 2.5, NaN, Infinity, '5']) {
    assert.throws(() => simulatePolicy({ workload: { count } }), /workload.count/);
  }
  for (const value of [0, -1, NaN, Infinity, '100']) {
    assert.throws(() => simulatePolicy({ policy: { suggestedIntervalMs: { value } } }), /suggestedIntervalMs/);
  }
  assert.throws(() => simulatePolicy({ workload: null }), /workload/);
  assert.throws(() => simulatePolicy({ policy: null }), /policy/);
  assert.throws(() => simulatePolicy({ workload: { count: 5, arrivalPattern: 'steady' } }), /arrivalPattern/);
  assert.throws(() => simulatePolicy({ workload: { count: 5, ignoredField: true } }), /unsupported field/);
  assert.throws(() => simulatePolicy({ workload: { count: 100 }, policy: { suggestedIntervalMs: { value: 1_000_000 } } }), /duration/);
  assert.equal(simulatePolicy({ workload: { count: 1 }, policy: { suggestedIntervalMs: { value: 86_400_000 } } }).requestCount, 1);
});

test('bucket pacing reflects sustained refill or leak rate, not burst capacity', () => {
  for (const [model, parameters] of [
    ['token-bucket', { capacity: 10, refillRatePerSecond: 1 }],
    ['leaky-bucket', { maxQueueSize: 10, leakRatePerSecond: 1 }],
  ]) {
    const policy = generateClientPolicy({ inferenceResult: { bestCandidates: [{ model, parameters }] } });
    assert.ok(policy.suggestedIntervalMs >= 1000 / 0.85, `${model} must keep sustained traffic below its rate`);
    assert.match(policy.recommendations.safeRequestBudget.unit, /burst capacity/);
  }
});

test('policy generation rejects pacing intervals outside safe timer arithmetic', () => {
  for (const candidate of [
    { model: 'token-bucket', parameters: { capacity: 1, refillRatePerSecond: 1e-308 } },
    { model: 'fixed-window', parameters: { limit: 1, windowMs: 1e308 } },
  ]) {
    assert.throws(() => generateClientPolicy({ inferenceResult: { bestCandidates: [candidate] } }), /pacing interval/);
  }
});

test('policy queue and concurrency recommendations stay operationally bounded', () => {
  const policy = generateClientPolicy({ inferenceResult: { bestCandidates: [
    { model: 'token-bucket', parameters: { capacity: Number.MAX_SAFE_INTEGER, refillRatePerSecond: 1 } },
  ] } });
  assert.ok(policy.recommendations.backpressureQueueSize.value <= 1000);
  assert.ok(policy.recommendations.maxInFlightRequests.value <= 5);
});

test('same-model ties are ambiguous and pacing honors the slowest tied candidate', () => {
  const bestCandidates = [
    { model: 'fixed-window', parameters: { limit: 10, windowMs: 1000 } },
    { model: 'fixed-window', parameters: { limit: 1, windowMs: 5000 } },
  ];
  const policy = generateClientPolicy({ inferenceResult: { bestCandidates, ambiguity: { modelAmbiguity: false } } });
  assert.equal(policy.isAmbiguous, true);
  assert.ok(policy.suggestedIntervalMs >= 5000);
  assert.equal(policy.recommendations.safeRequestBudget.value, 1);
  assert.match(policy.recommendations.safeRequestBudget.unit, /candidate-dependent/);
  assert.equal(policy.recommendations.safeRequestBudget.tag, RECOMMENDATION_TAGS.HYPOTHESIS_DEPENDENT);
});

test('mixed-model ties use the smallest capacity and one in-flight request', () => {
  const policy = generateClientPolicy({ inferenceResult: { bestCandidates: [
    { model: 'token-bucket', parameters: { capacity: 10, refillRatePerSecond: 2 } },
    { model: 'sliding-log', parameters: { limit: 3, windowMs: 3000 } },
  ] } });
  assert.equal(policy.isAmbiguous, true);
  assert.equal(policy.recommendations.safeRequestBudget.value, 2);
  assert.equal(policy.recommendations.maxInFlightRequests.value, 1);
  assert.match(policy.recommendations.safeRequestBudget.unit, /candidate-dependent/);
});

test('policy simulation reports a negative improvement when pacing causes more rejections', () => {
  const result = simulatePolicy({ parameters: { limit: 1, windowMs: 10 }, policy: { suggestedIntervalMs: { value: 1 } }, workload: { count: 30 } });
  assert.ok(result.paced.rejected > result.naive.rejected);
  assert.equal(result.improvement.rejectionsAvoided, result.naive.rejected - result.paced.rejected);
  assert.ok(result.improvement.rejectionRateReduction < 0);
});

test('a saved policy restores the fields needed for display and simulation', async () => {
  const { restoreClientPolicy } = await import('../src/simulation/client-policy.js');
  const original = generateClientPolicy({ inferenceResult: { bestCandidates: [{ model: 'token-bucket', parameters: { capacity: 2, refillRatePerSecond: 1 } }] } });
  const restored = restoreClientPolicy({ recommendations: original.recommendations, exportJson: original.exportJson, markdownReport: original.markdownReport });
  assert.equal(restored.leadingModel, 'token-bucket');
  assert.deepEqual(restored.exportJson.parameters, { capacity: 2, refillRatePerSecond: 1 });
  assert.equal(restored.clientCodeSnippet, original.clientCodeSnippet);
  assert.deepEqual(restored.modelGuidance, original.modelGuidance);
});

test('saved policy settings require bounded integers before interpolation', () => {
  assert.throws(() => restoreClientPolicy(null), /Saved policy/);
  const original = generateClientPolicy();
  for (const value of ['100', 0, 1.25, Number.MAX_SAFE_INTEGER]) {
    const recommendations = { ...original.recommendations, suggestedIntervalMs: { value } };
    assert.throws(() => restoreClientPolicy({ recommendations }), /suggestedIntervalMs/);
  }
  const legacy = { ...original.recommendations, cooldownMs: { value: 2000.25 } };
  assert.equal(restoreClientPolicy({ recommendations: legacy }).cooldownMs, 2001);
});

test('generated client handles defaults, optional response fields, and client shutdown', async () => {
  const { RateLimitedApiClient } = await import(`data:text/javascript,${encodeURIComponent(generateClientPolicy().clientCodeSnippet)}`);
  const client = new RateLimitedApiClient();
  let calls = 0;
  client.intervalMs = 1;
  client.cooldownMs = 0;
  client.fetchFn = function (path, options) {
    assert.equal(this, undefined);
    assert.equal(path, '/');
    assert.deepEqual(options, {});
    if (++calls === 1) return { status: 429 };
    return null;
  };
  assert.equal(await client.request('/', null), null);
  assert.equal(calls, 2);
  assert.equal(client._retryAfterMs('Infinity'), null);
  client.destroy();
  await assert.rejects(client.request('/'), /Client destroyed/);
});

test('generated client rejects a response processing failure and drains the next item', async () => {
  const { RateLimitedApiClient } = await import(`data:text/javascript,${encodeURIComponent(generateClientPolicy().clientCodeSnippet)}`);
  let calls = 0;
  const client = new RateLimitedApiClient({ fetchFn: async () => ++calls === 1
    ? { status: 429, headers: { get() { throw new Error('invalid headers'); } } }
    : { status: 200 } });
  client.intervalMs = 1;
  const failure = assert.rejects(client.request('/first'), /invalid headers/);
  const second = client.request('/second');
  await failure;
  assert.equal((await second).status, 200);
});

test('policy exports specific tied configurations and conservative timing', () => {
  const bestCandidates = [
    { model: 'sliding-counter', parameters: { limit: 1, windowMs: 250 } },
    { model: 'fixed-window', parameters: { limit: 20, windowMs: 2500 } },
  ];
  const policy = generateClientPolicy({ profile: null, inferenceResult: { bestCandidates } });
  assert.equal(policy.suggestedIntervalMs, 500);
  assert.equal(policy.cooldownMs, 2500);
  assert.deepEqual(policy.exportJson.tiedCandidates, bestCandidates);
  const subSecond = generateClientPolicy({ inferenceResult: { bestCandidates: [bestCandidates[0]] }, latestSnapshot: { extractedLimits: { retryAfterSeconds: 0 } } });
  assert.match(subSecond.recommendations.safeRequestBudget.unit, /250ms/);
  assert.equal(subSecond.cooldownMs, 0);
  assert.equal(subSecond.recommendations.cooldownMs.tag, RECOMMENDATION_TAGS.EVIDENCE_SUPPORTED);
});

test('generated client enforces a bounded queue and shared 429 cooldown', async () => {
  const generated = generateClientPolicy();
  const { RateLimitedApiClient } = await import(`data:text/javascript,${encodeURIComponent(generated.clientCodeSnippet)}`);
  const calls = [];
  let release;
  const first = new Promise((resolve) => { release = resolve; });
  const client = new RateLimitedApiClient({ baseUrl: 'https://example.invalid', fetchFn: async (_url, options) => {
    calls.push({ time: Date.now(), method: options.method ?? 'GET' });
    if (calls.length === 1) return first;
    return { status: 200, headers: new Headers() };
  } });
  client.intervalMs = 1;
  client.cooldownMs = 20;
  client.queueLimit = 2;
  const requestA = client.request('/a', { method: 'POST' });
  const requestB = client.request('/b');
  await assert.rejects(client.request('/c'), /queue is full/);
  release({ status: 429, headers: new Headers({ 'retry-after': '0.04' }) });
  assert.equal((await requestA).status, 429);
  assert.equal((await requestB).status, 200);
  assert.equal(calls.length, 2, 'POST must not be retried automatically');
  assert.ok(calls[1].time - calls[0].time >= 35, 'queued request must respect shared Retry-After');
});

test('generated client parses HTTP-date Retry-After and retries GET', async () => {
  const { RateLimitedApiClient } = await import(`data:text/javascript,${encodeURIComponent(generateClientPolicy().clientCodeSnippet)}`);
  let calls = 0;
  const client = new RateLimitedApiClient({ baseUrl: '', fetchFn: async () => ({ status: ++calls === 1 ? 429 : 200, headers: new Headers() }) });
  client.intervalMs = 1;
  client.cooldownMs = 1;
  assert.ok(client._retryAfterMs(new Date(Date.now() + 3000).toUTCString()) > 1000);
  assert.equal((await client.request('/')).status, 200);
  assert.equal(calls, 2);
});

test('generated client halts and rejects queued work for unrepresentable Retry-After', async () => {
  const { RateLimitedApiClient } = await import(`data:text/javascript,${encodeURIComponent(generateClientPolicy().clientCodeSnippet)}`);
  let release;
  let calls = 0;
  const first = new Promise((resolve) => { release = resolve; });
  const client = new RateLimitedApiClient({ baseUrl: '', fetchFn: () => { calls += 1; return first; } });
  assert.equal(client._retryAfterMs('1e308'), null);
  assert.equal(client._retryAfterMs(new Date(Date.now() + 2 * 86_400_000).toUTCString()), null);
  client.intervalMs = 1;
  client.cooldownMs = 1;
  client.queueLimit = 2;
  const current = client.request('/a', { method: 'POST' });
  const queued = client.request('/b');
  const rejected = assert.rejects(queued, /Retry-After/);
  release({ status: 429, headers: new Headers({ 'retry-after': '1e308' }) });
  assert.equal((await current).status, 429);
  await rejected;
  await assert.rejects(client.request('/c'), /halted/);
  assert.equal(calls, 1);
});

test('mixed-candidate pacing test: candidate intervals govern over single-window fallback', () => {
  // When Token Bucket (capacity=2, refillRate=2) is the slower candidate compared to Fixed Window (W=60000, limit=200):
  const policyTbSlower = generateClientPolicy({
    inferenceResult: {
      bestCandidates: [
        { model: 'fixed-window', parameters: { windowMs: 60000, limit: 200 } },
        { model: 'token-bucket', parameters: { capacity: 2, refillRatePerSecond: 2 } },
      ],
    },
  });
  const expectedTbInterval = Math.ceil(1000 / (2 * 0.85)); // 589 ms
  assert.equal(policyTbSlower.suggestedIntervalMs, expectedTbInterval);
  assert.notEqual(policyTbSlower.suggestedIntervalMs, 60000);

  // When Fixed Window (W=60000, limit=100) and Token Bucket (capacity=2, refillRate=2) are evaluated:
  // Math.max(...candidateIntervals) governs (706ms) rather than the coupled fallback (60000ms).
  const policyMixed = generateClientPolicy({
    inferenceResult: {
      bestCandidates: [
        { model: 'fixed-window', parameters: { windowMs: 60000, limit: 100 } },
        { model: 'token-bucket', parameters: { capacity: 2, refillRatePerSecond: 2 } },
      ],
    },
  });
  assert.notEqual(policyMixed.suggestedIntervalMs, 60000);
  assert.equal(policyMixed.suggestedIntervalMs, Math.ceil(60000 / Math.floor(100 * 0.85)));
});

test('restored policy preserves identical top-level convenience fields as generated policy', () => {
  const policy = generateClientPolicy({
    inferenceResult: {
      bestCandidates: [
        { model: 'token-bucket', parameters: { capacity: 10, refillRatePerSecond: 2 } },
      ],
    },
  });
  const restored = restoreClientPolicy(policy);
  assert.equal(restored.safeEffectiveLimit, policy.safeEffectiveLimit);
  assert.equal(restored.suggestedIntervalMs, policy.suggestedIntervalMs);
  assert.equal(restored.cooldownMs, policy.cooldownMs);
  assert.equal(restored.maxInFlight, policy.maxInFlight);

  // Symmetry test when restored from only persisted exportJson and recommendations
  const restoredFromStorage = restoreClientPolicy({
    recommendations: policy.recommendations,
    exportJson: policy.exportJson,
  });
  assert.equal(restoredFromStorage.safeEffectiveLimit, policy.safeEffectiveLimit);
  assert.equal(restoredFromStorage.suggestedIntervalMs, policy.suggestedIntervalMs);
  assert.equal(restoredFromStorage.cooldownMs, policy.cooldownMs);
  assert.equal(restoredFromStorage.maxInFlight, policy.maxInFlight);
});

test('client snippet lifecycle: destroy() halts client, clears timer, and rejects queued work', async () => {
  const generated = generateClientPolicy();
  const { RateLimitedApiClient } = await import(`data:text/javascript,${encodeURIComponent(generated.clientCodeSnippet)}`);
  let releaseFirst;
  const inFlightPromise = new Promise((resolve) => { releaseFirst = resolve; });
  const client = new RateLimitedApiClient({
    baseUrl: 'https://example.invalid',
    fetchFn: async () => inFlightPromise,
  });
  client.intervalMs = 50;
  client.cooldownMs = 50;

  const req1 = client.request('/first');
  const req2 = client.request('/second');
  const req3 = client.request('/third');

  assert.equal(client.queue.length, 2);
  assert.equal(client.active, true);

  client.destroy();

  assert.equal(client.halted, true);
  assert.equal(client.timer, null);
  assert.equal(client.queue.length, 0);

  await assert.rejects(req2, /Client destroyed/);
  await assert.rejects(req3, /Client destroyed/);
  await assert.rejects(client.request('/fourth'), /Client destroyed/);

  releaseFirst({ status: 200, headers: new Headers() });
  assert.equal((await req1).status, 200);

  // Verify scheduled timer is cleared if destroy is called during cooldown or pacing delay
  const clientWithTimer = new RateLimitedApiClient({
    baseUrl: 'https://example.invalid',
    fetchFn: async () => ({ status: 200, headers: new Headers() }),
  });
  clientWithTimer.nextStart = Date.now() + 5000;
  const rDelayed = clientWithTimer.request('/delayed');
  assert.ok(clientWithTimer.timer !== null, 'timer should be scheduled');
  clientWithTimer.destroy();
  assert.equal(clientWithTimer.timer, null, 'destroy() must clear scheduled timer');
  await assert.rejects(rDelayed, /Client destroyed/);
});

test('ambiguous policies include tiedModels in exportJson', () => {
  const inferenceResultAmbiguous = {
    bestCandidates: [
      { candidateId: 'fw-1', model: 'fixed-window', parameters: { limit: 10, windowMs: 1000 } },
      { candidateId: 'tb-1', model: 'token-bucket', parameters: { capacity: 10, refillRatePerSecond: 1 } },
      { candidateId: 'fw-2', model: 'fixed-window', parameters: { limit: 20, windowMs: 2000 } },
    ],
    ambiguity: { modelAmbiguity: true, bestModels: ['fixed-window', 'token-bucket'] },
  };
  const policyAmbiguous = generateClientPolicy({ inferenceResult: inferenceResultAmbiguous });
  assert.equal(policyAmbiguous.isAmbiguous, true);
  assert.deepEqual(policyAmbiguous.exportJson.tiedModels, ['fixed-window', 'token-bucket']);

  const inferenceResultUnique = {
    bestCandidates: [
      { candidateId: 'sl-1', model: 'sliding-log', parameters: { limit: 10, windowMs: 1000 } },
    ],
    ambiguity: { modelAmbiguity: false, bestModels: ['sliding-log'] },
  };
  const policyUnique = generateClientPolicy({ inferenceResult: inferenceResultUnique });
  assert.equal(policyUnique.isAmbiguous, false);
  assert.deepEqual(policyUnique.exportJson.tiedModels, ['sliding-log']);
});

test('client snippet lifecycle: destroy() while GET request is in flight and receives 429 settles cleanly without hanging', async () => {
  const generated = generateClientPolicy();
  const { RateLimitedApiClient } = await import(`data:text/javascript,${encodeURIComponent(generated.clientCodeSnippet)}`);
  let releaseInFlight;
  const inFlightPromise = new Promise((resolve) => { releaseInFlight = resolve; });
  const client = new RateLimitedApiClient({
    baseUrl: 'https://example.invalid',
    fetchFn: async () => inFlightPromise,
  });

  const req = client.request('/test-429', { method: 'GET' });
  assert.equal(client.active, true);

  // Destroy client while GET request is in-flight
  client.destroy();
  assert.equal(client.halted, true);

  // Now the in-flight fetch completes with HTTP 429
  releaseInFlight({ status: 429, headers: new Headers() });

  // Settle promise cleanly: should not hang, queue must remain empty
  const response = await req;
  assert.equal(response.status, 429);
  assert.equal(client.queue.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(client.active, false);
});

test('client policy advisor: safely handles candidates with parameters: null without throwing TypeError', () => {
  const inferenceResultWithNullParams = {
    bestCandidates: [
      { candidateId: 'fw-null', model: 'fixed-window', parameters: null },
      { candidateId: 'tb-null', model: 'token-bucket', parameters: null },
      { candidateId: 'lb-null', model: 'leaky-bucket', parameters: null },
      { candidateId: 'sc-null', model: 'sliding-counter', parameters: null },
    ],
    ambiguity: { modelAmbiguity: true, bestModels: ['fixed-window', 'token-bucket', 'leaky-bucket', 'sliding-counter'] },
  };

  assert.doesNotThrow(() => {
    const policy = generateClientPolicy({
      profile: { name: 'Null Params API' },
      inferenceResult: inferenceResultWithNullParams,
    });
    assert.ok(policy);
    assert.equal(policy.isAmbiguous, true);
    assert.ok(policy.safeEffectiveLimit > 0);
    assert.ok(policy.suggestedIntervalMs > 0);
  });
});

test('client policy advisor: defensively handles non-finite and negative parameters ({ limit: NaN, windowMs: -10 })', () => {
  const inferenceResult = {
    bestCandidates: [
      {
        candidateId: 'fixed-window:invalid',
        model: 'fixed-window',
        parameters: { limit: NaN, windowMs: -10 },
      },
    ],
    ambiguity: { modelAmbiguity: false, bestModels: ['fixed-window'] },
  };

  const policy = generateClientPolicy({
    profile: { name: 'Adversarial Fixed Window API' },
    inferenceResult,
  });

  assert.ok(Number.isSafeInteger(policy.safeEffectiveLimit) && policy.safeEffectiveLimit > 0);
  assert.ok(Number.isSafeInteger(policy.suggestedIntervalMs) && policy.suggestedIntervalMs > 0);
  assert.ok(
    Number.isSafeInteger(policy.recommendations.backpressureQueueSize.value)
    && policy.recommendations.backpressureQueueSize.value > 0
  );
  assert.ok(Number.isSafeInteger(policy.maxInFlight) && policy.maxInFlight > 0);
  assert.ok(Number.isSafeInteger(policy.cooldownMs) && policy.cooldownMs > 0);

  const serialized = JSON.parse(JSON.stringify(policy));
  const restored = restoreClientPolicy(serialized);

  assert.equal(restored.safeEffectiveLimit, policy.safeEffectiveLimit);
  assert.equal(restored.suggestedIntervalMs, policy.suggestedIntervalMs);
  assert.equal(restored.cooldownMs, policy.cooldownMs);
  assert.equal(restored.maxInFlight, policy.maxInFlight);
  assert.equal(restored.leadingModel, policy.leadingModel);
  assert.equal(restored.isAmbiguous, policy.isAmbiguous);
});

test('client policy advisor: defensively handles non-finite capacity with valid refill rate ({ capacity: NaN, refillRatePerSecond: 1 })', () => {
  const inferenceResult = {
    bestCandidates: [
      {
        candidateId: 'token-bucket:invalid-cap',
        model: 'token-bucket',
        parameters: { capacity: NaN, refillRatePerSecond: 1 },
      },
    ],
    ambiguity: { modelAmbiguity: false, bestModels: ['token-bucket'] },
  };

  const policy = generateClientPolicy({
    profile: { name: 'Adversarial Token Bucket API' },
    inferenceResult,
  });

  assert.ok(Number.isSafeInteger(policy.safeEffectiveLimit) && policy.safeEffectiveLimit > 0);
  assert.ok(Number.isSafeInteger(policy.suggestedIntervalMs) && policy.suggestedIntervalMs > 0);
  assert.ok(
    Number.isSafeInteger(policy.recommendations.backpressureQueueSize.value)
    && policy.recommendations.backpressureQueueSize.value > 0
  );
  assert.ok(Number.isSafeInteger(policy.maxInFlight) && policy.maxInFlight > 0);
  assert.ok(Number.isSafeInteger(policy.cooldownMs) && policy.cooldownMs > 0);

  const serialized = JSON.parse(JSON.stringify(policy));
  const restored = restoreClientPolicy(serialized);

  assert.equal(restored.safeEffectiveLimit, policy.safeEffectiveLimit);
  assert.equal(restored.suggestedIntervalMs, policy.suggestedIntervalMs);
  assert.equal(restored.cooldownMs, policy.cooldownMs);
  assert.equal(restored.maxInFlight, policy.maxInFlight);
  assert.equal(restored.leadingModel, policy.leadingModel);
  assert.equal(restored.isAmbiguous, policy.isAmbiguous);
});

test('illustrative policies and older exports disclose defaults and escape profile fields', () => {
  const name = '🧪\n## [x](y) <b> & *text*';
  const current = generateClientPolicy({ profile: { name } });
  const legacy = { ...current.exportJson, tiedModels: ['generic'] };
  delete legacy.simulationExample;
  for (const policy of [current, restoreClientPolicy({ exportJson: legacy, markdownReport: 'Unique Leading Model' })]) {
    assert.deepEqual(policy.exportJson.tiedModels, []);
    assert.equal(policy.exportJson.apiName, name);
    assert.equal(policy.exportJson.simulationExample.parameters.limit, 10);
    assert.match(policy.markdownReport, /No inferred model.*Illustrative.*10 requests per 1000 ms, 30 requests/);
    assert.doesNotMatch(policy.markdownReport, /Unique Leading Model|\n## \[x\]|<b>|\*text\*/);
    const line = policy.markdownReport.split('\n')[2].slice('**API Profile:** '.length);
    assert.equal(line.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))), name.replace('\n', ' '));
  }
});
