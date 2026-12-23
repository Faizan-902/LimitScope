import { randomUUID } from 'node:crypto';

export async function recordAudit(repository, { action, userId = null, ipAddress = null, details = {} }) {
  if (typeof repository?.recordAuditEvent !== 'function') return;
  try {
    await repository.recordAuditEvent({ id: randomUUID(), userId, action, details, ipAddress });
  } catch {
    // Keep audit failures visible without putting request data in logs.
    process.stderr.write('Audit event write failed\n');
  }
}
