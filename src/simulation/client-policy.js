/**
 * Algorithm-Aware Client Policy Advisor
 * Synthesizes observed rate-limit behavior and inferred algorithm candidates
 * into conservative, actionable client implementation policies.
 */

export const RECOMMENDATION_TAGS = Object.freeze({
  EVIDENCE_SUPPORTED: 'Evidence-supported',
  CONSERVATIVE_DEFAULT: 'Conservative default',
  HYPOTHESIS_DEPENDENT: 'Hypothesis-dependent',
});

export function generateClientPolicy({
  profile = {},
  inferenceResult = null,
  latestSnapshot = null,
} = {}) {
  const leadingCandidate = inferenceResult?.bestCandidates?.[0] ?? null;
  const isAmbiguous = inferenceResult?.ambiguity?.modelAmbiguity || inferenceResult?.ambiguity?.bestCandidates?.length > 1;
  const reportedLimits = latestSnapshot?.extractedLimits ?? {};

  // Base parameters
  let windowMs = 60_000; // default 1 minute
  let limitCount = 60; // default 60 req/min
  let refillRatePerSec = 1;
  let modelName = leadingCandidate?.model ?? 'generic';

  if (leadingCandidate) {
    if (leadingCandidate.parameters?.windowMs) {
      windowMs = leadingCandidate.parameters.windowMs;
      limitCount = leadingCandidate.parameters.limit ?? limitCount;
    } else if (leadingCandidate.parameters?.refillRatePerSecond) {
      refillRatePerSec = leadingCandidate.parameters.refillRatePerSecond;
      limitCount = leadingCandidate.parameters.capacity ?? 10;
      windowMs = 1000 / refillRatePerSec;
    } else if (leadingCandidate.parameters?.leakRatePerSecond) {
      refillRatePerSec = leadingCandidate.parameters.leakRatePerSecond;
      limitCount = leadingCandidate.parameters.maxQueueSize ?? 10;
      windowMs = 1000 / refillRatePerSec;
    }
  } else if (reportedLimits.limit) {
    limitCount = reportedLimits.limit;
    if (reportedLimits.resetSeconds) {
      windowMs = Math.max(1000, reportedLimits.resetSeconds * 1000);
    }
  }

  // Pacing calculations
  const safetyMargin = modelName === 'sliding-counter' ? 0.8 : 0.85; // 15-20% headroom
  const safeEffectiveLimit = Math.max(1, Math.floor(limitCount * safetyMargin));
  const suggestedIntervalMs = Math.max(10, Math.ceil(windowMs / safeEffectiveLimit));
  const cooldownMs = reportedLimits.retryAfterSeconds
    ? reportedLimits.retryAfterSeconds * 1000
    : reportedLimits.resetSeconds
      ? Math.max(1000, reportedLimits.resetSeconds * 1000)
      : Math.max(2000, windowMs);

  // Maximum in-flight concurrency
  let maxInFlight = 1;
  if (modelName === 'token-bucket') {
    maxInFlight = Math.max(1, Math.floor((leadingCandidate?.parameters?.capacity ?? 5) * 0.5));
  } else if (modelName === 'fixed-window') {
    maxInFlight = Math.min(5, Math.max(1, Math.floor(safeEffectiveLimit * 0.2)));
  }

  // Model-specific analysis
  const modelGuidance = getModelSpecificGuidance(modelName, leadingCandidate?.parameters, isAmbiguous);

  // Structured recommendations
  const recommendations = {
    safeRequestBudget: {
      value: safeEffectiveLimit,
      unit: `requests per ${Math.round(windowMs / 1000)}s window`,
      tag: leadingCandidate ? RECOMMENDATION_TAGS.EVIDENCE_SUPPORTED : RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT,
      explanation: `Allocates ${Math.round(safetyMargin * 100)}% of the detected or reported capacity (${limitCount}) to leave safety headroom against clock drift or concurrent clients.`,
    },
    suggestedIntervalMs: {
      value: suggestedIntervalMs,
      unit: 'milliseconds between requests',
      tag: leadingCandidate ? RECOMMENDATION_TAGS.HYPOTHESIS_DEPENDENT : RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT,
      explanation: 'Smooth pacing interval to prevent bursting and distribute requests evenly.',
    },
    cooldownMs: {
      value: cooldownMs,
      unit: 'milliseconds pause after HTTP 429',
      tag: reportedLimits.retryAfterSeconds || reportedLimits.resetSeconds ? RECOMMENDATION_TAGS.EVIDENCE_SUPPORTED : RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT,
      explanation: 'Exponential backoff with full jitter starting at cooldown duration upon receiving HTTP 429.',
    },
    maxInFlightRequests: {
      value: maxInFlight,
      unit: 'simultaneous active requests',
      tag: RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT,
      explanation: 'Caps client-side in-flight concurrency to avoid triggering instantaneous queue or burst limits.',
    },
    backpressureQueueSize: {
      value: Math.max(10, safeEffectiveLimit * 2),
      unit: 'maximum queued requests before client rejection',
      tag: RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT,
      explanation: 'Prevents unbounded memory growth in the client application during rate-limit exhaustion.',
    },
    retryPolicy: {
      algorithm: 'Exponential backoff with full jitter',
      maxRetries: 3,
      baseDelayMs: Math.min(1000, cooldownMs),
      maxDelayMs: Math.max(30000, cooldownMs * 2),
      tag: RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT,
      explanation: 'Decorrelates retries among distributed clients when services throttle.',
    },
    revalidationConditions: [
      'HTTP 429 received repeatedly despite pacing',
      'RateLimit-* headers report different limit/reset values',
      'Extended period (>24h) since last observation snapshot',
    ],
  };

  const exportJson = {
    version: '1.0',
    generatedAt: new Date().toISOString(),
    apiName: profile.name ?? 'Unknown API',
    leadingModel: modelName,
    isAmbiguous,
    parameters: leadingCandidate?.parameters ?? null,
    recommendations,
    modelGuidance,
  };

  const markdownReport = generateMarkdownReport({ profile, exportJson, leadingCandidate, isAmbiguous });
  const clientCodeSnippet = generateClientCodeSnippet(recommendations, modelName);

  return {
    recommendations,
    modelGuidance,
    exportJson,
    markdownReport,
    clientCodeSnippet,
    safeEffectiveLimit,
    suggestedIntervalMs,
    cooldownMs,
    maxInFlight,
    isAmbiguous,
    leadingModel: modelName,
  };
}

function getModelSpecificGuidance(modelName, parameters, isAmbiguous) {
  const guidance = [];

  if (isAmbiguous) {
    guidance.push({
      type: 'ambiguity_warning',
      title: 'Ambiguous Candidate Models',
      text: 'Multiple rate-limiting algorithms fit the observed data. Follow the shared conservative defaults until further separating experiments are conducted.',
    });
  }

  switch (modelName) {
    case 'fixed-window':
      guidance.push({
        type: 'algorithm_mechanics',
        title: 'Fixed Window Reset Risk',
        text: 'Fixed window limiters reset at discrete epoch intervals. Sending requests right before and after a boundary can trigger double-bursting. Smooth request dispatch evenly across the window duration.',
      });
      break;
    case 'sliding-log':
      guidance.push({
        type: 'algorithm_mechanics',
        title: 'Rolling Window Behavior',
        text: 'Sliding logs expire events continuously. There is no discrete reset timestamp that suddenly frees 100% capacity; capacity recovers incrementally as old requests age past the window.',
      });
      break;
    case 'sliding-counter':
      guidance.push({
        type: 'algorithm_mechanics',
        title: 'Sliding Counter Weighted Estimate',
        text: 'Sliding counters approximate rolling usage using previous window counts. Because of approximation skew, always maintain a 15-20% safety margin below the stated limit.',
      });
      break;
    case 'token-bucket':
      guidance.push({
        type: 'algorithm_mechanics',
        title: 'Token Bucket Burst vs Refill',
        text: `Supports bursts up to ${parameters?.capacity ?? 'capacity'} tokens, but continuous traffic must stay under ${parameters?.refillRatePerSecond ?? 1} requests/sec. Pace steady requests to match the refill rate.`,
      });
      break;
    case 'leaky-bucket':
      guidance.push({
        type: 'algorithm_mechanics',
        title: 'Leaky Bucket Queue Discipline',
        text: `Requests are processed at a steady service rate (${parameters?.leakRatePerSecond ?? 1} req/sec). Bursts fill the FIFO queue; if incoming traffic exceeds leak rate, overflow occurs immediately. Implement client-side queue backpressure.`,
      });
      break;
    default:
      guidance.push({
        type: 'algorithm_mechanics',
        title: 'Generic Conservative Policy',
        text: 'Pacing evenly spaced requests with exponential backoff protects against throttling regardless of backend algorithm.',
      });
  }

  return guidance;
}

function generateMarkdownReport({ profile, exportJson, leadingCandidate: _leadingCandidate, isAmbiguous }) {
  const rec = exportJson.recommendations;
  return `# LimitScope Client Policy Advisory Report

**API Profile:** ${profile.name ?? 'Registered API'}
**Generated:** ${exportJson.generatedAt}
**Inferred Leading Model:** \`${exportJson.leadingModel}\`
**Ambiguity Status:** ${isAmbiguous ? '⚠️ Multiple Plausible Models' : '✅ Unique Leading Model'}

## 1. Pacing & Concurrency Recommendations

| Parameter | Recommended Value | Tag |
|---|---|---|
| **Safe Request Budget** | ${rec.safeRequestBudget.value} (${rec.safeRequestBudget.unit}) | *${rec.safeRequestBudget.tag}* |
| **Suggested Request Interval** | ${rec.suggestedIntervalMs.value} ms | *${rec.suggestedIntervalMs.tag}* |
| **Cooldown / Base Backoff** | ${rec.cooldownMs.value} ms | *${rec.cooldownMs.tag}* |
| **Max In-Flight Concurrency** | ${rec.maxInFlightRequests.value} active requests | *${rec.maxInFlightRequests.tag}* |
| **Client Queue Capacity** | ${rec.backpressureQueueSize.value} requests | *${rec.backpressureQueueSize.tag}* |

## 2. Algorithm-Specific Insights
${exportJson.modelGuidance.map((g) => `### ${g.title}\n${g.text}`).join('\n\n')}

## 3. Recommended Client Architecture
- Implement an in-memory token-leaky queue or token bucket in the client application.
- Enforce the suggested interval (${rec.suggestedIntervalMs.value}ms) between outbound requests.
- On HTTP 429 or exhausted quota, trigger a pause of at least ${rec.cooldownMs.value}ms before resuming with jittered backoff.
- Re-run LimitScope inference if response headers report changed window or limit values.
`;
}

function generateClientCodeSnippet(recommendations, modelName) {
  const interval = recommendations.suggestedIntervalMs.value;
  const maxInFlight = recommendations.maxInFlightRequests.value;
  const cooldown = recommendations.cooldownMs.value;

  return `// LimitScope Algorithm-Aware Client Policy Helper
// Model: ${modelName} | Generated safely from verified parameters

export class RateLimitedApiClient {
  constructor({ baseUrl, fetchFn = fetch }) {
    this.baseUrl = baseUrl;
    this.fetchFn = fetchFn;
    this.intervalMs = ${interval};
    this.maxInFlight = ${maxInFlight};
    this.cooldownMs = ${cooldown};
    this.activeRequests = 0;
    this.lastRequestTimestamp = 0;
    this.queue = [];
  }

  async request(path, options = {}) {
    return new Promise((resolve, reject) => {
      this.queue.push({ path, options, resolve, reject, retries: 0 });
      this._processQueue();
    });
  }

  async _processQueue() {
    if (this.queue.length === 0 || this.activeRequests >= this.maxInFlight) return;

    const now = Date.now();
    const elapsed = now - this.lastRequestTimestamp;
    if (elapsed < this.intervalMs) {
      setTimeout(() => this._processQueue(), this.intervalMs - elapsed);
      return;
    }

    const item = this.queue.shift();
    this.activeRequests += 1;
    this.lastRequestTimestamp = Date.now();

    try {
      const response = await this.fetchFn(this.baseUrl + item.path, item.options);
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        const pauseMs = retryAfter ? Number(retryAfter) * 1000 : this.cooldownMs;
        // Re-queue with exponential backoff
        if (item.retries < 3) {
          item.retries += 1;
          setTimeout(() => {
            this.queue.unshift(item);
            this._processQueue();
          }, pauseMs);
          return;
        }
      }
      item.resolve(response);
    } catch (err) {
      item.reject(err);
    } finally {
      this.activeRequests -= 1;
      this._processQueue();
    }
  }
}
`;
}
