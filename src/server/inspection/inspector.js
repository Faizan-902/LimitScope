import { safeHeader } from '../evidence.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { secureFetch, validateTargetUrl } from './network-guard.js';
import { reserveOutboundBudget, acquireOutboundSlot, OUTBOUND_BUDGETS } from './budget-guard.js';
import { ApiError } from '../errors.js';

// The Vercel entrypoint has a 300-second limit. Leave room for setup and persistence.
const HOSTED_FUNCTION_MS = 300_000;
const HOSTED_RESERVE_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_OBSERVATION_INTERVAL_MS = 60_000;
export const OBSERVATION_COMPLETE_REASON = 'Completed planned observation schedule';
export const OBSERVATION_SOCKET_TIMEOUT_MS = OUTBOUND_BUDGETS.maxObservationRun * FETCH_TIMEOUT_MS
  + (OUTBOUND_BUDGETS.maxObservationRun - 1) * MAX_OBSERVATION_INTERVAL_MS + HOSTED_RESERVE_MS;

function isHostedInspection(accessMode) {
  return accessMode === 'hosted' || process.env.LIMITSCOPE_ACCESS_MODE === 'hosted' || process.env.VERCEL === '1';
}

function checkOutboundInspectionEnabled(isHosted) {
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
const MAX_SAFE_DELAY_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

function unsignedInteger(value, { positive = false, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= max && (!positive || parsed > 0) ? parsed : null;
}

function retryAfterSeconds(value) {
  const numeric = unsignedInteger(value, { max: MAX_SAFE_DELAY_SECONDS });
  if (numeric !== null) return numeric;
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return null;
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return null;
  const delay = Math.max(0, Math.ceil((date - Date.now()) / 1000));
  return delay <= MAX_SAFE_DELAY_SECONDS ? delay : null;
}

function resetDelaySeconds(value, legacyTimestamp) {
  const parsed = unsignedInteger(value);
  if (parsed === null) return null;
  let delay = parsed;
  // X-RateLimit-Reset has no uniform format; recognize plausible Unix seconds or milliseconds.
  if (legacyTimestamp && parsed >= 1_000_000_000_000 && parsed <= 4_000_000_000_000) {
    delay = Math.max(0, Math.ceil((parsed - Date.now()) / 1000));
  } else if (legacyTimestamp && parsed >= 1_000_000_000 && parsed <= 4_000_000_000) {
    delay = Math.max(0, Math.ceil(parsed - Date.now() / 1000));
  }
  return delay <= MAX_SAFE_DELAY_SECONDS ? delay : null;
}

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
      const stringVal = safeHeader(val);
      if (stringVal === null) continue;
      extracted[lowerKey] = stringVal;

      if (lowerKey === 'ratelimit-limit' || lowerKey === 'x-ratelimit-limit') {
        const num = unsignedInteger(stringVal, { positive: true });
        if (num !== null) normalized.limit = num;
      } else if (lowerKey === 'ratelimit-remaining' || lowerKey === 'x-ratelimit-remaining') {
        const num = unsignedInteger(stringVal);
        if (num !== null) normalized.remaining = num;
      } else if (lowerKey === 'ratelimit-reset' || lowerKey === 'x-ratelimit-reset') {
        const delay = resetDelaySeconds(stringVal, lowerKey === 'x-ratelimit-reset');
        if (delay !== null) normalized.resetSeconds = delay;
      } else if (lowerKey === 'retry-after') {
        const delay = retryAfterSeconds(stringVal);
        if (delay !== null) normalized.retryAfterSeconds = delay;
      } else if (lowerKey === 'ratelimit-policy') {
        normalized.policy = stringVal;
      }
    }
  }

  return { rateLimitHeaders: extracted, extractedLimits: normalized };
}

export async function performOneShotInspection(repository, { profileId, userId, targetUrl, authAck, accessMode }) {
  checkOutboundInspectionEnabled(isHostedInspection(accessMode));

  if (authAck !== true) {
    throw new ApiError(400, 'AUTHORIZATION_ACK_REQUIRED', 'Operator authorization acknowledgement is required before inspecting an API');
  }

  const { hostname } = validateTargetUrl(targetUrl);
  // Acquire the slot before charging quota so rejected/queued-out jobs do not
  // consume a budget for requests that never start.
  const releaseSlot = await acquireOutboundSlot({ isObservationRun: false, repository });

  try {
    await reserveOutboundBudget(repository, { profileId, userId, host: hostname, count: 1 });
    // Perform secured request
    await releaseSlot.assertValid?.();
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
        'content-type': safeHeader(response.headers['content-type']),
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
  userId,
  targetUrl,
  authAck,
  requestCount = 5,
  interArrivalMs = 2000,
  signal,
  accessMode = process.env.LIMITSCOPE_ACCESS_MODE,
}, { fetchTarget = secureFetch, reserveBudget = reserveOutboundBudget, acquireSlot = acquireOutboundSlot, wait = (ms, signal) => delay(ms, undefined, { signal }), now = Date.now } = {}) {
  const invocationStart = now();
  const hosted = isHostedInspection(accessMode);
  checkOutboundInspectionEnabled(hosted);
  signal?.throwIfAborted();

  if (authAck !== true) {
    throw new ApiError(400, 'AUTHORIZATION_ACK_REQUIRED', 'Operator authorization acknowledgement is required before observation run');
  }

  if (!Number.isSafeInteger(requestCount) || requestCount < 2 || requestCount > OUTBOUND_BUDGETS.maxObservationRun) {
    throw new ApiError(422, 'INVALID_OBSERVATION_COUNT', `requestCount must be an integer from 2 through ${OUTBOUND_BUDGETS.maxObservationRun}`);
  }
  if (!Number.isSafeInteger(interArrivalMs) || interArrivalMs < 2000 || interArrivalMs > MAX_OBSERVATION_INTERVAL_MS) {
    throw new ApiError(422, 'INVALID_OBSERVATION_INTERVAL', 'interArrivalMs must be an integer from 2000 through 60000');
  }
  const count = requestCount;
  const interval = interArrivalMs;

  const deadline = hosted ? invocationStart + HOSTED_FUNCTION_MS - HOSTED_RESERVE_MS : Infinity;
  if (hosted && count * FETCH_TIMEOUT_MS + (count - 1) * interval > deadline - invocationStart) {
    throw new ApiError(422, 'OBSERVATION_SCHEDULE_TOO_LONG',
      'Observation schedule exceeds the hosted execution budget; reduce requestCount or interArrivalMs');
  }

  const { hostname } = validateTargetUrl(targetUrl);
  // Acquire the slot before charging quota so denied jobs leave counters alone.
  const releaseSlot = await acquireSlot({ isObservationRun: true, repository, signal });

  const observations = [];
  const records = [];
  let stopReason = null;

  try {
    signal?.throwIfAborted();
    await reserveBudget(repository, { profileId, userId, host: hostname, count });
    let startVirtualTime = null;
    for (let index = 0; index < count; index += 1) {
      signal?.throwIfAborted();
      if (hosted && now() + (index > 0 ? interval : 0) + FETCH_TIMEOUT_MS > deadline) {
        stopReason = 'Hosted execution deadline approaching; observation run stopped';
        break;
      }
      if (index > 0) {
        await wait(interval, signal);
      }
      signal?.throwIfAborted();

      try {
        await releaseSlot.assertValid?.();
      } catch (error) {
        if (observations.length === 0) throw error;
        stopReason = 'Inspection lease lost; observation run stopped';
        break;
      }
      signal?.throwIfAborted();
      const reqStart = now();
      if (hosted && reqStart + FETCH_TIMEOUT_MS > deadline) {
        stopReason = 'Hosted execution deadline approaching; observation run stopped';
        break;
      }
      if (startVirtualTime === null) startVirtualTime = reqStart;
      let res;
      try {
        res = await fetchTarget(targetUrl, { method: 'GET', timeoutMs: FETCH_TIMEOUT_MS, signal });
      } catch (err) {
        signal?.throwIfAborted();
        if (err instanceof ApiError && ['SSRF_BLOCKED_IP', 'SSRF_BLOCKED_HOST'].includes(err.code)) throw err;
        stopReason = 'Outbound inspection request failed; observation run stopped';
        break;
      }
      signal?.throwIfAborted();

      const { rateLimitHeaders, extractedLimits } = extractRateLimitHeaders(res.headers);
      if (!((res.statusCode >= 200 && res.statusCode < 300) || res.statusCode === 429)) {
        stopReason = `Indeterminate response (HTTP ${res.statusCode}); observation run stopped`;
        break;
      }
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
    }
  } finally {
    await releaseSlot();
  }

  signal?.throwIfAborted();
  if (observations.length === 0) {
    return { id: null, profileId, observationCount: 0, stopReason, trace: null, records, createdAt: null };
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
    stopReason: stopReason ?? OBSERVATION_COMPLETE_REASON,
    trace,
    records,
    createdAt: savedImport.created_at,
  };
}
