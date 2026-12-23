import { ApiError } from '../errors.js';

export const OUTBOUND_BUDGETS = Object.freeze({
  singleInspection: 1,
  maxObservationRun: 25,
  profilePerHour: 30,
  profilePerDay: 100,
  userPerHour: 30,
  userPerDay: 100,
  hostPerHour: 30,
  hostPerDay: 100,
  globalPerHour: 60,
  globalPerDay: 200,
});

let activeOutboundJobs = 0;
let activeObservationRuns = 0;
let queuedJobs = 0;
const MAX_GLOBAL_CONCURRENCY = 1;
const MAX_OBSERVATION_RUNS = 1;
const MAX_QUEUE_SIZE = 2;

export function getOutboundConcurrencyState() {
  return {
    activeOutboundJobs,
    activeObservationRuns,
    queuedJobs,
  };
}

export function resetOutboundConcurrencyState() {
  activeOutboundJobs = 0;
  activeObservationRuns = 0;
  queuedJobs = 0;
}

export function getHourWindowStart(now = new Date()) {
  const timestamp = Math.floor(now.getTime() / (60 * 60 * 1000)) * (60 * 60 * 1000);
  return new Date(timestamp);
}

export function getDayWindowStart(now = new Date()) {
  const timestamp = Math.floor(now.getTime() / (24 * 60 * 60 * 1000)) * (24 * 60 * 60 * 1000);
  return new Date(timestamp);
}

/**
 * Atomically checks and reserves budget for an outbound inspection operation.
 * Fails closed if any quota is exhausted or if the database is unavailable.
 */
export async function reserveOutboundBudget(repository, { profileId, userId, host, count = 1, now = new Date() }) {
  if (![profileId, userId, host].every((value) => typeof value === 'string' && value.trim())) {
    throw new ApiError(400, 'INVALID_BUDGET_SCOPE', 'Profile, account, and host are required to reserve outbound budget');
  }
  if (!Number.isSafeInteger(count) || count < 1 || count > OUTBOUND_BUDGETS.maxObservationRun) {
    throw new ApiError(422, 'INVALID_BUDGET_COUNT', `Outbound reservation count must be an integer from 1 through ${OUTBOUND_BUDGETS.maxObservationRun}`);
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new ApiError(422, 'INVALID_BUDGET_TIME', 'Outbound reservation time must be a valid Date');
  }
  if (typeof repository?.checkAndReserveBudgetBatch !== 'function') {
    throw new ApiError(503, 'BUDGET_STORE_UNAVAILABLE', 'Atomic outbound budget reservation is unavailable');
  }

  const hourStart = getHourWindowStart(now);
  const dayStart = getDayWindowStart(now);
  const normalizedHost = host.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalizedHost) throw new ApiError(400, 'INVALID_BUDGET_SCOPE', 'A valid host is required to reserve budget');

  const checks = [
    // 1. Profile limits
    { scopeType: 'profile', scopeKey: profileId, windowType: 'hour', windowStart: hourStart, limit: OUTBOUND_BUDGETS.profilePerHour },
    { scopeType: 'profile', scopeKey: profileId, windowType: 'day', windowStart: dayStart, limit: OUTBOUND_BUDGETS.profilePerDay },
    { scopeType: 'user', scopeKey: userId, windowType: 'hour', windowStart: hourStart, limit: OUTBOUND_BUDGETS.userPerHour },
    { scopeType: 'user', scopeKey: userId, windowType: 'day', windowStart: dayStart, limit: OUTBOUND_BUDGETS.userPerDay },
    // 2. Host limits (normalized)
    { scopeType: 'host', scopeKey: normalizedHost, windowType: 'hour', windowStart: hourStart, limit: OUTBOUND_BUDGETS.hostPerHour },
    { scopeType: 'host', scopeKey: normalizedHost, windowType: 'day', windowStart: dayStart, limit: OUTBOUND_BUDGETS.hostPerDay },
    // 3. Global limits
    { scopeType: 'global', scopeKey: 'global', windowType: 'hour', windowStart: hourStart, limit: OUTBOUND_BUDGETS.globalPerHour },
    { scopeType: 'global', scopeKey: 'global', windowType: 'day', windowStart: dayStart, limit: OUTBOUND_BUDGETS.globalPerDay },
  ];

  const batchResult = await repository.checkAndReserveBudgetBatch(checks, count);
  if (!batchResult.allowed) {
    const check = batchResult.failedCheck;
    const scopeLabel = {
      profile: 'this API profile',
      user: 'this account',
      host: `target host ${check.scopeKey}`,
      global: 'the application overall',
    }[check.scopeType];
    throw new ApiError(429, 'OUTBOUND_BUDGET_EXHAUSTED',
      `Outbound request quota exhausted for ${scopeLabel} (${batchResult.current}/${check.limit} in current ${check.windowType}). Retry in the next window.`);
  }

  return { success: true, countReserved: count };
}

/**
 * Concurrency guard for all outbound network requests.
 * Enforces:
 * - Global outbound concurrency: 1
 * - Active observation runs: 1
 * - Pending queue: max 2 jobs
 * - Serverless-safe durable leases in PostgreSQL via repository
 */
export async function acquireOutboundSlot({ isObservationRun = false, timeoutMs = 15000, repository = null, ttlMs = 30000, signal } = {}) {
  signal?.throwIfAborted();
  const needsWait = () => (
    activeOutboundJobs >= MAX_GLOBAL_CONCURRENCY ||
    (isObservationRun && activeObservationRuns >= MAX_OBSERVATION_RUNS)
  );
  let localHeld = false;
  const claimLocal = () => {
    if (needsWait()) return false;
    activeOutboundJobs += 1;
    if (isObservationRun) activeObservationRuns += 1;
    localHeld = true;
    return true;
  };
  const releaseLocal = () => {
    if (!localHeld) return;
    localHeld = false;
    activeOutboundJobs = Math.max(0, activeOutboundJobs - 1);
    if (isObservationRun) activeObservationRuns = Math.max(0, activeObservationRuns - 1);
  };

  if (!claimLocal()) {
    if (queuedJobs >= MAX_QUEUE_SIZE) {
      throw new ApiError(429, 'CONCURRENCY_LIMIT_EXCEEDED', 'Outbound request queue is full (maximum 2 jobs pending). Please try again shortly.');
    }
    queuedJobs += 1;
    const startTime = Date.now();

    try {
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          clearInterval(interval);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => { cleanup(); reject(signal.reason); };
        const interval = setInterval(() => {
          if (claimLocal()) {
            cleanup();
            resolve();
          } else if (Date.now() - startTime >= timeoutMs) {
            cleanup();
            reject(new ApiError(429, 'QUEUE_TIMEOUT', 'Timed out waiting for available outbound execution slot.'));
          }
        }, 100);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    } finally {
      queuedJobs = Math.max(0, queuedJobs - 1);
    }
  }

  // Durable distributed lease coordination across serverless function instances
  const durableLeases = [];
  try {
    signal?.throwIfAborted();
    if (repository?.acquireConcurrencyLease) {
      const globalLease = await repository.acquireConcurrencyLease({ leaseKey: 'global_outbound', ttlMs });
      if (!globalLease.allowed) {
        throw new ApiError(429, 'CONCURRENCY_LIMIT_EXCEEDED', 'Outbound inspection is currently in progress on another serverless instance. Global outbound concurrency is 1.');
      }
      durableLeases.push({ leaseKey: 'global_outbound', ownerToken: globalLease.ownerToken });
      signal?.throwIfAborted();

      if (isObservationRun) {
        const obsLease = await repository.acquireConcurrencyLease({ leaseKey: 'observation_run', ttlMs });
        if (!obsLease.allowed) {
          throw new ApiError(429, 'CONCURRENCY_LIMIT_EXCEEDED', 'A controlled observation run is already in progress on another serverless instance. Maximum active observation runs is 1.');
        }
        durableLeases.push({ leaseKey: 'observation_run', ownerToken: obsLease.ownerToken });
        signal?.throwIfAborted();
      }
    }
  } catch (error) {
    try {
      if (repository?.releaseConcurrencyLease) {
        for (const lease of durableLeases.reverse()) {
          await repository.releaseConcurrencyLease(lease).catch(() => {});
        }
      }
    } finally {
      releaseLocal();
    }
    throw error;
  }

  let released = false;
  let leaseLost = false;
  let renewal = Promise.resolve();
  const renew = async () => {
    if (released || leaseLost) return false;
    for (const lease of durableLeases) {
      try {
        if (!await repository.renewConcurrencyLease({ ...lease, ttlMs })) {
          leaseLost = true;
          return false;
        }
      } catch {
        leaseLost = true;
        return false;
      }
    }
    return true;
  };
  const timer = durableLeases.length ? setInterval(() => { renewal = renewal.then(renew); }, Math.max(10, Math.floor(ttlMs / 3))) : null;
  timer?.unref?.();
  const release = async () => {
    if (released) return;
    released = true;
    if (timer) clearInterval(timer);
    try {
      await renewal;
      if (repository?.releaseConcurrencyLease) {
        for (const lease of durableLeases) {
          await repository.releaseConcurrencyLease(lease).catch(() => {});
        }
      }
    } finally {
      releaseLocal();
    }
  };
  release.assertValid = async () => {
    await renewal;
    if (leaseLost || !await renew()) throw new ApiError(503, 'INSPECTION_LEASE_LOST', 'Inspection lease could not be renewed');
  };
  return release;
}

// Backward compatible alias
export const acquireObservationSlot = () => acquireOutboundSlot({ isObservationRun: true });
