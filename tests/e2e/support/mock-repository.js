import { randomUUID } from 'node:crypto';
import { DatabaseAccountConflictError, DatabaseCapacityError, DatabaseOperationError } from '../../../src/db/errors.js';
import { PROFILE_HISTORY_LIMITS, PROFILE_IMPORT_LIMIT, STORAGE_LIMITS, USER_ANALYSIS_LIMITS, USER_RESOURCE_LIMITS } from '../../../src/db/repositories.js';

function importSummary({ id, profile_id, source_format, observation_count, created_at }) {
  return { id, profile_id, source_format, observation_count, created_at };
}

export function createMockRepository({ limits = {} } = {}) {
  let isReady = true;
  const caps = { ...STORAGE_LIMITS, ...limits };

  const tables = {
    users: new Map(),
    sessions: new Map(),
    accounts: new Map(),
    verificationTokens: new Map(),
    passwordResetTokens: new Map(),
    profiles: new Map(),
    imports: new Map(),
    snapshots: new Map(),
    policies: new Map(),
    simulations: new Map(),
    inferences: new Map(),
    experiments: new Map(),
    benchmarks: new Map(),
    budgets: new Map(),
    leases: new Map(),
    auditEvents: [],
  };

  function checkCapacity(resource, records, { userId, userLimit, profileId, profileLimit, ownerOf = (record) => record.userId } = {}) {
    const values = [...records.values()];
    if (records.size >= caps[resource]
      || (userId && values.filter((record) => ownerOf(record) === userId).length >= userLimit)
      || (profileId && values.filter((record) => record.profileId === profileId).length >= profileLimit)) {
      throw new DatabaseCapacityError();
    }
  }

  function assertProfileOwner(profileId, userId) {
    if (!userId || tables.profiles.get(profileId)?.userId !== userId) throw new DatabaseOperationError();
  }

  const repository = {
    tables,

    // --- Readiness Lifecycle ---
    setReady(ready) {
      isReady = Boolean(ready);
    },
    async checkReady() {
      if (!isReady) {
        throw new DatabaseOperationError('Simulated database unavailable');
      }
      return true;
    },

    // --- Users ---
    async createUser({ id = randomUUID(), email, passwordHash = null, emailVerified = false }) {
      if (!isReady) throw new DatabaseOperationError();
      const normalized = email.toLowerCase().trim();
      for (const u of tables.users.values()) {
        if (u.email.toLowerCase().trim() === normalized) {
          throw new DatabaseAccountConflictError();
        }
      }
      checkCapacity('users', tables.users);
      const user = {
        id,
        email: normalized,
        passwordHash,
        emailVerified: Boolean(emailVerified),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      tables.users.set(id, user);
      return { ...user };
    },

    async findUserByEmail(email) {
      if (!isReady) throw new DatabaseOperationError();
      const normalized = email.toLowerCase().trim();
      for (const u of tables.users.values()) {
        if (u.email.toLowerCase().trim() === normalized) {
          return { ...u };
        }
      }
      return null;
    },

    async findUserById(id) {
      if (!isReady) throw new DatabaseOperationError();
      const u = tables.users.get(id);
      return u ? { ...u } : null;
    },

    async updateUserPassword(userId, passwordHash) {
      if (!isReady) throw new DatabaseOperationError();
      const u = tables.users.get(userId);
      if (!u) return false;
      u.passwordHash = passwordHash;
      u.updatedAt = new Date();
      return true;
    },

    async setUserEmailVerified(userId) {
      if (!isReady) throw new DatabaseOperationError();
      const u = tables.users.get(userId);
      if (!u) return false;
      u.emailVerified = true;
      u.updatedAt = new Date();
      return true;
    },

    // --- OAuth Accounts ---
    async createAccount({ id = randomUUID(), userId, provider, providerAccountId }) {
      if (!isReady) throw new DatabaseOperationError();
      const key = `${provider}:${providerAccountId}`;
      const account = { id, userId, provider, providerAccountId, createdAt: new Date() };
      tables.accounts.set(key, account);
      return account;
    },

    async findAccountByProvider({ provider, providerAccountId }) {
      if (!isReady) throw new DatabaseOperationError();
      const key = `${provider}:${providerAccountId}`;
      const account = tables.accounts.get(key);
      return account ? { ...account, user: { ...tables.users.get(account.userId) } } : null;
    },

    async resolveGoogleIdentity({ provider, providerAccountId, email }) {
      const existing = await repository.findAccountByProvider({ provider, providerAccountId });
      if (existing) return { user: existing.user, accountCreated: false, accountLinked: false };
      let user = await repository.findUserByEmail(email);
      const accountCreated = !user;
      if (user && !user.emailVerified) return null;
      if (!user) user = await repository.createUser({ email, emailVerified: true });
      await repository.createAccount({ userId: user.id, provider, providerAccountId });
      return { user, accountCreated, accountLinked: !accountCreated };
    },

    // --- Sessions ---
    async createSession({
      id = randomUUID(),
      sessionTokenHash,
      userId,
      expiresAt,
      ipAddress = null,
      userAgent = null,
      expectedPasswordHash,
      previousSessionTokenHash,
    }) {
      if (!isReady) throw new DatabaseOperationError();
      const user = tables.users.get(userId);
      if (!user) return false;

      if (expectedPasswordHash !== undefined && user.passwordHash !== expectedPasswordHash) {
        return false;
      }

      const session = {
        id,
        sessionTokenHash,
        userId,
        expiresAt: new Date(expiresAt),
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
        createdAt: new Date(),
        lastActivityAt: new Date(),
        revokedAt: null,
      };

      tables.sessions.set(sessionTokenHash, session);

      if (previousSessionTokenHash) {
        const prev = tables.sessions.get(previousSessionTokenHash);
        if (prev) {
          prev.revokedAt = new Date();
        }
      }

      return session;
    },

    async findSessionByHash(sessionTokenHash) {
      if (!isReady) throw new DatabaseOperationError();
      const session = tables.sessions.get(sessionTokenHash);
      if (!session) return null;
      const user = tables.users.get(session.userId);
      if (!user) return null;
      return {
        ...session,
        user: {
          id: user.id,
          email: user.email,
          emailVerified: user.emailVerified,
        },
      };
    },

    async touchSession(sessionTokenHash, { now = new Date(), idleCutoff }) {
      if (!isReady) throw new DatabaseOperationError();
      const session = tables.sessions.get(sessionTokenHash);
      if (!session || session.revokedAt) return null;
      const lastActive = session.lastActivityAt ? new Date(session.lastActivityAt) : new Date(session.createdAt);
      if (idleCutoff && lastActive < new Date(idleCutoff)) return null;
      session.lastActivityAt = new Date(now);
      return true;
    },

    async revokeSession(sessionTokenHash) {
      if (!isReady) throw new DatabaseOperationError();
      const session = tables.sessions.get(sessionTokenHash);
      if (session) {
        session.revokedAt = new Date();
        return { count: 1 };
      }
      return { count: 0 };
    },

    async revokeUserSessions(userId) {
      if (!isReady) throw new DatabaseOperationError();
      let count = 0;
      for (const session of tables.sessions.values()) {
        if (session.userId === userId && !session.revokedAt) {
          session.revokedAt = new Date();
          count += 1;
        }
      }
      return { count };
    },

    // --- Verification Tokens ---
    async replaceAuthToken(kind, { tokenHash, email, expiresAt, expectedPasswordHash }) {
      if (!isReady) throw new DatabaseOperationError();
      const normalized = email.toLowerCase().trim();
      const user = [...tables.users.values()].find((item) => item.email === normalized);
      if (!user || (kind === 'verification' && user.emailVerified)
        || (expectedPasswordHash !== undefined && user.passwordHash !== expectedPasswordHash)) return false;
      const tokens = kind === 'verification' ? tables.verificationTokens : tables.passwordResetTokens;
      for (const [key, record] of tokens) {
        if (record.email === normalized) tokens.delete(key);
      }
      tokens.set(tokenHash, { id: randomUUID(), tokenHash, email: normalized, expiresAt });
      return true;
    },

    async verifyEmailWithToken(tokenHash) {
      if (!isReady) throw new DatabaseOperationError();
      const record = tables.verificationTokens.get(tokenHash);
      if (!record || record.expiresAt <= new Date()) return null;
      const user = [...tables.users.values()].find((item) => item.email === record.email);
      if (!user) return null;
      user.emailVerified = true;
      for (const [key, token] of tables.verificationTokens) {
        if (token.email === user.email) tables.verificationTokens.delete(key);
      }
      return user.id;
    },

    async createVerificationToken({ id = randomUUID(), tokenHash, email, expiresAt }) {
      if (!isReady) throw new DatabaseOperationError();
      const record = { id, tokenHash, email: email.toLowerCase().trim(), expiresAt: new Date(expiresAt) };
      tables.verificationTokens.set(tokenHash, record);
      return record;
    },

    async findVerificationTokenByHash(tokenHash) {
      if (!isReady) throw new DatabaseOperationError();
      return tables.verificationTokens.get(tokenHash) ?? null;
    },

    async deleteVerificationToken(tokenHash) {
      if (!isReady) throw new DatabaseOperationError();
      const existed = tables.verificationTokens.delete(tokenHash);
      return { count: existed ? 1 : 0 };
    },

    async deleteVerificationTokensByEmail(email) {
      if (!isReady) throw new DatabaseOperationError();
      const normalized = email.toLowerCase().trim();
      let count = 0;
      for (const [hash, record] of [...tables.verificationTokens.entries()]) {
        if (record.email.toLowerCase().trim() === normalized) {
          tables.verificationTokens.delete(hash);
          count += 1;
        }
      }
      return { count };
    },

    // --- Password Reset Tokens ---
    async createPasswordResetToken({ id = randomUUID(), tokenHash, email, expiresAt }) {
      if (!isReady) throw new DatabaseOperationError();
      const record = { id, tokenHash, email: email.toLowerCase().trim(), expiresAt: new Date(expiresAt) };
      tables.passwordResetTokens.set(tokenHash, record);
      return record;
    },

    async findPasswordResetTokenByHash(tokenHash) {
      if (!isReady) throw new DatabaseOperationError();
      return tables.passwordResetTokens.get(tokenHash) ?? null;
    },

    async resetPasswordWithToken(tokenHash, passwordHash) {
      if (!isReady) throw new DatabaseOperationError();
      const record = tables.passwordResetTokens.get(tokenHash);
      if (!record) return false;
      if (new Date() >= record.expiresAt) return false;

      const user = [...tables.users.values()].find((item) => item.email === record.email);
      if (!user) return false;

      // Single-use consumption
      for (const [key, token] of tables.passwordResetTokens) {
        if (token.email === user.email) tables.passwordResetTokens.delete(key);
      }

      // Update password
      const u = tables.users.get(user.id);
      if (u) {
        u.passwordHash = passwordHash;
        u.updatedAt = new Date();
      }

      // Revoke existing sessions atomically
      await repository.revokeUserSessions(user.id);
      return true;
    },

    async deletePasswordResetToken(tokenHash) {
      if (!isReady) throw new DatabaseOperationError();
      const existed = tables.passwordResetTokens.delete(tokenHash);
      return { count: existed ? 1 : 0 };
    },

    async deletePasswordResetTokensByEmail(email) {
      if (!isReady) throw new DatabaseOperationError();
      const normalized = email.toLowerCase().trim();
      let count = 0;
      for (const [hash, record] of [...tables.passwordResetTokens.entries()]) {
        if (record.email.toLowerCase().trim() === normalized) {
          tables.passwordResetTokens.delete(hash);
          count += 1;
        }
      }
      return { count };
    },

    // --- API Profiles ---
    async createApiProfile({ id = randomUUID(), userId, name, baseUrl, notes = null, authAck = false }) {
      if (!isReady) throw new DatabaseOperationError();
      checkCapacity('api_profiles', tables.profiles, { userId, userLimit: USER_RESOURCE_LIMITS.api_profiles });
      const record = {
        id,
        userId,
        user_id: userId,
        name,
        baseUrl,
        base_url: baseUrl,
        notes: notes ?? null,
        authAck: Boolean(authAck),
        auth_ack: Boolean(authAck),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      tables.profiles.set(id, record);
      return { ...record };
    },

    async listApiProfiles({ userId } = {}) {
      if (!isReady) throw new DatabaseOperationError();
      const all = [...tables.profiles.values()];
      return userId !== undefined ? all.filter((p) => p.userId === userId) : all;
    },

    async getApiProfile(id, { userId } = {}) {
      if (!isReady) throw new DatabaseOperationError();
      const p = tables.profiles.get(id);
      if (!p) return null;
      if (userId !== undefined && p.userId !== userId) return null;
      return { ...p };
    },

    async deleteApiProfile(id, { userId } = {}) {
      if (!isReady) throw new DatabaseOperationError();
      const p = tables.profiles.get(id);
      if (!p) return false;
      if (userId !== undefined && p.userId !== userId) return false;
      tables.profiles.delete(id);

      // Cascade delete imports, snapshots, policies
      for (const [impId, imp] of [...tables.imports.entries()]) {
        if (imp.profileId === id || imp.profile_id === id) {
          tables.imports.delete(impId);
        }
      }
      for (const [snapId, snap] of [...tables.snapshots.entries()]) {
        if (snap.profileId === id) {
          tables.snapshots.delete(snapId);
        }
      }
      for (const [policyId, policy] of tables.policies) {
        if (policy.profileId === id) tables.policies.delete(policyId);
      }
      return true;
    },

    // --- Observation Imports ---
    async createObservationImport({ id = randomUUID(), profileId, format, trace, records }) {
      if (!isReady) throw new DatabaseOperationError();
      const profile = tables.profiles.get(profileId);
      if (!profile) throw new DatabaseOperationError();
      checkCapacity('api_observation_imports', tables.imports, {
        userId: profile.userId,
        userLimit: USER_RESOURCE_LIMITS.api_observation_imports,
        profileId,
        profileLimit: PROFILE_IMPORT_LIMIT,
        ownerOf: (record) => tables.profiles.get(record.profileId)?.userId,
      });
      const record = {
        id,
        profileId,
        profile_id: profileId,
        source_format: format,
        observation_count: records.length,
        trace,
        records,
        created_at: new Date(),
      };
      tables.imports.set(id, record);
      return importSummary(record);
    },

    async getObservationImport(id) {
      if (!isReady) throw new DatabaseOperationError();
      const imp = tables.imports.get(id);
      return imp ? { ...importSummary(imp), trace: imp.trace, records: imp.records } : null;
    },

    async countObservationImports(profileId) { return (await this.listObservationImports(profileId)).length; },
    async listObservationImports(profileId) {
      if (!isReady) throw new DatabaseOperationError();
      return [...tables.imports.values()]
        .filter((item) => item.profileId === profileId)
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        .slice(0, 100)
        .map(importSummary);
    },

    async deleteObservationImport(id, profileId) {
      if (!isReady) throw new DatabaseOperationError();
      const imp = tables.imports.get(id);
      if (!imp) return false;
      if (profileId && imp.profileId !== profileId && imp.profile_id !== profileId) return false;
      return tables.imports.delete(id);
    },

    // --- Inspection Snapshots ---
    async createInspectionSnapshot({
      id = randomUUID(),
      profileId,
      userId,
      targetUrl,
      httpStatus,
      durationMs,
      rateLimitHeaders,
      rawHeaders,
      extractedLimits = null,
    }) {
      if (!isReady) throw new DatabaseOperationError();
      assertProfileOwner(profileId, userId);
      checkCapacity('inspection_snapshots', tables.snapshots, {
        userId, userLimit: USER_RESOURCE_LIMITS.inspection_snapshots,
        profileId, profileLimit: PROFILE_HISTORY_LIMITS.inspection_snapshots,
      });
      const snapshot = {
        id,
        profileId,
        userId,
        targetUrl,
        httpStatus,
        durationMs,
        rateLimitHeaders,
        rawHeaders,
        extractedLimits,
        createdAt: new Date(),
      };
      tables.snapshots.set(id, snapshot);
      return { ...snapshot };
    },

    async listInspectionSnapshots(profileId, { limit = 50 } = {}) {
      if (!isReady) throw new DatabaseOperationError();
      return [...tables.snapshots.values()]
        .filter((s) => s.profileId === profileId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, Math.min(limit, 100));
    },

    async getInspectionSnapshot(id) {
      if (!isReady) throw new DatabaseOperationError();
      const snap = tables.snapshots.get(id);
      return snap ? { ...snap } : null;
    },

    // --- Client Policies ---
    async saveClientPolicy({ id = randomUUID(), profileId, userId, recommendations, exportJson, markdownReport }) {
      if (!isReady) throw new DatabaseOperationError();
      assertProfileOwner(profileId, userId);
      checkCapacity('client_policies', tables.policies, {
        userId, userLimit: USER_RESOURCE_LIMITS.client_policies,
        profileId, profileLimit: PROFILE_HISTORY_LIMITS.client_policies,
      });
      const policy = {
        id,
        profileId,
        userId,
        recommendations,
        exportJson,
        markdownReport,
        createdAt: new Date(),
      };
      tables.policies.set(id, policy);
      return { ...policy };
    },

    async getClientPolicy(profileId) {
      if (!isReady) throw new DatabaseOperationError();
      const [policy] = [...tables.policies.values()].reverse()
        .filter((item) => item.profileId === profileId)
        .sort((a, b) => b.createdAt - a.createdAt);
      return policy ? { ...policy } : null;
    },

    async listClientPolicies(userId) {
      if (!isReady) throw new DatabaseOperationError();
      return [...tables.policies.values()].reverse()
        .filter((record) => userId === undefined || record.userId === userId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 100);
    },

    // --- Simulations ---
    async createSimulation({ id = randomUUID(), userId, model, parameters, trace }) {
      if (!isReady) throw new DatabaseOperationError();
      checkCapacity('simulation_runs', tables.simulations, { userId, userLimit: USER_ANALYSIS_LIMITS.simulation_runs });
      const record = { id, userId, model, parameters, trace, createdAt: new Date() };
      tables.simulations.set(id, record);
      return { id, createdAt: record.createdAt };
    },

    async getSimulation(id, userId) {
      if (!isReady) throw new DatabaseOperationError();
      const sim = tables.simulations.get(id);
      if (!sim) return null;
      if (userId && sim.userId !== userId) return null;
      return { ...sim };
    },

    // --- Inferences ---
    async createInference({ id = randomUUID(), userId, traceHash, candidateCount, evaluationCount, result }) {
      if (!isReady) throw new DatabaseOperationError();
      checkCapacity('inference_runs', tables.inferences, { userId, userLimit: USER_ANALYSIS_LIMITS.inference_runs });
      const record = {
        id,
        userId,
        traceHash,
        trace_hash: traceHash,
        candidateCount,
        evaluationCount,
        result,
        createdAt: new Date(),
      };
      tables.inferences.set(id, record);
      return { id, createdAt: record.createdAt };
    },

    async getInference(id, userId) {
      if (!isReady) throw new DatabaseOperationError();
      const inf = tables.inferences.get(id);
      if (!inf) return null;
      if (userId && inf.userId !== userId) return null;
      return { ...inf };
    },

    // --- Experiments ---
    async createExperiment({ id = randomUUID(), userId, traceHash, candidateCount, evaluationCount, result }) {
      if (!isReady) throw new DatabaseOperationError();
      checkCapacity('experiment_results', tables.experiments, { userId, userLimit: USER_ANALYSIS_LIMITS.experiment_results });
      const record = {
        id,
        userId,
        traceHash,
        trace_hash: traceHash,
        candidateCount,
        evaluationCount,
        result,
        createdAt: new Date(),
      };
      tables.experiments.set(id, record);
      return { id, createdAt: record.createdAt };
    },

    async getExperiment(id, userId) {
      if (!isReady) throw new DatabaseOperationError();
      const exp = tables.experiments.get(id);
      if (!exp) return null;
      if (userId && exp.userId !== userId) return null;
      return { ...exp };
    },

    // --- Benchmarks ---
    async createBenchmark({ id = randomUUID(), userId, seed, summary, trialCount }) {
      if (!isReady) throw new DatabaseOperationError();
      checkCapacity('benchmark_summaries', tables.benchmarks, { userId, userLimit: USER_ANALYSIS_LIMITS.benchmark_summaries });
      const record = { id, userId, seed, summary, trialCount, createdAt: new Date() };
      tables.benchmarks.set(id, record);
      return { id, createdAt: record.createdAt };
    },

    async listBenchmarks(limit = 10, userId) {
      if (!isReady) throw new DatabaseOperationError();
      return [...tables.benchmarks.values()]
        .filter((b) => !userId || b.userId === userId)
        .slice(0, limit);
    },

    async getBenchmark(id, userId) {
      if (!isReady) throw new DatabaseOperationError();
      const bm = tables.benchmarks.get(id);
      if (!bm) return null;
      if (userId && bm.userId !== userId) return null;
      return { ...bm };
    },

    // --- Analysis Deletions ---
    async deleteAnalysis(kind, id, userId) {
      if (!isReady) throw new DatabaseOperationError();
      const targetTable = { simulation: tables.simulations, inference: tables.inferences, experiment: tables.experiments, benchmark: tables.benchmarks }[kind];
      if (!targetTable) return false;
      const record = targetTable.get(id);
      if (!record || record.userId !== userId) return false;
      return targetTable.delete(id);
    },

    // --- Audit Events ---
    async recordAuditEvent({ id = randomUUID(), userId = null, action, details = {}, ipAddress = null }) {
      const event = { id, userId, action, details, ipAddress, createdAt: new Date() };
      tables.auditEvents.push(event);
      return event;
    },

    // --- Concurrency Leases ---
    async acquireConcurrencyLease({ leaseKey, ttlMs = 30_000, now = Date.now() }) {
      if (!isReady) throw new DatabaseOperationError();
      const existing = tables.leases.get(leaseKey);
      const isHeld = existing && existing.requestCount > 0 && existing.ownerToken && (now - existing.updatedAt < existing.ttlMs);

      if (isHeld) {
        return {
          allowed: false,
          remainingTtlMs: Math.max(0, existing.ttlMs - (now - existing.updatedAt)),
          durable: true,
        };
      }

      const ownerToken = randomUUID();
      const lease = {
        leaseKey,
        ownerToken,
        requestCount: 1,
        updatedAt: now,
        ttlMs,
      };
      tables.leases.set(leaseKey, lease);
      return { allowed: true, durable: true, ownerToken };
    },

    async renewConcurrencyLease({ leaseKey, ownerToken, ttlMs = 30_000, now = Date.now() }) {
      if (!isReady) throw new DatabaseOperationError();
      const lease = tables.leases.get(leaseKey);
      if (!lease || lease.ownerToken !== ownerToken || lease.requestCount !== 1) return false;
      if (now - lease.updatedAt >= lease.ttlMs) return false;
      lease.updatedAt = now;
      lease.ttlMs = ttlMs;
      return true;
    },

    async releaseConcurrencyLease({ leaseKey, ownerToken }) {
      if (!isReady) throw new DatabaseOperationError();
      const lease = tables.leases.get(leaseKey);
      if (!lease || lease.ownerToken !== ownerToken) return false;
      lease.requestCount = 0;
      lease.ownerToken = null;
      lease.updatedAt = 0;
      return true;
    },

    // --- Request Budgets ---
    async checkAndReserveBudgetBatch(checks, increment = 1) {
      if (!isReady) throw new DatabaseOperationError();
      let firstCurrent = 0;
      for (const [index, check] of checks.entries()) {
        const key = `${check.scopeType}:${check.scopeKey}:${check.windowType}:${new Date(check.windowStart).getTime()}`;
        const existing = tables.budgets.get(key);
        const currentCount = existing ? existing.requestCount : 0;
        if (index === 0) firstCurrent = currentCount;
        if (currentCount + increment > check.limit) {
          return {
            allowed: false,
            failedCheck: check,
            current: currentCount,
            limit: check.limit,
          };
        }
      }

      for (const check of checks) {
        const key = `${check.scopeType}:${check.scopeKey}:${check.windowType}:${new Date(check.windowStart).getTime()}`;
        const existing = tables.budgets.get(key) ?? { requestCount: 0 };
        existing.requestCount += increment;
        existing.updatedAt = new Date();
        tables.budgets.set(key, existing);
      }

      return { allowed: true, current: firstCurrent + increment };
    },

    async pruneRequestBudgets({ scopeType, before }) {
      if (!isReady) throw new DatabaseOperationError();
      const cutoff = new Date(before).getTime();
      let count = 0;
      for (const [key, budget] of [...tables.budgets.entries()]) {
        if (key.startsWith(`${scopeType}:`) && budget.updatedAt.getTime() < cutoff) {
          tables.budgets.delete(key);
          count += 1;
        }
      }
      return { count };
    },

    async getBudgetStatus({ scopeType, scopeKey, windowType, windowStart, limit }) {
      if (!isReady) throw new DatabaseOperationError();
      const key = `${scopeType}:${scopeKey}:${windowType}:${new Date(windowStart).getTime()}`;
      const existing = tables.budgets.get(key);
      const current = existing ? existing.requestCount : 0;
      return {
        scopeType,
        scopeKey,
        windowType,
        windowStart,
        current,
        limit,
        remaining: Math.max(0, limit - current),
      };
    },

    // --- Transaction & Advisory Lock Stubs ---
    async withTransaction(fn) {
      return fn(repository);
    },
    async withAdvisoryLock(_lockId, fn) {
      return fn();
    },
  };

  return repository;
}
