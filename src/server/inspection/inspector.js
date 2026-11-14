import { randomUUID } from 'node:crypto';
import { secureFetch, validateTargetUrl } from './network-guard.js';
import { reserveOutboundBudget, acquireOutboundSlot, OUTBOUND_BUDGETS } from './budget-guard.js';
import { ApiError } from '../errors.js';

function checkOutboundInspectionEnabled() {
  const isHosted = process.env.LIMITSCOPE_ACCESS_MODE === 'hosted';
  if (isHosted && process.env.ENABLE_HOSTED_ACTIVE_INSPECTION !== 'true') {
    throw new ApiError(403, 'HOSTED_ACTIVE_INSPECTION_DISABLED',
      'Active outbound inspection is disabled by default in hosted environments. Set ENABLE_HOSTED_ACTIVE_INSPECTION=true to enable authorized inspection, or use manual CSV/JSON observation import.');
  }
  if (process.env.ENABLE_OUTBOUND_INSPECTION !== 'true') {
    throw new ApiError(403, 'OUTBOUND_INSPECTION_DISABLED',
      'Active outbound inspection is disabled by default. Set ENABLE_OUTBOUND_INSPECTION=true to enable authorized inspection, or use manual CSV/JSON observation import.');
  }
}

const ALLOWED_HEADERS = new Set([
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
  'retry-after',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
]);

export function extractRateLimitHeaders(rawHeaders) {
  const extracted = {};
  const normalized = {
    limit: null,
    remaining: null,
    resetSeconds: null,
    retryAfterSeconds: null,
    policy: null,
  };

  for (const [key, val] of Object.entries(rawHeaders ?? {})) {
    const lowerKey = key.toLowerCase();
    if (ALLOWED_HEADERS.has(lowerKey)) {
      const stringVal = Array.isArray(val) ? val.join(', ') : String(val);
      extracted[lowerKey] = stringVal;

      if (lowerKey === 'ratelimit-limit' || lowerKey === 'x-ratelimit-limit') {
        const num = Number(stringVal);
        if (Number.isFinite(num)) normalized.limit = num;
      } else if (lowerKey === 'ratelimit-remaining' || lowerKey === 'x-ratelimit-remaining') {
        const num = Number(stringVal);
        if (Number.isFinite(num)) normalized.remaining = num;
      } else if (lowerKey === 'ratelimit-reset' || lowerKey === 'x-ratelimit-reset') {
        const num = Number(stringVal);
        if (Number.isFinite(num)) {
          // If reset is a large timestamp (epoch seconds/ms), convert to delta or record
          normalized.resetSeconds = num > 1_000_000 ? Math.max(0, Math.ceil(num > 10_000_000_000 ? (num - Date.now()) / 1000 : num - (Date.now() / 1000))) : num;
        }
      } else if (lowerKey === 'retry-after') {
        const num = Number(stringVal);
        if (Number.isFinite(num)) {
          normalized.retryAfterSeconds = num;
        }
      } else if (lowerKey === 'ratelimit-policy') {
        normalized.policy = stringVal;
      }
    }
  }

  return { rateLimitHeaders: extracted, extractedLimits: normalized };
}

export async function performOneShotInspection(repository, { profileId, userId, targetUrl, authAck }) {
  checkOutboundInspectionEnabled();

  if (!authAck) {
    throw new ApiError(400, 'AUTHORIZATION_ACK_REQUIRED', 'Operator authorization acknowledgement is required before inspecting an API');
  }

  const { hostname } = validateTargetUrl(targetUrl);
  // 1. Reserve 1 request budget
  await reserveOutboundBudget(repository, { profileId, host: hostname, count: 1 });

  // 2. Acquire outbound concurrency slot (max 1 globally)
  const releaseSlot = await acquireOutboundSlot({ isObservationRun: false, repository });

  try {
    // 3. Perform secured request
    const response = await secureFetch(targetUrl, { method: 'GET', timeoutMs: 5000 });
    const { rateLimitHeaders, extractedLimits } = extractRateLimitHeaders(response.headers);

    // 4. Persist inspection snapshot
    const snapshotId = randomUUID();
    const snapshot = await repository.createInspectionSnapshot({
      id: snapshotId,
      profileId,
      userId: userId ?? null,
      targetUrl,
      httpStatus: response.statusCode,
      durationMs: response.durationMs,
      rateLimitHeaders,
      rawHeaders: {
        'content-type': response.headers['content-type'] ?? null,
        date: response.headers['date'] ?? null,
      },
      extractedLimits,
    });

    return {
      id: snapshot.id,
      targetUrl,
      httpStatus: response.statusCode,
      durationMs: response.durationMs,
      rateLimitHeaders,
      extractedLimits,
      createdAt: snapshot.createdAt,
    };
  } finally {
    await releaseSlot();
  }
}

export async function performControlledObservationRun(repository, {
  profileId,
  userId: _userId,
  targetUrl,
  authAck,
  requestCount = 5,
  interArrivalMs = 2000,
}) {
  checkOutboundInspectionEnabled();

  if (!authAck) {
    throw new ApiError(400, 'AUTHORIZATION_ACK_REQUIRED', 'Operator authorization acknowledgement is required before observation run');
  }

  const count = Math.min(Math.max(2, Number(requestCount)), OUTBOUND_BUDGETS.maxObservationRun);
  const interval = Math.max(2000, Number(interArrivalMs)); // minimum 2 seconds inter-request interval

  const { hostname } = validateTargetUrl(targetUrl);
  // Reserve budget for the requested count
  await reserveOutboundBudget(repository, { profileId, host: hostname, count });

  // Acquire concurrency slot (max 1 active globally)
  const releaseSlot = await acquireOutboundSlot({ isObservationRun: true, repository });

  const observations = [];
  const records = [];
  let stopReason = null;
  const startVirtualTime = Date.now();

  try {
    for (let index = 0; index < count; index += 1) {
      if (index > 0) {
        await new Promise((r) => setTimeout(r, interval));
      }

      const reqStart = Date.now();
      let res;
      try {
        res = await secureFetch(targetUrl, { method: 'GET', timeoutMs: 5000 });
      } catch (err) {
        stopReason = `Error: ${err.message}`;
        break;
      }

      const { rateLimitHeaders, extractedLimits } = extractRateLimitHeaders(res.headers);
      const isAccepted = res.statusCode >= 200 && res.statusCode < 300;
      const relativeTimestampMs = reqStart - startVirtualTime;

      observations.push({
        requestId: `request-${String(index + 1).padStart(6, '0')}`,
        timestampMs: relativeTimestampMs,
        accepted: isAccepted,
      });

      records.push({
        requestId: `request-${String(index + 1).padStart(6, '0')}`,
        timestampMs: relativeTimestampMs,
        status: res.statusCode,
        accepted: isAccepted,
        headers: rateLimitHeaders,
        extractedLimits,
      });

      // Evaluate stop conditions
      if (res.statusCode === 429) {
        stopReason = 'HTTP 429 Too Many Requests received';
        break;
      }
      if (extractedLimits.remaining === 0) {
        stopReason = 'Reported rate-limit quota exhausted (remaining: 0)';
        break;
      }
      if (extractedLimits.retryAfterSeconds !== null) {
        stopReason = `Retry-After header present (${extractedLimits.retryAfterSeconds}s)`;
        break;
      }
      if (res.statusCode === 401 || res.statusCode === 403) {
        stopReason = `Authentication/authorization failure (HTTP ${res.statusCode})`;
        break;
      }
      if (res.statusCode >= 300 && res.statusCode < 400) {
        stopReason = `Unexpected redirect (HTTP ${res.statusCode})`;
        break;
      }
    }
  } finally {
    await releaseSlot();
  }

  const durationMs = observations.length > 0 ? observations.at(-1).timestampMs : 0;
  const trace = {
    schemaVersion: 1,
    metadata: {
      requestCount: observations.length,
      durationMs,
      seed: null,
      workload: {
        type: 'sequential',
        interArrivalMs: observations.slice(1).map((obs, i) => obs.timestampMs - observations[i].timestampMs),
      },
      noise: {
        enabled: false,
        rate: 0,
        seed: null,
        alteredObservations: 0,
      },
    },
    observations,
  };

  const importId = randomUUID();
  const savedImport = await repository.createObservationImport({
    id: importId,
    profileId,
    format: 'json',
    trace,
    records,
  });

  return {
    id: savedImport.id,
    profileId,
    observationCount: observations.length,
    stopReason: stopReason ?? 'Completed planned observation schedule',
    trace,
    records,
    createdAt: savedImport.created_at,
  };
}
