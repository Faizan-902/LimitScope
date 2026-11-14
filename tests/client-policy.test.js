import assert from 'node:assert/strict';
import test from 'node:test';
import { generateClientPolicy, RECOMMENDATION_TAGS } from '../src/simulation/client-policy.js';
import { simulatePolicy } from '../src/simulation/policy-simulator.js';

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
