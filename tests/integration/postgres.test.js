import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { createPool } from '../../src/db/pool.js';
import { createRepositories } from '../../src/db/repositories.js';
import { getPrismaClient } from '../../src/db/prisma.js';
import { DatabaseCapacityError } from '../../src/db/errors.js';
import { REQUIRED_PRISMA_MIGRATIONS } from '../../src/db/readiness.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createApp } from '../../src/server/app.js';
import { buildObservableTrace } from '../../src/simulation/observable-trace.js';
import { getTestDatabaseUrl, requireTestDatabase } from '../support/test-database.js';

const hasTestDatabase = getTestDatabaseUrl() !== null;
const integration = hasTestDatabase ? test : test.skip;

integration('Prisma and direct pg apply the same statement timeout', async (t) => {
  const connectionString = requireTestDatabase(t);
  const pool = createPool({ connectionString });
  const prisma = getPrismaClient();
  try {
    const expected = [{ statement_timeout: '5s' }];
    assert.deepEqual((await pool.query('SHOW statement_timeout')).rows, expected);
    assert.deepEqual(await prisma.$queryRaw`SHOW statement_timeout`, expected);
  } finally {
    await pool.end();
  }
});

integration('concurrent single and batch reservations share the exact same budget cap', async (t) => {
  const connectionString = requireTestDatabase(t);
  const pool = createPool({ connectionString });
  const prisma = getPrismaClient();
  const repo = createRepositories(prisma);
  const scopeType = randomUUID();
  const shared = { scopeType, scopeKey: 'z-shared', windowType: 'minute', windowStart: new Date(), limit: 3 };
  const other = { ...shared, scopeKey: 'a-other', limit: 100 };
  try {
    await repo.checkAndReserveBudget(shared);
    const outcomes = await Promise.all(Array.from({ length: 18 }, (_, index) => index % 2
      ? repo.checkAndReserveBudget(shared)
      : repo.checkAndReserveBudgetBatch(index % 4 === 0 ? [other, shared] : [shared, other])));
    assert.equal(outcomes.filter(({ allowed }) => allowed).length, 2);
    assert.equal((await repo.getBudgetStatus(shared)).current, 3);
    const acceptedBatches = outcomes.filter(({ allowed }, index) => allowed && index % 2 === 0).length;
    assert.equal((await repo.getBudgetStatus(other)).current, acceptedBatches);
    const failed = await repo.checkAndReserveBudgetBatch([other, shared]);
    assert.equal(failed.allowed, false);
    assert.equal(failed.failedCheck.scopeKey, shared.scopeKey);
    assert.equal((await repo.getBudgetStatus(other)).current, acceptedBatches);
  } finally {
    await pool.query('DELETE FROM request_budgets WHERE scope_type = $1', [scopeType]);
    await pool.end();
  }
});

integration('request budget reservations do not wait behind the former global lock', async (t) => {
  const connectionString = requireTestDatabase(t);
  const pool = createPool({ connectionString });
  const repo = createRepositories(getPrismaClient());
  const client = await pool.connect();
  const scopeType = randomUUID();
  const budget = { scopeType, scopeKey: 'a', windowType: 'minute', windowStart: new Date(), limit: 2 };
  let pending;
  let timer;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(741927112)');
    pending = repo.checkAndReserveBudgetBatch([budget, { ...budget, scopeKey: 'b' }]);
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1500); });
    assert.equal((await Promise.race([pending, timedOut]))?.allowed, true);
  } finally {
    clearTimeout(timer);
    await client.query('ROLLBACK');
    client.release();
    await pending;
    await pool.query('DELETE FROM request_budgets WHERE scope_type = $1', [scopeType]);
    await pool.end();
  }
});

async function grantDocumentedRuntimePrivileges(client, role) {
  await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  for (const [permissions, tables] of [
    ['SELECT, INSERT, UPDATE', 'users'],
    ['SELECT, INSERT', 'accounts, inspection_snapshots, client_policies'],
    ['SELECT, INSERT, UPDATE, DELETE', 'sessions, request_budgets'],
    ['SELECT, INSERT, DELETE', 'verification_tokens, password_reset_tokens, api_profiles, api_observation_imports, simulation_runs, inference_runs, experiment_results, benchmark_summaries'],
    ['INSERT', 'audit_events'],
    ['SELECT', '_prisma_migrations'],
  ]) {
    await client.query(`GRANT ${permissions} ON ${tables} TO ${role}`);
  }
  await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
}

integration('real HTTP account-to-policy flow persists evidence and isolates users', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const emails = new Map();
  const emailService = {
    async sendVerificationEmail({ to, token }) { emails.set(to, token); },
    async sendPasswordResetEmail() { throw new Error('Unexpected password reset email'); },
  };
  const server = createServer(createApp({ repository, emailService, logEvent: () => {} }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const userIds = [];
  const addresses = [];
  let profileId;
  const password = 'LocalWorkflowPassword123!';
  const send = async (path, { method = 'GET', body, account } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(account ? { cookie: account.cookie, 'x-csrf-token': account.csrf } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const signup = async () => {
    const email = `${randomUUID()}@example.test`;
    addresses.push(email);
    const created = await send('/auth/signup', { method: 'POST', body: { email, password } });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    userIds.push(created.data.user.id);
    const cookies = created.headers.get('set-cookie') ?? '';
    const session = cookies.match(/limitscope_session=([^;]+)/)?.[1];
    const csrf = cookies.match(/limitscope_csrf=([^;]+)/)?.[1];
    assert.ok(session && csrf && emails.get(email));
    return { email, cookie: `limitscope_session=${session}; limitscope_csrf=${csrf}`, csrf };
  };
  try {
    const owner = await signup();
    const verified = await send('/auth/verify-email', { method: 'POST', body: { token: emails.get(owner.email) }, account: owner });
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    const me = await send('/auth/me', { account: owner });
    assert.equal(me.data.user.emailVerified, true);

    const simulation = await send('/simulations', { method: 'POST', account: owner, body: {
      model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, workload: { type: 'burst' }, requestCount: 2, durationMs: 0,
    } });
    assert.equal(simulation.status, 201, JSON.stringify(simulation.data));
    assert.equal(simulation.data.trace.observations.length, 2);
    const profile = await send('/api-profiles', { method: 'POST', account: owner, body: { name: 'Local workflow' } });
    assert.equal(profile.status, 201, JSON.stringify(profile.data));
    profileId = profile.data.id;
    const records = simulation.data.trace.observations.map(({ timestampMs, accepted }) => ({ timestamp: timestampMs, status: accepted ? 200 : 429 }));
    const imported = await send(`/api-profiles/${profileId}/imports`, { method: 'POST', account: owner, body: { format: 'json', content: JSON.stringify(records) } });
    assert.equal(imported.status, 201, JSON.stringify(imported.data));
    const inference = await send('/inference', { method: 'POST', account: owner, body: {
      trace: buildObservableTrace(imported.data.trace), searchSpace: { 'fixed-window': { limit: [1, 2], windowMs: [100] } },
    } });
    assert.equal(inference.status, 201, JSON.stringify(inference.data));
    const policy = await send(`/api-profiles/${profileId}/policy`, { method: 'POST', account: owner, body: { inferenceId: inference.data.id, importId: imported.data.id } });
    assert.equal(policy.status, 201, JSON.stringify(policy.data));
    assert.equal(policy.data.leadingModel, 'fixed-window');
    assert.ok(typeof policy.data.clientCodeSnippet === 'string' && policy.data.clientCodeSnippet.length > 0);
    const reloaded = await send(`/api-profiles/${profileId}/policy`, { account: owner });
    assert.equal(reloaded.status, 200, JSON.stringify(reloaded.data));
    assert.equal(reloaded.data.leadingModel, policy.data.leadingModel);
    assert.equal(reloaded.data.clientCodeSnippet, policy.data.clientCodeSnippet);

    const other = await signup();
    for (const path of [`/simulations/${simulation.data.id}`, `/inference/${inference.data.id}`, `/api-profiles/${profileId}`, `/api-profiles/${profileId}/policy`]) {
      assert.equal((await send(path, { account: other })).status, 404, path);
    }
    assert.equal((await send(`/api-profiles/${profileId}/policy`, { method: 'POST', account: other, body: { inferenceId: inference.data.id, importId: imported.data.id } })).status, 404);
    assert.equal((await send('/auth/signout', { method: 'POST', account: owner })).status, 200);
    assert.equal((await send(`/simulations/${simulation.data.id}`, { account: owner })).status, 401);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    if (profileId) await prisma.apiProfile.deleteMany({ where: { id: profileId } });
    await prisma.verificationToken.deleteMany({ where: { email: { in: addresses } } });
    await prisma.passwordResetToken.deleteMany({ where: { email: { in: addresses } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  }
});

integration('documented runtime grants support auth cleanup without schema changes', async (t) => {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return;
  const pool = createPool({ connectionString });
  const client = await pool.connect();
  const role = `limitscope_runtime_test_${randomUUID().replaceAll('-', '')}`;
  const userId = randomUUID();
  const profileId = randomUUID();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE ROLE ${role} NOLOGIN`);
    await grantDocumentedRuntimePrivileges(client, role);
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query('SELECT migration_name FROM _prisma_migrations LIMIT 1');
    await client.query('SELECT pg_advisory_xact_lock($1)', [741927111]);
    await client.query('INSERT INTO users (id, email) VALUES ($1, $2)', [userId, `${userId}@example.test`]);
    await client.query('SELECT password_hash FROM users WHERE id = $1 FOR UPDATE', [userId]);
    await client.query('INSERT INTO verification_tokens (id, token_hash, email, expires_at) VALUES ($1, $2, $3, $4)', [randomUUID(), randomUUID(), `${userId}@example.test`, new Date(Date.now() + 60_000)]);
    await client.query('DELETE FROM verification_tokens WHERE email = $1', [`${userId}@example.test`]);
    await client.query('INSERT INTO password_reset_tokens (id, token_hash, email, expires_at) VALUES ($1, $2, $3, $4)', [randomUUID(), randomUUID(), `${userId}@example.test`, new Date(Date.now() + 60_000)]);
    await client.query('DELETE FROM password_reset_tokens WHERE email = $1', [`${userId}@example.test`]);
    await client.query('INSERT INTO sessions (id, user_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4)', [randomUUID(), userId, randomUUID(), new Date(Date.now() + 60_000)]);
    await client.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1', [userId]);
    await client.query('INSERT INTO api_profiles (id, user_id, name) VALUES ($1, $2, $3)', [profileId, userId, 'permission check']);
    await client.query('INSERT INTO api_observation_imports (id, profile_id, source_format, trace, records, observation_count) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)', [randomUUID(), profileId, 'json', '{}', '[{}]', 1]);
    await client.query('DELETE FROM api_observation_imports WHERE profile_id = $1', [profileId]);
    await client.query('DELETE FROM api_profiles WHERE id = $1', [profileId]);
    await client.query('SAVEPOINT ddl_check');
    await assert.rejects(client.query('CREATE TABLE public.runtime_role_must_not_create (id int)'), /permission denied/);
    await client.query('ROLLBACK TO SAVEPOINT ddl_check');
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});

integration('documented runtime role supports Prisma repository writes', async (t) => {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return;
  const pool = createPool({ connectionString });
  const role = `limitscope_runtime_test_${randomUUID().replaceAll('-', '')}`;
  const password = randomUUID();
  const roleUrl = new URL(connectionString);
  roleUrl.username = role;
  roleUrl.password = password;
  const userId = randomUUID();
  const profileId = randomUUID();
  const auditId = randomUUID();
  const simulationId = randomUUID();
  const inferenceId = randomUUID();
  const experimentId = randomUUID();
  const benchmarkId = randomUUID();
  const importId = randomUUID();
  const snapshotId = randomUUID();
  const policyId = randomUUID();
  const budgetKey = randomUUID();
  const email = `${userId}@example.test`;
  let roleCreated = false;
  let runtimePrisma;
  try {
    await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    roleCreated = true;
    await grantDocumentedRuntimePrivileges(pool, role);
    runtimePrisma = getPrismaClient({ connectionString: roleUrl.toString(), nodeEnv: 'test' });
    const repository = createRepositories(runtimePrisma);
    assert.equal(await repository.checkReady(), true);
    await repository.createUser({ id: userId, email, passwordHash: null });
    assert.equal((await repository.findUserByEmail(email)).id, userId);
    await repository.setUserEmailVerified(userId);
    await repository.updateUserPassword(userId, 'test-hash');
    await repository.createAccount({ id: randomUUID(), userId, provider: 'test', providerAccountId: userId });
    assert.equal((await repository.findAccountByProvider({ provider: 'test', providerAccountId: userId })).user.id, userId);
    const sessionHash = randomUUID();
    await repository.createSession({ id: randomUUID(), userId, sessionTokenHash: sessionHash, expiresAt: new Date(Date.now() + 60_000) });
    assert.equal((await repository.findSessionByHash(sessionHash)).userId, userId);
    assert.equal(await repository.touchSession(sessionHash, { now: new Date(), idleCutoff: new Date(Date.now() - 60_000) }), true);
    await repository.revokeSession(sessionHash);
    await repository.revokeUserSessions(userId);
    const verificationHash = randomUUID();
    await repository.createVerificationToken({ id: randomUUID(), tokenHash: verificationHash, email, expiresAt: new Date(Date.now() + 60_000) });
    assert.ok(await repository.findVerificationTokenByHash(verificationHash));
    await repository.deleteVerificationToken(verificationHash);
    await repository.deleteVerificationTokensByEmail(email);
    const resetHash = randomUUID();
    await repository.createPasswordResetToken({ id: randomUUID(), tokenHash: resetHash, email, expiresAt: new Date(Date.now() + 60_000) });
    assert.ok(await repository.findPasswordResetTokenByHash(resetHash));
    assert.equal(await repository.resetPasswordWithToken(resetHash, 'new-test-hash'), true);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM audit_events WHERE user_id = $1 AND action = 'auth.password.reset'", [userId])).rows[0].count, 1);
    await repository.deletePasswordResetToken(resetHash);
    await repository.deletePasswordResetTokensByEmail(email);
    await repository.createApiProfile({ id: profileId, userId, name: 'Runtime role profile' });
    assert.equal((await repository.listApiProfiles({ userId })).length, 1);
    assert.equal((await repository.getApiProfile(profileId, { userId })).userId, userId);
    await repository.createObservationImport({ id: importId, profileId, format: 'json', trace: {}, records: [{}] });
    assert.equal((await repository.getObservationImport(importId)).profile_id, profileId);
    assert.equal((await repository.listObservationImports(profileId)).length, 1);
    await repository.createInspectionSnapshot({ id: snapshotId, profileId, userId, targetUrl: 'https://example.test', httpStatus: 200, durationMs: 1, rateLimitHeaders: {}, rawHeaders: {} });
    assert.equal((await repository.getInspectionSnapshot(snapshotId)).profileId, profileId);
    assert.equal((await repository.listInspectionSnapshots(profileId)).length, 1);
    const trace = { schemaVersion: 1, metadata: { requestCount: 1, durationMs: 0, seed: null, workload: { type: 'burst' }, noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 } }, observations: [{ requestId: 'request-000001', timestampMs: 0, accepted: true }] };
    await repository.createSimulation({ id: simulationId, userId, model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, trace });
    await repository.createInference({ id: inferenceId, userId, traceHash: 'a'.repeat(64), candidateCount: 1, evaluationCount: 1, result: {} });
    await repository.createExperiment({ id: experimentId, userId, traceHash: 'b'.repeat(64), candidateCount: 1, evaluationCount: 1, result: {} });
    await repository.createBenchmark({ id: benchmarkId, userId, seed: 1, trialCount: 1, summary: {} });
    assert.ok(await repository.getSimulation(simulationId, userId));
    assert.ok(await repository.getInference(inferenceId, userId));
    assert.ok(await repository.getExperiment(experimentId, userId));
    assert.ok(await repository.getBenchmark(benchmarkId, userId));
    assert.equal((await repository.listBenchmarks(5, userId)).length, 1);
    await repository.saveClientPolicy({ id: policyId, profileId, userId, recommendations: {}, exportJson: {}, markdownReport: 'test' });
    assert.equal((await repository.getClientPolicy(profileId)).id, policyId);
    assert.equal((await repository.listClientPolicies(userId)).length, 1);
    const windowStart = new Date(0);
    const budget = { scopeType: 'runtime_role_test', scopeKey: budgetKey, windowType: 'hour', windowStart, limit: 2 };
    assert.equal((await repository.checkAndReserveBudget(budget)).allowed, true);
    assert.equal((await repository.getBudgetStatus(budget)).current, 1);
    assert.equal((await repository.checkAndReserveBudgetBatch([{ ...budget, scopeKey: `${budgetKey}:batch` }])).allowed, true);
    assert.equal(await repository.pruneRequestBudgets({ scopeType: budget.scopeType, before: new Date() }), 2);
    const lease = await repository.acquireConcurrencyLease({ leaseKey: budgetKey });
    assert.equal(lease.allowed, true);
    assert.equal(await repository.renewConcurrencyLease({ leaseKey: budgetKey, ownerToken: lease.ownerToken }), true);
    assert.equal(await repository.releaseConcurrencyLease({ leaseKey: budgetKey, ownerToken: lease.ownerToken }), true);
    await repository.recordAuditEvent({ id: auditId, userId, action: 'test.runtime.role', details: {} });
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM audit_events WHERE id = $1', [auditId])).rows[0].count, 1);
    for (const [kind, id] of [['simulation', simulationId], ['inference', inferenceId], ['experiment', experimentId], ['benchmark', benchmarkId]]) {
      assert.equal(await repository.deleteAnalysis(kind, id, userId), true);
    }
    assert.equal(await repository.deleteObservationImport(importId, profileId), true);
    assert.equal(await repository.deleteApiProfile(profileId, { userId }), true);
  } finally {
    await runtimePrisma?.$disconnect();
    await pool.query('DELETE FROM audit_events WHERE id = $1 OR user_id = $2', [auditId, userId]);
    await pool.query('DELETE FROM api_profiles WHERE id = $1', [profileId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.query('DELETE FROM verification_tokens WHERE email = $1', [email]);
    await pool.query('DELETE FROM password_reset_tokens WHERE email = $1', [email]);
    await pool.query('DELETE FROM request_budgets WHERE scope_key IN ($1, $2)', [budgetKey, `${budgetKey}:batch`]);
    if (roleCreated) {
      await pool.query(`DROP OWNED BY ${role}`);
      await pool.query(`DROP ROLE ${role}`);
    }
    await pool.end();
  }
});

integration('concurrent account creation respects the global user cap', async (t) => {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return;
  const pool = createPool({ connectionString });
  const client = await pool.connect();
  const schema = `account_cap_test_${randomUUID().replaceAll('-', '')}`;
  const isolatedUrl = new URL(connectionString);
  isolatedUrl.searchParams.set('schema', schema);
  let prisma;
  const ids = [randomUUID(), randomUUID()];
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    for (const migration of REQUIRED_PRISMA_MIGRATIONS) {
      await client.query(await readFile(new URL(`../../prisma/migrations/${migration}/migration.sql`, import.meta.url), 'utf8'));
    }
    await client.query('SET search_path TO public');
    prisma = getPrismaClient({ connectionString: isolatedUrl.toString(), nodeEnv: 'test' });
    const repository = createRepositories(prisma, { storageLimits: { users: 1 } });
    const outcomes = await Promise.allSettled(ids.map((id) => repository.createUser({
      id, email: `${id}@example.test`, passwordHash: null,
    })));
    assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter((result) => result.status === 'rejected' && result.reason instanceof DatabaseCapacityError).length, 1);
    assert.equal(await prisma.user.count({ where: { id: { in: ids } } }), 1);
  } finally {
    await prisma?.$disconnect();
    try {
      // Successful migrations have already committed. Recover only an open or failed transaction.
      if (['T', 'E'].includes(client.getTransactionStatus())) await client.query('ROLLBACK');
      await client.query('SET search_path TO public');
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      client.release();
      await pool.end();
    }
  }
});

integration('profile and import quotas isolate accounts and release capacity after deletion', async (t) => {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return;
  const prisma = getPrismaClient();
  const pool = createPool({ connectionString });
  const firstUserId = randomUUID();
  const secondUserId = randomUUID();
  const profileIds = [randomUUID(), randomUUID(), randomUUID()];
  const importIds = [randomUUID(), randomUUID(), randomUUID()];
  const repository = createRepositories(prisma, {
    userResourceLimits: { api_profiles: 1, api_observation_imports: 1 }, profileImportLimit: 1,
  });
  const expanded = createRepositories(prisma, {
    userResourceLimits: { api_profiles: 2, api_observation_imports: 1 }, profileImportLimit: 2,
  });
  const direct = createRepositories(pool, { profileImportLimit: 1, userResourceLimits: { api_observation_imports: 1 } });
  const directProfileCap = createRepositories(pool, { userResourceLimits: { api_profiles: 2 } });
  const trace = { schemaVersion: 1, metadata: { requestCount: 1, durationMs: 0, seed: null, workload: { type: 'burst' }, noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 } }, observations: [{ requestId: 'request-000001', timestampMs: 0, accepted: true }] };
  const records = [{ requestId: 'request-000001', timestampMs: 0, accepted: true, status: 200, headers: {} }];
  const createImport = (repo, id, profileId) => repo.createObservationImport({ id, profileId, format: 'json', trace, records });
  try {
    await repository.createUser({ id: firstUserId, email: `${firstUserId}@example.test`, passwordHash: null });
    await repository.createUser({ id: secondUserId, email: `${secondUserId}@example.test`, passwordHash: null });
    await repository.createApiProfile({ id: profileIds[0], userId: firstUserId, name: 'first' });
    await assert.rejects(repository.createApiProfile({ id: profileIds[1], userId: firstUserId, name: 'blocked' }), DatabaseCapacityError);
    await repository.createApiProfile({ id: profileIds[2], userId: secondUserId, name: 'other account' });
    await expanded.createApiProfile({ id: profileIds[1], userId: firstUserId, name: 'second' });
    await assert.rejects(directProfileCap.createApiProfile({ id: randomUUID(), userId: firstUserId, name: 'blocked directly' }), DatabaseCapacityError);

    const attempts = await Promise.allSettled(importIds.slice(0, 2).map((id) => createImport(repository, id, profileIds[0])));
    assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(attempts.filter((result) => result.status === 'rejected' && result.reason instanceof DatabaseCapacityError).length, 1);
    const savedId = importIds[attempts.findIndex((result) => result.status === 'fulfilled')];
    await assert.rejects(createImport(direct, importIds[2], profileIds[0]), DatabaseCapacityError);
    await assert.rejects(createImport(direct, importIds[2], profileIds[1]), DatabaseCapacityError);
    await assert.rejects(createImport(expanded, importIds[2], profileIds[1]), DatabaseCapacityError);
    await createImport(expanded, importIds[2], profileIds[2]);
    for (const adapter of [repository, direct]) {
      assert.equal(await adapter.countObservationImports(profileIds[0]), 1);
      assert.equal(await adapter.countObservationImports(profileIds[1]), 0);
      assert.equal(await adapter.countObservationImports(profileIds[2]), 1);
    }
    assert.equal(await repository.deleteObservationImport(savedId, profileIds[1]), false);
    assert.equal(await repository.deleteObservationImport(savedId, profileIds[0]), true);
    await createImport(repository, savedId, profileIds[0]);
  } finally {
    await prisma.apiProfile.deleteMany({ where: { id: { in: profileIds } } });
    await prisma.user.deleteMany({ where: { id: { in: [firstUserId, secondUserId] } } });
    await pool.end();
  }
});

integration('direct PostgreSQL profiles preserve ownership and reject cross-account access', async (t) => {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return;
  const pool = createPool({ connectionString });
  const repository = createRepositories(pool);
  const ownerId = randomUUID();
  const otherId = randomUUID();
  const profileId = randomUUID();
  try {
    await pool.query('INSERT INTO users (id, email) VALUES ($1, $2), ($3, $4)', [ownerId, `${ownerId}@example.test`, otherId, `${otherId}@example.test`]);
    const profile = await repository.createApiProfile({ id: profileId, userId: ownerId, name: 'Owned profile', baseUrl: 'https://example.test', authAck: true });
    assert.equal(profile.userId, ownerId);
    assert.equal(profile.auth_ack, true);
    assert.equal((await repository.listApiProfiles({ userId: ownerId })).some((item) => item.id === profileId), true);
    assert.equal((await repository.listApiProfiles({ userId: otherId })).some((item) => item.id === profileId), false);
    assert.equal((await repository.getApiProfile(profileId, { userId: ownerId }))?.userId, ownerId);
    assert.equal(await repository.getApiProfile(profileId, { userId: otherId }), null);
    assert.equal(await repository.deleteApiProfile(profileId, { userId: otherId }), false);
    assert.equal(await repository.deleteApiProfile(profileId, { userId: ownerId }), true);
  } finally {
    await pool.query('DELETE FROM api_profiles WHERE id = $1', [profileId]);
    await pool.query('DELETE FROM users WHERE id IN ($1, $2)', [ownerId, otherId]);
    await pool.end();
  }
});

integration('PostgreSQL Prisma-managed schema, repositories, constraints, and rollback', async (t) => {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return;
  const pool = createPool({ connectionString });
  const ids = { simulation: randomUUID(), inference: randomUUID(), experiment: randomUUID(), benchmark: randomUUID() };
  const profileId = randomUUID();
  const importId = randomUUID();
  const userId = randomUUID();
  const otherUserId = randomUUID();
  try {
    await pool.query('INSERT INTO users (id, email) VALUES ($1, $2), ($3, $4)', [userId, `${userId}@example.test`, otherUserId, `${otherUserId}@example.test`]);
    const migrations = await pool.query(
      `SELECT migration_name
       FROM _prisma_migrations
       WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
       ORDER BY migration_name`,
    );
    const appliedMigrations = migrations.rows.map((row) => row.migration_name);
    for (const required of REQUIRED_PRISMA_MIGRATIONS) {
      assert.ok(appliedMigrations.includes(required), `missing required migration ${required}`);
    }
    const repositories = createRepositories(pool);
    assert.equal(await repositories.checkReady(), true);
    await repositories.createApiProfile({ id: profileId, name: 'Integration profile', baseUrl: 'https://example.invalid', notes: null });
    const importedTrace = { schemaVersion: 1, metadata: { requestCount: 1, durationMs: 0, seed: null, workload: { type: 'burst' }, noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 } }, observations: [{ requestId: 'request-000001', timestampMs: 0, accepted: true }] };
    await repositories.createObservationImport({ id: importId, profileId, format: 'json', trace: importedTrace, records: [{ requestId: 'request-000001', timestampMs: 0, status: 200, accepted: true, headers: {} }] });
    assert.equal((await repositories.getObservationImport(importId)).trace.observations.length, 1);
    assert.equal((await repositories.listApiProfiles()).some((item) => item.id === profileId), true);
    const trace = {
      schemaVersion: 1,
      metadata: { requestCount: 1, durationMs: 0, seed: null, workload: { type: 'burst' }, noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 } },
      observations: [{ requestId: 'req-1', timestampMs: 0, accepted: true }],
    };
    await repositories.createSimulation({ id: ids.simulation, userId, model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, trace });
    assert.equal((await repositories.getSimulation(ids.simulation, userId)).trace.observations.length, 1);
    await repositories.createInference({ id: ids.inference, userId, traceHash: 'a'.repeat(64), candidateCount: 1, evaluationCount: 1, result: { bestCandidates: [] } });
    assert.equal((await repositories.getInference(ids.inference, userId)).candidate_count, 1);
    await repositories.createExperiment({ id: ids.experiment, userId, traceHash: 'b'.repeat(64), candidateCount: 1, evaluationCount: 1, result: { schedules: [] } });
    assert.ok(await repositories.getExperiment(ids.experiment, userId));
    await repositories.createBenchmark({ id: ids.benchmark, userId, seed: 1, trialCount: 1, summary: { trialCount: 1 } });
    const direct = createRepositories(pool);
    assert.equal((await direct.getBenchmark(ids.benchmark, userId)).seed, 1);
    assert.equal((await direct.listBenchmarks(5, userId)).find(({ id }) => id === ids.benchmark).seed, 1);
    assert.equal((await repositories.listBenchmarks(1, userId)).length, 1);
    assert.ok(await repositories.getBenchmark(ids.benchmark, userId));
    assert.equal(await repositories.getSimulation(ids.simulation, otherUserId), null);
    assert.equal(await repositories.getInference(ids.inference, otherUserId), null);
    assert.equal(await repositories.getExperiment(ids.experiment, otherUserId), null);
    assert.equal(await repositories.getBenchmark(ids.benchmark, otherUserId), null);
    assert.equal((await repositories.listBenchmarks(1, otherUserId)).length, 0);
    await assert.rejects(repositories.getSimulation(ids.simulation));

    await assert.rejects(pool.query(
      'INSERT INTO simulation_runs (id, model, parameters, trace) VALUES ($1, $2, $3::jsonb, $4::jsonb)',
      [randomUUID(), 'unsupported-model', '{}', JSON.stringify(trace)],
    ));
    const rollbackId = randomUUID();
    await assert.rejects(withTransaction(pool, async (client) => {
      await client.query('INSERT INTO benchmark_summaries (id, seed, trial_count, summary, user_id) VALUES ($1, 1, 1, $2::jsonb, $3)', [rollbackId, '{}', userId]);
      throw new Error('force rollback');
    }), /force rollback/);
    const afterRollback = await pool.query('SELECT id FROM benchmark_summaries WHERE id = $1', [rollbackId]);
    assert.equal(afterRollback.rowCount, 0);
  } finally {
    await pool.query('DELETE FROM api_profiles WHERE id = $1', [profileId]).catch(() => {});
    await pool.query('DELETE FROM simulation_runs WHERE id = $1', [ids.simulation]).catch(() => {});
    await pool.query('DELETE FROM inference_runs WHERE id = $1', [ids.inference]).catch(() => {});
    await pool.query('DELETE FROM experiment_results WHERE id = $1', [ids.experiment]).catch(() => {});
    await pool.query('DELETE FROM benchmark_summaries WHERE id = $1', [ids.benchmark]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id IN ($1, $2)', [userId, otherUserId]).catch(() => {});
    await pool.end();
  }
});

integration('ownership migration preserves legacy records and rejects new ownerless records', async (t) => {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return;
  const pool = createPool({ connectionString });
  const client = await pool.connect();
  const schema = `ownership_test_${randomUUID().replaceAll('-', '')}`;
  const legacyId = randomUUID();
  const ownerId = randomUUID();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    for (const migration of ['001_create_run_records', '002_api_observations', '003_auth_and_platform']) {
      await client.query(await readFile(new URL(`../../prisma/migrations/${migration}/migration.sql`, import.meta.url), 'utf8'));
    }
    const trace = JSON.stringify({ observations: [] });
    await client.query('INSERT INTO simulation_runs (id, model, parameters, trace) VALUES ($1, $2, $3::jsonb, $4::jsonb)', [legacyId, 'fixed-window', '{}', trace]);
    await client.query(await readFile(new URL('../../prisma/migrations/004_analysis_ownership/migration.sql', import.meta.url), 'utf8'));
    assert.equal((await client.query('SELECT user_id FROM simulation_runs WHERE id = $1', [legacyId])).rows[0].user_id, null);
    await assert.rejects(client.query('INSERT INTO simulation_runs (id, model, parameters, trace) VALUES ($1, $2, $3::jsonb, $4::jsonb)', [randomUUID(), 'fixed-window', '{}', trace]));
    await client.query('INSERT INTO users (id, email) VALUES ($1, $2)', [ownerId, `${ownerId}@example.test`]);
    const sessionId = randomUUID();
    const createdAt = new Date('2025-01-01T00:00:00.000Z');
    await client.query('INSERT INTO sessions (id, user_id, session_token_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)', [sessionId, ownerId, 'a'.repeat(64), new Date('2025-01-08T00:00:00.000Z'), createdAt]);
    await client.query(await readFile(new URL('../../prisma/migrations/005_session_activity/migration.sql', import.meta.url), 'utf8'));
    assert.equal((await client.query('SELECT last_activity_at FROM sessions WHERE id = $1', [sessionId])).rows[0].last_activity_at.getTime(), createdAt.getTime());
    const ownedId = randomUUID();
    await client.query('INSERT INTO simulation_runs (id, model, parameters, trace, user_id) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)', [ownedId, 'fixed-window', '{}', trace, ownerId]);
    await client.query('DELETE FROM users WHERE id = $1', [ownerId]);
    assert.equal((await client.query('SELECT id FROM simulation_runs WHERE id = $1', [ownedId])).rowCount, 0);
    assert.equal((await client.query('SELECT id FROM simulation_runs WHERE id = $1', [legacyId])).rowCount, 1);
  } finally {
    await client.query('SET search_path TO public');
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    client.release();
    await pool.end();
  }
});

integration('saved policy and inspection caps contain concurrent writes to one account', async (t) => {
  const connectionString = requireTestDatabase(t);
  const pool = createPool({ connectionString });
  const repo = createRepositories(getPrismaClient(), { userResourceLimits: { client_policies: 1, inspection_snapshots: 1 } });
  const profileLimited = createRepositories(getPrismaClient(), { profileHistoryLimits: { client_policies: 1, inspection_snapshots: 1 } });
  const owners = [randomUUID(), randomUUID()];
  const profiles = [randomUUID(), randomUUID(), randomUUID()];
  const insertPolicy = (profileId, userId) => repo.saveClientPolicy({ profileId, userId, recommendations: {}, exportJson: {}, markdownReport: '' });
  const insertSnapshot = (profileId, userId) => repo.createInspectionSnapshot({
    profileId, userId, targetUrl: 'https://api.example.test', httpStatus: 200, durationMs: 1, rateLimitHeaders: {}, rawHeaders: {},
  });
  try {
    for (const id of owners) await repo.createUser({ id, email: `${id}@example.test` });
    for (const [index, id] of profiles.entries()) await repo.createApiProfile({ id, userId: owners[index === 2 ? 1 : 0], name: 'Test profile' });
    for (const insert of [insertPolicy, insertSnapshot]) {
      const outcomes = await Promise.allSettled(profiles.slice(0, 2).map((profile) => insert(profile, owners[0])));
      assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
      assert.equal(outcomes.filter(({ reason }) => reason instanceof DatabaseCapacityError).length, 1);
      await assert.rejects(insert(profiles[2], owners[0]), { name: 'DatabaseOperationError' });
      assert.equal((await insert(profiles[2], owners[1])).userId, owners[1]);
    }
    const [profileId, userId] = [profiles[2], owners[1]];
    await assert.rejects(profileLimited.saveClientPolicy({ profileId, userId, recommendations: {}, exportJson: {}, markdownReport: '' }), DatabaseCapacityError);
    await assert.rejects(profileLimited.createInspectionSnapshot({
      profileId, userId, targetUrl: 'https://api.example.test', httpStatus: 200, durationMs: 1, rateLimitHeaders: {}, rawHeaders: {},
    }), DatabaseCapacityError);
  } finally {
    await pool.query('DELETE FROM users WHERE id IN ($1, $2)', owners);
    await pool.end();
  }
});

integration('storage quota locks isolate independent tables and are shared by both repository adapters', async (t) => {
  const connectionString = requireTestDatabase(t);
  const pool = createPool({ connectionString });
  const repo = createRepositories(getPrismaClient());
  const direct = createRepositories(pool);
  const client = await pool.connect();
  const userId = randomUUID();
  const profileId = randomUUID();
  const prismaProfileId = randomUUID();
  const simulationId = randomUUID();
  let pending = [];
  let timer;
  try {
    await repo.createUser({ id: userId, email: `${userId}@example.test` });
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(741927111, hashtext('api_profiles'))");
    await client.query('SELECT pg_advisory_xact_lock(741927111)');
    pending = [direct.createApiProfile({ id: profileId, userId, name: 'Queued direct profile' }),
      repo.createApiProfile({ id: prismaProfileId, userId, name: 'Queued Prisma profile' })];
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1500); });
    const simulation = await Promise.race([repo.createSimulation({
      id: simulationId, userId, model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, trace: { observations: [] },
    }), timedOut]);
    assert.equal(simulation?.id, simulationId);
    assert.equal(await repo.getApiProfile(profileId, { userId }), null);
    assert.equal(await repo.getApiProfile(prismaProfileId, { userId }), null);
  } finally {
    clearTimeout(timer);
    await client.query('ROLLBACK');
    client.release();
    try {
      if (pending.length) assert.deepEqual((await Promise.all(pending)).map(({ id }) => id), [profileId, prismaProfileId]);
    } finally {
      await pool.query('DELETE FROM users WHERE id = $1', [userId]);
      await pool.end();
    }
  }
});

integration('profile deletion is owner scoped and repeatable across concurrent calls', async (t) => {
  const connectionString = requireTestDatabase(t);
  const pool = createPool({ connectionString });
  const repo = createRepositories(getPrismaClient());
  const owner = randomUUID();
  const id = randomUUID();
  try {
    await repo.createUser({ id: owner, email: `${owner}@example.test` });
    await repo.createApiProfile({ id, userId: owner, name: 'Test profile' });
    for (const store of [repo, createRepositories(pool)]) {
      await assert.rejects(store.getApiProfile(id, { userId: '' }), { name: 'DatabaseOperationError' });
      await assert.rejects(store.listApiProfiles({ userId: null }), { name: 'DatabaseOperationError' });
      await assert.rejects(store.deleteApiProfile(id, { userId: '' }), { name: 'DatabaseOperationError' });
    }
    assert.equal(await repo.deleteApiProfile(id, { userId: randomUUID() }), false);
    const outcomes = await Promise.all([repo.deleteApiProfile(id, { userId: owner }), repo.deleteApiProfile(id, { userId: owner })]);
    assert.deepEqual(outcomes.sort(), [false, true]);
  } finally {
    await pool.query('DELETE FROM users WHERE id = $1', [owner]);
    await pool.end();
  }
});

integration('schema upgrade backfills known owners and cascades deletions without discarding legacy rows', async (t) => {
  const connectionString = requireTestDatabase(t);
  const admin = createPool({ connectionString });
  const databaseName = `alignment_test_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(connectionString);
  url.pathname = `/${databaseName}`;
  let pool;
  let created = false;
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
    created = true;
    pool = createPool({ connectionString: url.href });
    const migrate = async (name) => pool.query(await readFile(new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url), 'utf8'));
    for (const name of REQUIRED_PRISMA_MIGRATIONS.slice(0, -1)) await migrate(name);
    const owner = randomUUID();
    const profile = randomUUID();
    const legacy = randomUUID();
    await pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [owner, 'owner@example.test']);
    await pool.query("INSERT INTO api_profiles (id, name, user_id) VALUES ($1, 'Owned profile', $2), ($3, 'Legacy profile', NULL)", [profile, owner, legacy]);
    const fixtures = [
      ['inspection_snapshots', "INSERT INTO inspection_snapshots (profile_id, user_id, target_url, http_status, duration_ms, ratelimit_headers, raw_headers) VALUES ($1, $2, 'https://api.example.test', 200, 1, '{}', '{}') RETURNING id"],
      ['client_policies', "INSERT INTO client_policies (profile_id, user_id, recommendations, export_json, markdown_report) VALUES ($1, $2, '{}', '{}', '') RETURNING id"],
    ];
    const records = [];
    for (const [table, sql] of fixtures) {
      for (const [profileId, userId, removed] of [[profile, null, true], [legacy, owner, true], [legacy, null, false]]) {
        const { rows: [{ id }] } = await pool.query(sql, [profileId, userId]);
        records.push({ table, id, removed });
      }
    }
    await pool.query("INSERT INTO audit_events (user_id, action, details) VALUES ($1, 'fixture', '{}')", [owner]);
    await migrate('007_schema_alignment');
    for (const { table, id, removed } of records) {
      assert.equal((await pool.query(`SELECT user_id FROM ${table} WHERE id = $1`, [id])).rows[0].user_id, removed ? owner : null);
    }
    await pool.query('DELETE FROM users WHERE id = $1', [owner]);
    assert.deepEqual((await pool.query('SELECT id FROM api_profiles')).rows, [{ id: legacy }]);
    for (const { table, id, removed } of records) {
      assert.equal((await pool.query(`SELECT id FROM ${table} WHERE id = $1`, [id])).rowCount, removed ? 0 : 1);
    }
    assert.deepEqual((await pool.query('SELECT user_id FROM audit_events')).rows, [{ user_id: null }]);
  } finally {
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${databaseName}`);
    await admin.end();
  }
});

integration('per-user analysis quotas are atomic and isolated for Prisma and direct PostgreSQL', async (t) => {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return;
  const pool = createPool({ connectionString });
  const prisma = getPrismaClient({ connectionString, nodeEnv: 'test' });
  const userIds = Array.from({ length: 4 }, () => randomUUID());
  const trace = { observations: [] };
  try {
    for (const id of userIds) await pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.test`]);
    for (const [index, database] of [prisma, pool].entries()) {
      const repository = createRepositories(database, { userAnalysisLimits: { simulation_runs: 1, inference_runs: 1, experiment_results: 1, benchmark_summaries: 1 } });
      const operations = [
        (userId) => repository.createSimulation({ id: randomUUID(), userId, model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, trace }),
        (userId) => repository.createInference({ id: randomUUID(), userId, traceHash: 'a'.repeat(64), candidateCount: 1, evaluationCount: 1, result: {} }),
        (userId) => repository.createExperiment({ id: randomUUID(), userId, traceHash: 'b'.repeat(64), candidateCount: 1, evaluationCount: 1, result: {} }),
        (userId) => repository.createBenchmark({ id: randomUUID(), userId, seed: 1, trialCount: 1, summary: {} }),
      ];
      for (const create of operations) {
        const attempts = await Promise.allSettled([create(userIds[index * 2]), create(userIds[index * 2])]);
        assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
        assert.equal(attempts.filter((result) => result.status === 'rejected').length, 1);
        assert.ok(await create(userIds[index * 2 + 1]));
      }
    }
  } finally {
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    await prisma.$disconnect();
    await pool.end();
  }
});
