import { POLICY_EXAMPLE } from '../shared/policy-example.js';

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
const MAX_POLICY_DELAY_MS = Math.floor(Number.MAX_SAFE_INTEGER / 2);
const MAX_RETRY_DELAY_MS = 86_400_000;
const MAX_RECOMMENDED_QUEUE_SIZE = 1000;
const MAX_RECOMMENDED_CONCURRENCY = 5;

export function generateClientPolicy({
  profile = {},
  inferenceResult = null,
  latestSnapshot = null,
  generatedAt = null,
} = {}) {
  profile = profile ?? {};
  const candidates = Array.isArray(inferenceResult?.bestCandidates) ? inferenceResult.bestCandidates : [];
  const leadingCandidate = candidates[0] ?? null;
  const isAmbiguous = candidates.length > 1 || Boolean(inferenceResult?.ambiguity?.modelAmbiguity);

  const reportedLimits = latestSnapshot?.extractedLimits ?? {};
  const safeSeconds = (value) => Number.isFinite(value) && value >= 0 && value <= Math.floor(Number.MAX_SAFE_INTEGER / 1000) ? value : null;
  const reportedResetSeconds = safeSeconds(reportedLimits.resetSeconds);
  const reportedRetryAfterSeconds = safeSeconds(reportedLimits.retryAfterSeconds);
  const reportedLimit = Number.isSafeInteger(reportedLimits.limit) && reportedLimits.limit > 0 ? reportedLimits.limit : null;

  // Base parameters
  let windowMs = 60_000; // default 1 minute
  let limitCount = 60; // default 60 req/min
  let refillRatePerSec = 1;
  let modelName = leadingCandidate?.model ?? 'generic';

  if (leadingCandidate) {
    const params = leadingCandidate.parameters ?? {};
    if (Number.isFinite(params.windowMs) && params.windowMs > 0) {
      windowMs = params.windowMs;
      if (Number.isFinite(params.limit) && params.limit > 0) {
        limitCount = params.limit;
      }
    } else if (Number.isFinite(params.refillRatePerSecond) && params.refillRatePerSecond > 0) {
      refillRatePerSec = params.refillRatePerSecond;
      if (Number.isFinite(params.capacity) && params.capacity > 0) {
        limitCount = params.capacity;
      }
      windowMs = 1000 / refillRatePerSec;
    } else if (Number.isFinite(params.leakRatePerSecond) && params.leakRatePerSecond > 0) {
      refillRatePerSec = params.leakRatePerSecond;
      if (Number.isFinite(params.maxQueueSize) && params.maxQueueSize > 0) {
        limitCount = params.maxQueueSize;
      }
      windowMs = 1000 / refillRatePerSec;
    }
  } else if (reportedLimit) {
    limitCount = reportedLimit;
    if (reportedResetSeconds) {
      windowMs = Math.max(1000, reportedResetSeconds * 1000);
    }
  }

  // Pacing calculations
  const safetyMargin = modelName === 'sliding-counter' ? 0.8 : 0.85; // 15-20% headroom
  const candidateBudgets = candidates.map(({ model, parameters = {} }) => {
    const capacity = model === 'token-bucket' ? parameters?.capacity
      : model === 'leaky-bucket' ? parameters?.maxQueueSize : parameters?.limit;
    if (!Number.isFinite(capacity) || capacity <= 0) return null;
    return Math.max(1, Math.floor(capacity * (model === 'sliding-counter' ? 0.8 : 0.85)));
  }).filter((budget) => budget !== null);
  const fallbackLimit = (Number.isFinite(limitCount) && limitCount > 0) ? limitCount : 60;
  const safeEffectiveLimit = candidateBudgets.length
    ? Math.min(...candidateBudgets)
    : Math.max(1, Math.floor(fallbackLimit * safetyMargin));
  const candidateIntervals = candidates.map(({ model, parameters = {} }) => {
    if (model === 'token-bucket' || model === 'leaky-bucket') {
      const rate = model === 'token-bucket' ? parameters?.refillRatePerSecond : parameters?.leakRatePerSecond;
      return Number.isFinite(rate) && rate > 0 ? 1000 / (rate * 0.85) : null;
    }
    const margin = model === 'sliding-counter' ? 0.8 : 0.85;
    if (!Number.isFinite(parameters?.windowMs) || parameters?.windowMs <= 0
      || !Number.isSafeInteger(parameters?.limit) || parameters?.limit <= 0) return null;
    if (model === 'sliding-counter' && parameters.limit === 1) return 2 * parameters.windowMs;
    return parameters.windowMs / Math.max(1, Math.floor(parameters.limit * margin));
  }).filter((interval) => interval !== null);
  const safeWindowMs = (Number.isFinite(windowMs) && windowMs > 0) ? windowMs : 60000;
  const fallbackInterval = safeWindowMs / safeEffectiveLimit;
  const effectiveInterval = candidateIntervals.length > 0
    ? Math.max(...candidateIntervals)
    : fallbackInterval;
  const suggestedIntervalMs = Math.max(10, Math.ceil(effectiveInterval));
  if (!Number.isSafeInteger(suggestedIntervalMs) || suggestedIntervalMs > MAX_POLICY_DELAY_MS) {
    throw new RangeError('Inferred pacing interval exceeds safe timer arithmetic');
  }
  const candidateWindows = candidates.map(({ parameters }) => parameters?.windowMs)
    .filter((value) => Number.isFinite(value) && value > 0);
  const cooldownMs = Math.ceil(reportedRetryAfterSeconds !== null
    ? reportedRetryAfterSeconds * 1000
    : reportedResetSeconds !== null
      ? Math.max(1000, reportedResetSeconds * 1000)
      : Math.max(2000, safeWindowMs, ...candidateWindows));
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs > MAX_POLICY_DELAY_MS) {
    throw new RangeError('Inferred cooldown exceeds safe timer arithmetic');
  }

  // Maximum in-flight concurrency
  let maxInFlight = 1;
  if (isAmbiguous) {
    maxInFlight = 1;
  } else if (modelName === 'token-bucket') {
    const rawCapacity = leadingCandidate?.parameters?.capacity;
    const capacity = Number.isFinite(rawCapacity) && rawCapacity > 0 ? rawCapacity : 5;
    maxInFlight = Math.min(MAX_RECOMMENDED_CONCURRENCY, Math.max(1, Math.floor(capacity * 0.5)));
  } else if (modelName === 'fixed-window') {
    maxInFlight = Math.min(5, Math.max(1, Math.floor(safeEffectiveLimit * 0.2)));
  }

  // Model-specific analysis
  const modelGuidance = getModelSpecificGuidance(modelName, leadingCandidate?.parameters, isAmbiguous);

  // Structured recommendations
  const recommendations = {
    safeRequestBudget: {
      value: safeEffectiveLimit,
      unit: isAmbiguous ? 'requests before replenishment or reset (candidate-dependent)'
        : modelName === 'token-bucket' || modelName === 'leaky-bucket'
        ? 'requests of burst capacity'
        : `requests per ${safeWindowMs < 1000 ? `${safeWindowMs}ms` : `${safeWindowMs / 1000}s`} window`,
      tag: !leadingCandidate ? RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT
        : isAmbiguous ? RECOMMENDATION_TAGS.HYPOTHESIS_DEPENDENT : RECOMMENDATION_TAGS.EVIDENCE_SUPPORTED,
      explanation: isAmbiguous
        ? 'Uses the smallest conservative capacity among tied candidates; their reset and refill behavior may differ.'
        : `Allocates ${Math.round(safetyMargin * 100)}% of the detected or reported capacity (${fallbackLimit}) to leave safety headroom against clock drift or concurrent clients.`,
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
      tag: reportedRetryAfterSeconds !== null || reportedResetSeconds !== null ? RECOMMENDATION_TAGS.EVIDENCE_SUPPORTED : RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT,
      explanation: 'Pause at least this long after HTTP 429, adding jitter before retries.',
    },
    maxInFlightRequests: {
      value: maxInFlight,
      unit: 'simultaneous active requests',
      tag: RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT,
      explanation: 'Caps client-side in-flight concurrency to avoid triggering instantaneous queue or burst limits.',
    },
    backpressureQueueSize: {
      value: Math.min(MAX_RECOMMENDED_QUEUE_SIZE, Math.max(10, safeEffectiveLimit * 2)),
      unit: 'maximum queued requests before client rejection',
      tag: RECOMMENDATION_TAGS.CONSERVATIVE_DEFAULT,
      explanation: 'Prevents unbounded memory growth in the client application during rate-limit exhaustion.',
    },
    retryPolicy: {
      algorithm: 'Exponential backoff with jitter',
      maxRetries: 3,
      baseDelayMs: Math.max(1, Math.min(1000, cooldownMs)),
      maxDelayMs: Math.min(MAX_RETRY_DELAY_MS, Math.max(30_000, cooldownMs * 2)),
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
    generatedAt,
    apiName: profile.name ?? 'Unknown API',
    leadingModel: modelName,
    ...(!leadingCandidate && { simulationExample: POLICY_EXAMPLE }),
    tiedModels: !leadingCandidate ? [] : isAmbiguous ? [...new Set(candidates.map((c) => c.model))].sort() : [modelName],
    tiedCandidates: isAmbiguous ? candidates.map(({ model, parameters }) => ({ model, parameters })) : [],
    isAmbiguous,
    parameters: leadingCandidate?.parameters ?? null,
    recommendations,
    modelGuidance,
  };

  const markdownReport = generateMarkdownReport({ profile, exportJson, isAmbiguous });
  const clientCodeSnippet = generateClientCodeSnippet(recommendations);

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

// Recreate derived fields from the persisted recommendation and export data.
// This keeps existing rows readable without a schema migration.
export function restoreClientPolicy(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new TypeError('Saved policy must be an object');
  const exportJson = saved.exportJson ?? {};
  if (typeof exportJson !== 'object' || Array.isArray(exportJson)) throw new TypeError('Saved policy export must be an object');
  const stored = saved.recommendations ?? exportJson.recommendations;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new TypeError('Saved policy is missing recommendations');
  const cooldown = stored?.cooldownMs?.value;
  const normalizedCooldown = Number.isFinite(cooldown) && cooldown >= 0 ? Math.ceil(cooldown) : cooldown;
  policyInteger(normalizedCooldown, 'cooldownMs', MAX_POLICY_DELAY_MS, 0);
  const retry = stored.retryPolicy;
  if (retry !== undefined && (!retry || typeof retry !== 'object' || Array.isArray(retry))) throw new TypeError('Saved retry policy must be an object');
  const retryDelay = retry === undefined ? Math.max(30_000, normalizedCooldown * 2) : retry.maxDelayMs;
  const normalizedRetryDelay = Number.isFinite(retryDelay) && retryDelay >= 1 ? Math.ceil(retryDelay) : retryDelay;
  // Older policies stored fractional milliseconds. Round numeric delays up.
  const recommendations = {
    ...stored,
    cooldownMs: { ...stored?.cooldownMs, value: normalizedCooldown },
    retryPolicy: {
      ...retry,
      maxRetries: retry === undefined ? 3 : retry.maxRetries,
      maxDelayMs: Math.min(MAX_RETRY_DELAY_MS, policyInteger(normalizedRetryDelay, 'retryPolicy.maxDelayMs', Number.MAX_SAFE_INTEGER)),
    },
  };
  policyInteger(recommendations.safeRequestBudget?.value, 'safeRequestBudget', Number.MAX_SAFE_INTEGER);
  policyInteger(recommendations?.maxInFlightRequests?.value, 'maxInFlightRequests', MAX_RECOMMENDED_CONCURRENCY);
  const leadingModel = exportJson.leadingModel ?? 'generic';
  // Rebuild older illustrative exports in memory without rewriting saved records.
  const restoredExport = {
    ...exportJson,
    ...(exportJson.recommendations && { recommendations }),
    ...(leadingModel === 'generic' && {
      simulationExample: POLICY_EXAMPLE,
      tiedModels: [],
      ...(exportJson.modelGuidance && { modelGuidance: getModelSpecificGuidance('generic', null, false) }),
    }),
  };
  return {
    ...saved,
    recommendations,
    exportJson: restoredExport,
    markdownReport: generateMarkdownReport({
      profile: { name: exportJson.apiName },
      exportJson: { ...restoredExport, recommendations, leadingModel, modelGuidance: restoredExport.modelGuidance ?? [] },
      isAmbiguous: Boolean(exportJson.isAmbiguous),
    }),
    leadingModel,
    isAmbiguous: Boolean(exportJson.isAmbiguous),
    modelGuidance: restoredExport.modelGuidance ?? [],
    clientCodeSnippet: generateClientCodeSnippet(recommendations),
    safeEffectiveLimit: recommendations.safeRequestBudget?.value,
    suggestedIntervalMs: recommendations.suggestedIntervalMs?.value,
    cooldownMs: recommendations.cooldownMs?.value,
    maxInFlight: recommendations.maxInFlightRequests?.value,
  };
}

function getModelSpecificGuidance(modelName, parameters, isAmbiguous) {
  const guidance = [];

  if (isAmbiguous) {
    guidance.push({
      type: 'ambiguity_warning',
      title: 'Ambiguous Candidate Models',
      text: 'Multiple model configurations fit the observed data. Pacing considers the tied candidates; model-specific guidance remains hypothetical.',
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
    case 'token-bucket': {
      const tbCapacity = Number.isFinite(parameters?.capacity) && parameters.capacity > 0 ? parameters.capacity : 'capacity';
      const tbRefill = Number.isFinite(parameters?.refillRatePerSecond) && parameters.refillRatePerSecond > 0 ? parameters.refillRatePerSecond : 1;
      guidance.push({
        type: 'algorithm_mechanics',
        title: 'Token Bucket Burst vs Refill',
        text: `Supports bursts up to ${tbCapacity} tokens, but continuous traffic must stay under ${tbRefill} requests/sec. Pace steady requests to match the refill rate.`,
      });
      break;
    }
    case 'leaky-bucket': {
      const lbLeak = Number.isFinite(parameters?.leakRatePerSecond) && parameters.leakRatePerSecond > 0 ? parameters.leakRatePerSecond : 1;
      guidance.push({
        type: 'algorithm_mechanics',
        title: 'Leaky Bucket Queue Discipline',
        text: `Requests are processed at a steady service rate (${lbLeak} req/sec). Bursts fill the FIFO queue; if incoming traffic exceeds leak rate, overflow occurs immediately. Implement client-side queue backpressure.`,
      });
      break;
    }
    default:
      guidance.push({
        type: 'algorithm_mechanics',
        title: 'Generic Conservative Policy',
        text: 'No limiter was inferred. Test the suggested pacing before relying on it.',
      });
  }

  return guidance;
}

// Encode punctuation as character references so Markdown renders it literally.
function markdownText(value) {
  return String(value).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
    .replace(/[!-/:-@[-`{-~]/g, char => `&#${char.charCodeAt(0)};`);
}

function generateMarkdownReport({ profile, exportJson, isAmbiguous }) {
  const rec = exportJson.recommendations;
  const example = exportJson.simulationExample;
  const evidence = example
    ? `**No inferred model.** Illustrative simulation only. Fixed window of ${example.parameters.limit} requests per ${example.parameters.windowMs} ms, ${example.workload.count} requests total.`
    : `**Inferred Leading Model:** \`${exportJson.leadingModel}\`\n**Ambiguity Status:** ${isAmbiguous ? '⚠️ Multiple Plausible Models' : '✅ Unique Leading Model'}`;
  return `# LimitScope Client Policy Advisory Report

**API Profile:** ${markdownText(profile.name ?? 'Registered API')}
${exportJson.generatedAt ? `**Generated:** ${exportJson.generatedAt}\n` : ''}${evidence}

## 1. Pacing & Concurrency Recommendations

| Parameter | Recommended Value | Tag |
|---|---|---|
| **Safe Request Budget** | ${rec.safeRequestBudget.value} (${rec.safeRequestBudget.unit}) | *${rec.safeRequestBudget.tag}* |
| **Suggested Request Interval** | ${rec.suggestedIntervalMs.value} ms | *${rec.suggestedIntervalMs.tag}* |
| **Cooldown / Base Backoff** | ${rec.cooldownMs.value} ms | *${rec.cooldownMs.tag}* |
| **Max In-Flight Concurrency** | ${rec.maxInFlightRequests.value} active requests | *${rec.maxInFlightRequests.tag}* |
| **Client Queue Capacity** | ${rec.backpressureQueueSize?.value ?? 'Unavailable'} requests | *${rec.backpressureQueueSize?.tag ?? 'Unavailable'}* |

## 2. Algorithm-Specific Insights
${exportJson.modelGuidance.map((g) => `### ${g.title}\n${g.text}`).join('\n\n')}

## 3. Recommended Client Architecture
- Implement an in-memory token-leaky queue or token bucket in the client application.
- Enforce the suggested interval (${rec.suggestedIntervalMs.value}ms) between outbound requests.
- On HTTP 429 or exhausted quota, trigger a pause of at least ${rec.cooldownMs.value}ms before resuming with jittered backoff.
- Re-run LimitScope inference if response headers report changed window or limit values.
`;
}

function policyInteger(value, name, max = MAX_POLICY_DELAY_MS, min = 1) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`Policy ${name} must be an integer from ${min} through ${max}`);
  }
  return value;
}

function generateClientCodeSnippet(recommendations) {
  const interval = policyInteger(recommendations?.suggestedIntervalMs?.value, 'suggestedIntervalMs');
  const cooldown = policyInteger(recommendations?.cooldownMs?.value, 'cooldownMs', MAX_POLICY_DELAY_MS, 0);
  const queueLimit = policyInteger(recommendations?.backpressureQueueSize?.value, 'backpressureQueueSize', MAX_RECOMMENDED_QUEUE_SIZE);
  const maxDelayMs = policyInteger(recommendations?.retryPolicy?.maxDelayMs, 'retryPolicy.maxDelayMs', MAX_RETRY_DELAY_MS);
  const maxRetries = policyInteger(recommendations?.retryPolicy?.maxRetries, 'retryPolicy.maxRetries', 3, 0);

  return `// LimitScope pacing example. Verify the policy against your provider's rules.
// Requests are serialized; automatic retries are limited to GET and HEAD.
// A cooldown beyond the configured retry limit halts this instance. Review the provider limit before creating a new client.
export class RateLimitedApiClient {
  constructor({ baseUrl = '', fetchFn = fetch } = {}) {
    this.baseUrl = baseUrl;
    this.fetchFn = fetchFn;
    this.intervalMs = ${interval};
    this.cooldownMs = ${cooldown};
    this.maxDelayMs = ${maxDelayMs};
    this.maxRetries = ${maxRetries};
    this.queueLimit = ${queueLimit};
    this.queue = [];
    this.active = false;
    this.halted = false;
    this.haltReason = null;
    this.timer = null;
    this.nextStart = 0;
  }

  request(path, options = {}) {
    if (this.halted) return Promise.reject(new Error(this.haltReason));
    if (this.queue.length + Number(this.active) >= this.queueLimit) {
      return Promise.reject(new Error('Request queue is full'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ path, options: options ?? {}, resolve, reject, retries: 0 });
      this._pump();
    });
  }

  destroy() {
    this.halted = true;
    this.haltReason = 'Client destroyed';
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const pending of this.queue.splice(0)) {
      pending.reject(new Error('Client destroyed'));
    }
  }

  _retryAfterMs(value) {
    if (!value) return 0;
    const seconds = Number(value);
    if (seconds === Infinity) return null;
    if (Number.isFinite(seconds) && seconds >= 0) {
      const delay = seconds * 1000;
      return Number.isFinite(delay) && delay <= 86400000 ? delay : null;
    }
    const date = Date.parse(value);
    if (!Number.isFinite(date)) return 0;
    const delay = Math.max(0, date - Date.now());
    return delay <= 86400000 ? delay : null;
  }

  _pump() {
    if (this.halted || this.active || this.timer || this.queue.length === 0) return;
    const delay = Math.max(0, this.nextStart - Date.now());
    if (delay > 0) {
      this.timer = setTimeout(() => { this.timer = null; this._pump(); }, Math.min(delay, 2147483647));
      return;
    }
    const item = this.queue.shift();
    this.active = true;
    this.nextStart = Date.now() + this.intervalMs;
    Promise.resolve().then(() => (0, this.fetchFn)(this.baseUrl + item.path, item.options))
      .then((response) => {
        if (!this.halted && response?.status === 429) {
          const retryAfter = this._retryAfterMs(response.headers?.get?.('retry-after'));
          const delayFloor = Math.max(this.cooldownMs, retryAfter ?? 0);
          if (retryAfter === null || delayFloor > this.maxDelayMs) {
            this.halted = true;
            this.haltReason = 'Retry-After or policy cooldown exceeds the retry delay limit. Client halted.';
            item.resolve(response);
            for (const pending of this.queue.splice(0)) pending.reject(new Error(this.haltReason));
            return;
          }
          const jitter = Math.random() * this.cooldownMs * (2 ** item.retries);
          const retryDelay = Math.min(this.maxDelayMs, delayFloor + jitter);
          this.nextStart = Math.max(this.nextStart, Date.now() + retryDelay);
          const method = (item.options.method ?? 'GET').toUpperCase();
          if ((method === 'GET' || method === 'HEAD') && item.retries < this.maxRetries) {
            item.retries += 1;
            this.queue.unshift(item);
            return;
          }
        }
        item.resolve(response);
      })
      .catch(item.reject)
      .finally(() => { this.active = false; this._pump(); });
  }
}
`;
}
