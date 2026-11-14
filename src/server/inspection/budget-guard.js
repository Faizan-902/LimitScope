import { ApiError } from '../errors.js';

export const OUTBOUND_BUDGETS = Object.freeze({
  singleInspection: 1,
  maxObservationRun: 25,
  profilePerHour: 30,
  profilePerDay: 100,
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
export async function reserveOutboundBudget(repository, { profileId, host, count = 1, now = new Date() }) {
  if (!profileId || !host) {
    throw new ApiError(400, 'INVALID_BUDGET_SCOPE', 'Profile ID and Host are required to reserve budget');
  }

  const hourStart = getHourWindowStart(now);
  const dayStart = getDayWindowStart(now);
  const normalizedHost = host.toLowerCase().trim();

  const checks = [
    // 1. Profile limits
    { scopeType: 'profile', scopeKey: profileId, windowType: 'hour', windowStart: hourStart, limit: OUTBOUND_BUDGETS.profilePerHour },
    { scopeType: 'profile', scopeKey: profileId, windowType: 'day', windowStart: dayStart, limit: OUTBOUND_BUDGETS.profilePerDay },
    // 2. Host limits (normalized)
    { scopeType: 'host', scopeKey: normalizedHost, windowType: 'hour', windowStart: hourStart, limit: OUTBOUND_BUDGETS.hostPerHour },
    { scopeType: 'host', scopeKey: normalizedHost, windowType: 'day', windowStart: dayStart, limit: OUTBOUND_BUDGETS.hostPerDay },
    // 3. Global limits
    { scopeType: 'global', scopeKey: 'global', windowType: 'hour', windowStart: hourStart, limit: OUTBOUND_BUDGETS.globalPerHour },
    { scopeType: 'global', scopeKey: 'global', windowType: 'day', windowStart: dayStart, limit: OUTBOUND_BUDGETS.globalPerDay },
  ];

  if (repository.checkAndReserveBudgetBatch) {
    const batchResult = await repository.checkAndReserveBudgetBatch(checks, count);
    if (!batchResult.allowed) {
      const check = batchResult.failedCheck;
      const scopeLabel = check.scopeType === 'profile'
        ? 'this API profile'
        : check.scopeType === 'host'
          ? `target host ${check.scopeKey}`
          : 'the application overall';
      throw new ApiError(429, 'OUTBOUND_BUDGET_EXHAUSTED',
        `Outbound request quota exhausted for ${scopeLabel} (${batchResult.current}/${check.limit} in current ${check.windowType}). Retry in the next window.`);
    }
  } else {
    // Fallback for repositories without batch support
    for (const check of checks) {
      const reservation = await repository.checkAndReserveBudget({
        scopeType: check.scopeType,
        scopeKey: check.scopeKey,
        windowType: check.windowType,
        windowStart: check.windowStart,
        limit: check.limit,
        increment: count,
      });

      if (!reservation.allowed) {
        const scopeLabel = check.scopeType === 'profile'
          ? 'this API profile'
          : check.scopeType === 'host'
            ? `target host ${check.scopeKey}`
            : 'the application overall';
        throw new ApiError(429, 'OUTBOUND_BUDGET_EXHAUSTED',
          `Outbound request quota exhausted for ${scopeLabel} (${reservation.current}/${check.limit} in current ${check.windowType}). Retry in the next window.`);
      }
    }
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
export async function acquireOutboundSlot({ isObservationRun = false, timeoutMs = 15000, repository = null, ttlMs = 30000 } = {}) {
  const needsWait = () => (
    activeOutboundJobs >= MAX_GLOBAL_CONCURRENCY ||
    (isObservationRun && activeObservationRuns >= MAX_OBSERVATION_RUNS)
  );

  if (needsWait()) {
    if (queuedJobs >= MAX_QUEUE_SIZE) {
      throw new ApiError(429, 'CONCURRENCY_LIMIT_EXCEEDED', 'Outbound request queue is full (maximum 2 jobs pending). Please try again shortly.');
    }
    queuedJobs += 1;
    const startTime = Date.now();

    try {
      await new Promise((resolve, reject) => {
        const interval = setInterval(() => {
          if (!needsWait()) {
            clearInterval(interval);
            resolve();
          } else if (Date.now() - startTime >= timeoutMs) {
            clearInterval(interval);
            reject(new ApiError(429, 'QUEUE_TIMEOUT', 'Timed out waiting for available outbound execution slot.'));
          }
        }, 100);
      });
    } finally {
      queuedJobs = Math.max(0, queuedJobs - 1);
    }
  }

  // Durable distributed lease coordination across serverless function instances
  const durableLeases = [];
  if (repository?.acquireConcurrencyLease) {
    const globalLease = await repository.acquireConcurrencyLease({ leaseKey: 'global_outbound', ttlMs });
    if (!globalLease.allowed) {
      throw new ApiError(429, 'CONCURRENCY_LIMIT_EXCEEDED', 'Outbound inspection is currently in progress on another serverless instance. Global outbound concurrency is 1.');
    }
    durableLeases.push('global_outbound');

    if (isObservationRun) {
      const obsLease = await repository.acquireConcurrencyLease({ leaseKey: 'observation_run', ttlMs });
      if (!obsLease.allowed) {
        await repository.releaseConcurrencyLease({ leaseKey: 'global_outbound' }).catch(() => {});
        throw new ApiError(429, 'CONCURRENCY_LIMIT_EXCEEDED', 'A controlled observation run is already in progress on another serverless instance. Maximum active observation runs is 1.');
      }
      durableLeases.push('observation_run');
    }
  }

  activeOutboundJobs += 1;
  if (isObservationRun) {
    activeObservationRuns += 1;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    activeOutboundJobs = Math.max(0, activeOutboundJobs - 1);
    if (isObservationRun) {
      activeObservationRuns = Math.max(0, activeObservationRuns - 1);
    }
    if (repository?.releaseConcurrencyLease) {
      for (const leaseKey of durableLeases) {
        await repository.releaseConcurrencyLease({ leaseKey }).catch(() => {});
      }
    }
  };
}

// Backward compatible alias
export const acquireObservationSlot = () => acquireOutboundSlot({ isObservationRun: true });
