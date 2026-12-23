const DAY_MS = 24 * 60 * 60 * 1000;
const AUDIT_EVENT_RETENTION_CAP = 100_000;
const AUDIT_ORDER = [{ createdAt: 'desc' }, { id: 'desc' }];

export const RETENTION_AGES = Object.freeze({
  verificationToken: 7 * DAY_MS,
  passwordResetToken: 7 * DAY_MS,
  session: 30 * DAY_MS,
  requestBudget: 2 * DAY_MS,
  auditEvent: 90 * DAY_MS,
});

function expiryFilters(now) {
  const cutoff = (ageMs) => new Date(now.getTime() - ageMs);
  return {
    verificationToken: { expiresAt: { lt: cutoff(RETENTION_AGES.verificationToken) } },
    passwordResetToken: { expiresAt: { lt: cutoff(RETENTION_AGES.passwordResetToken) } },
    session: { OR: [
      { expiresAt: { lt: cutoff(RETENTION_AGES.session) } },
      { revokedAt: { lt: cutoff(RETENTION_AGES.session) } },
    ] },
    requestBudget: {
      scopeType: { not: 'concurrency_lease' },
      windowStart: { lt: cutoff(RETENTION_AGES.requestBudget) },
    },
    auditEvent: { createdAt: { lt: cutoff(RETENTION_AGES.auditEvent) } },
  };
}

export async function pruneExpiredRecords(prisma, {
  now = new Date(), apply = false, batchSize = 500, maxBatches = 20, maxAuditEvents = AUDIT_EVENT_RETENTION_CAP,
} = {}) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError('now must be a valid Date');
  if (typeof apply !== 'boolean') throw new TypeError('apply must be a boolean');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new TypeError('batchSize must be 1 through 1000');
  if (!Number.isSafeInteger(maxBatches) || maxBatches < 1 || maxBatches > 100) throw new TypeError('maxBatches must be 1 through 100');
  if (!Number.isSafeInteger(maxAuditEvents) || maxAuditEvents < 1 || maxAuditEvents > AUDIT_EVENT_RETENTION_CAP) {
    throw new TypeError(`maxAuditEvents must be 1 through ${AUDIT_EVENT_RETENTION_CAP}`);
  }

  const filters = expiryFilters(now);
  const lastRetained = await prisma.auditEvent.findFirst({
    select: { id: true, createdAt: true }, orderBy: AUDIT_ORDER, skip: maxAuditEvents - 1,
  });
  if (lastRetained) filters.auditEvent = { OR: [
    filters.auditEvent,
    { createdAt: { lt: lastRetained.createdAt } },
    { createdAt: lastRetained.createdAt, id: { lt: lastRetained.id } },
  ] };
  const result = { applied: apply, eligible: {}, deleted: {}, remaining: {} };
  for (const [model, where] of Object.entries(filters)) {
    result.eligible[model] = await prisma[model].count({ where });
    result.deleted[model] = 0;
    if (apply) {
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const orderBy = model === 'auditEvent' ? [{ createdAt: 'asc' }, { id: 'asc' }] : { id: 'asc' };
        const rows = await prisma[model].findMany({ where, select: { id: true }, orderBy, take: batchSize });
        if (rows.length === 0) break;
        const removed = await prisma[model].deleteMany({ where: { AND: [where, { id: { in: rows.map((row) => row.id) } }] } });
        result.deleted[model] += removed.count;
        if (rows.length < batchSize) break;
      }
    }
    result.remaining[model] = apply ? await prisma[model].count({ where }) : result.eligible[model];
  }
  return result;
}
