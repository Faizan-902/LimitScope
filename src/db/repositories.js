import { DatabaseCapacityError, DatabaseOperationError } from './errors.js';
import { REQUIRED_PRISMA_MIGRATIONS, assertRequiredMigrations, requiredMigrationsClause } from './readiness.js';
import { withTransaction } from './transaction.js';

export const STORAGE_LIMITS = Object.freeze({
  simulation_runs: 1_000,
  inference_runs: 1_000,
  experiment_results: 1_000,
  benchmark_summaries: 250,
  api_profiles: 100,
  api_observation_imports: 500,
  users: 5_000,
  inspection_snapshots: 10_000,
  client_policies: 1_000,
});

async function safely(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof DatabaseCapacityError) throw error;
    throw new DatabaseOperationError(error?.message ?? 'Database operation failed');
  }
}

// Helper to determine if the given db parameter is a PrismaClient instance
function isPrismaClient(db) {
  return db && typeof db.$transaction === 'function' && typeof db.simulationRun !== 'undefined';
}

async function createBoundedDirectPg(pool, table, storageLimits, statement, values) {
  try {
    return await withTransaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [741_927_111]);
      const count = await client.query(`SELECT count(*)::bigint AS count FROM ${table}`);
      if (count.rows[0].count >= storageLimits[table]) throw new DatabaseCapacityError();
      return client.query(statement, values);
    });
  } catch (error) {
    if (error instanceof DatabaseCapacityError) throw error;
    throw new DatabaseOperationError();
  }
}

export function createRepositories(dbOrPool, { storageLimits = STORAGE_LIMITS } = {}) {
  const limits = { ...STORAGE_LIMITS, ...storageLimits };
  for (const table of Object.keys(storageLimits)) {
    if (!Number.isSafeInteger(limits[table]) || limits[table] < 1) {
      throw new TypeError('Every local storage cap must be a positive safe integer');
    }
  }

  const isPrisma = isPrismaClient(dbOrPool);
  const prisma = isPrisma ? dbOrPool : null;
  const pool = !isPrisma ? dbOrPool : null;

  return Object.freeze({
    // --- Simulation Runs ---
    async createSimulation({ id, model, parameters, trace }) {
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927111)`;
            const count = await tx.simulationRun.count();
            if (count >= limits.simulation_runs) throw new DatabaseCapacityError();
            const row = await tx.simulationRun.create({
              data: { id, model, parameters, trace },
              select: { id: true, createdAt: true },
            });
            return { id: row.id, createdAt: row.createdAt };
          });
        }
        const result = await createBoundedDirectPg(pool, 'simulation_runs', limits,
          `INSERT INTO simulation_runs (id, model, parameters, trace)
           VALUES ($1, $2, $3::jsonb, $4::jsonb)
           RETURNING id, created_at`,
          [id, model, JSON.stringify(parameters), JSON.stringify(trace)],
        );
        return { id: result.rows[0].id, createdAt: result.rows[0].created_at };
      });
    },

    async getSimulation(id) {
      return safely(async () => {
        if (prisma) {
          const row = await prisma.simulationRun.findUnique({ where: { id } });
          return row ? { id: row.id, model: row.model, parameters: row.parameters, trace: row.trace, created_at: row.createdAt } : null;
        }
        const result = await pool.query(
          'SELECT id, model, parameters, trace, created_at FROM simulation_runs WHERE id = $1',
          [id],
        );
        return result.rows[0] ?? null;
      });
    },

    // --- Inference Runs ---
    async createInference({ id, traceHash, candidateCount, evaluationCount, result: inferenceResult }) {
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927111)`;
            const count = await tx.inferenceRun.count();
            if (count >= limits.inference_runs) throw new DatabaseCapacityError();
            const row = await tx.inferenceRun.create({
              data: { id, traceHash, candidateCount, evaluationCount, result: inferenceResult },
              select: { id: true, createdAt: true },
            });
            return { id: row.id, createdAt: row.createdAt };
          });
        }
        const result = await createBoundedDirectPg(pool, 'inference_runs', limits,
          `INSERT INTO inference_runs (id, trace_hash, candidate_count, evaluation_count, result)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           RETURNING id, created_at`,
          [id, traceHash, candidateCount, evaluationCount, JSON.stringify(inferenceResult)],
        );
        return { id: result.rows[0].id, createdAt: result.rows[0].created_at };
      });
    },

    async getInference(id) {
      return safely(async () => {
        if (prisma) {
          const row = await prisma.inferenceRun.findUnique({ where: { id } });
          return row ? {
            id: row.id,
            trace_hash: row.traceHash,
            candidate_count: row.candidateCount,
            evaluation_count: row.evaluationCount,
            result: row.result,
            created_at: row.createdAt,
          } : null;
        }
        const result = await pool.query(
          'SELECT id, trace_hash, candidate_count, evaluation_count, result, created_at FROM inference_runs WHERE id = $1',
          [id],
        );
        return result.rows[0] ?? null;
      });
    },

    // --- Experiment Results ---
    async createExperiment({ id, traceHash, candidateCount, evaluationCount, result: experimentResult }) {
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927111)`;
            const count = await tx.experimentResult.count();
            if (count >= limits.experiment_results) throw new DatabaseCapacityError();
            const row = await tx.experimentResult.create({
              data: { id, traceHash, candidateCount, evaluationCount, result: experimentResult },
              select: { id: true, createdAt: true },
            });
            return { id: row.id, createdAt: row.createdAt };
          });
        }
        const result = await createBoundedDirectPg(pool, 'experiment_results', limits,
          `INSERT INTO experiment_results (id, trace_hash, candidate_count, evaluation_count, result)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           RETURNING id, created_at`,
          [id, traceHash, candidateCount, evaluationCount, JSON.stringify(experimentResult)],
        );
        return { id: result.rows[0].id, createdAt: result.rows[0].created_at };
      });
    },

    async getExperiment(id) {
      return safely(async () => {
        if (prisma) {
          const row = await prisma.experimentResult.findUnique({ where: { id } });
          return row ? {
            id: row.id,
            trace_hash: row.traceHash,
            candidate_count: row.candidateCount,
            evaluation_count: row.evaluationCount,
            result: row.result,
            created_at: row.createdAt,
          } : null;
        }
        const result = await pool.query(
          'SELECT id, trace_hash, candidate_count, evaluation_count, result, created_at FROM experiment_results WHERE id = $1',
          [id],
        );
        return result.rows[0] ?? null;
      });
    },

    // --- Benchmark Summaries ---
    async createBenchmark({ id, seed, summary, trialCount }) {
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927111)`;
            const count = await tx.benchmarkSummary.count();
            if (count >= limits.benchmark_summaries) throw new DatabaseCapacityError();
            const row = await tx.benchmarkSummary.create({
              data: { id, seed: BigInt(seed), trialCount, summary },
              select: { id: true, createdAt: true },
            });
            return { id: row.id, createdAt: row.createdAt };
          });
        }
        const result = await createBoundedDirectPg(pool, 'benchmark_summaries', limits,
          `INSERT INTO benchmark_summaries (id, seed, trial_count, summary)
           VALUES ($1, $2, $3, $4::jsonb)
           RETURNING id, created_at`,
          [id, seed, trialCount, JSON.stringify(summary)],
        );
        return { id: result.rows[0].id, createdAt: result.rows[0].created_at };
      });
    },

    async listBenchmarks(limit) {
      return safely(async () => {
        if (prisma) {
          const rows = await prisma.benchmarkSummary.findMany({
            take: limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          });
          return rows.map((r) => ({
            id: r.id,
            seed: Number(r.seed),
            trial_count: r.trialCount,
            summary: r.summary,
            created_at: r.createdAt,
          }));
        }
        const result = await pool.query(
          `SELECT id, seed, trial_count, summary, created_at
           FROM benchmark_summaries ORDER BY created_at DESC, id DESC LIMIT $1`,
          [limit],
        );
        return result.rows;
      });
    },

    async getBenchmark(id) {
      return safely(async () => {
        if (prisma) {
          const row = await prisma.benchmarkSummary.findUnique({ where: { id } });
          return row ? {
            id: row.id,
            seed: Number(row.seed),
            trial_count: row.trialCount,
            summary: row.summary,
            created_at: row.createdAt,
          } : null;
        }
        const result = await pool.query(
          'SELECT id, seed, trial_count, summary, created_at FROM benchmark_summaries WHERE id = $1',
          [id],
        );
        return result.rows[0] ?? null;
      });
    },

    // --- API Profiles ---
    async createApiProfile({ id, userId, name, baseUrl, notes, authAck = false }) {
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927111)`;
            const count = await tx.apiProfile.count();
            if (count >= limits.api_profiles) throw new DatabaseCapacityError();
            const row = await tx.apiProfile.create({
              data: {
                id,
                userId: userId ?? null,
                name,
                baseUrl: baseUrl ?? null,
                notes: notes ?? null,
                authAck: Boolean(authAck),
              },
            });
            return {
              id: row.id,
              userId: row.userId,
              name: row.name,
              base_url: row.baseUrl,
              notes: row.notes,
              auth_ack: row.authAck,
              created_at: row.createdAt,
            };
          });
        }
        const result = await createBoundedDirectPg(pool, 'api_profiles', limits,
          'INSERT INTO api_profiles (id, name, base_url, notes) VALUES ($1, $2, $3, $4) RETURNING id, name, base_url, notes, created_at',
          [id, name, baseUrl, notes]);
        return result.rows[0];
      });
    },

    async listApiProfiles({ userId } = {}) {
      return safely(async () => {
        if (prisma) {
          const where = userId ? { userId } : {};
          const rows = await prisma.apiProfile.findMany({
            where,
            take: 100,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          });
          return rows.map((r) => ({
            id: r.id,
            userId: r.userId,
            name: r.name,
            base_url: r.baseUrl,
            notes: r.notes,
            auth_ack: r.authAck,
            created_at: r.createdAt,
          }));
        }
        return (await pool.query('SELECT id, name, base_url, notes, created_at FROM api_profiles ORDER BY created_at DESC, id DESC LIMIT 100')).rows;
      });
    },

    async getApiProfile(id, { userId } = {}) {
      return safely(async () => {
        if (prisma) {
          const where = { id };
          if (userId) where.userId = userId;
          const row = await prisma.apiProfile.findFirst({ where });
          return row ? {
            id: row.id,
            userId: row.userId,
            name: row.name,
            base_url: row.baseUrl,
            notes: row.notes,
            auth_ack: row.authAck,
            created_at: row.createdAt,
          } : null;
        }
        return (await pool.query('SELECT id, name, base_url, notes, created_at FROM api_profiles WHERE id = $1', [id])).rows[0] ?? null;
      });
    },

    async deleteApiProfile(id, { userId } = {}) {
      return safely(async () => {
        if (prisma) {
          const where = { id };
          if (userId) where.userId = userId;
          const existing = await prisma.apiProfile.findFirst({ where });
          if (!existing) return false;
          await prisma.apiProfile.delete({ where: { id } });
          return true;
        }
        const res = await pool.query('DELETE FROM api_profiles WHERE id = $1', [id]);
        return (res.rowCount ?? 0) > 0;
      });
    },

    // --- Observation Imports ---
    async createObservationImport({ id, profileId, format, trace, records }) {
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927111)`;
            const count = await tx.apiObservationImport.count();
            if (count >= limits.api_observation_imports) throw new DatabaseCapacityError();
            const row = await tx.apiObservationImport.create({
              data: {
                id,
                profileId,
                sourceFormat: format,
                trace,
                records,
                observationCount: records.length,
              },
            });
            return {
              id: row.id,
              profile_id: row.profileId,
              source_format: row.sourceFormat,
              observation_count: row.observationCount,
              created_at: row.createdAt,
            };
          });
        }
        const result = await createBoundedDirectPg(pool, 'api_observation_imports', limits,
          'INSERT INTO api_observation_imports (id, profile_id, source_format, trace, records, observation_count) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6) RETURNING id, profile_id, source_format, observation_count, created_at',
          [id, profileId, format, JSON.stringify(trace), JSON.stringify(records), records.length]);
        return result.rows[0];
      });
    },

    async getObservationImport(id) {
      return safely(async () => {
        if (prisma) {
          const row = await prisma.apiObservationImport.findUnique({ where: { id } });
          return row ? {
            id: row.id,
            profile_id: row.profileId,
            source_format: row.sourceFormat,
            trace: row.trace,
            records: row.records,
            observation_count: row.observationCount,
            created_at: row.createdAt,
          } : null;
        }
        return (await pool.query('SELECT id, profile_id, source_format, trace, records, observation_count, created_at FROM api_observation_imports WHERE id = $1', [id])).rows[0] ?? null;
      });
    },

    async listObservationImports(profileId) {
      return safely(async () => {
        if (prisma) {
          const rows = await prisma.apiObservationImport.findMany({
            where: { profileId },
            take: 100,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          });
          return rows.map((r) => ({
            id: r.id,
            profile_id: r.profileId,
            source_format: r.sourceFormat,
            observation_count: r.observationCount,
            created_at: r.createdAt,
          }));
        }
        return (await pool.query('SELECT id, profile_id, source_format, observation_count, created_at FROM api_observation_imports WHERE profile_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100', [profileId])).rows;
      });
    },

    // --- Users & Authentication ---
    async createUser({ id, email, passwordHash, emailVerified = false }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for user operations');
        return await prisma.user.create({
          data: {
            id,
            email: email.toLowerCase().trim(),
            passwordHash,
            emailVerified,
            emailVerifiedAt: emailVerified ? new Date() : null,
          },
        });
      });
    },

    async findUserByEmail(email) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for user operations');
        return await prisma.user.findUnique({
          where: { email: email.toLowerCase().trim() },
        });
      });
    },

    async findUserById(id) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for user operations');
        return await prisma.user.findUnique({
          where: { id },
        });
      });
    },

    async updateUserPassword(userId, passwordHash) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for user operations');
        return await prisma.user.update({
          where: { id: userId },
          data: { passwordHash },
        });
      });
    },

    async setUserEmailVerified(userId) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for user operations');
        return await prisma.user.update({
          where: { id: userId },
          data: { emailVerified: true, emailVerifiedAt: new Date() },
        });
      });
    },

    async createAccount({ id, userId, provider, providerAccountId }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for account operations');
        return await prisma.account.create({
          data: { id, userId, provider, providerAccountId },
        });
      });
    },

    async findAccountByProvider({ provider, providerAccountId }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for account operations');
        return await prisma.account.findUnique({
          where: { provider_providerAccountId: { provider, providerAccountId } },
          include: { user: true },
        });
      });
    },

    // --- Sessions ---
    async createSession({ id, sessionTokenHash, userId, expiresAt, ipAddress, userAgent }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for session operations');
        return await prisma.session.create({
          data: {
            id,
            sessionTokenHash,
            userId,
            expiresAt,
            ipAddress: ipAddress ?? null,
            userAgent: userAgent ?? null,
          },
        });
      });
    },

    async findSessionByHash(sessionTokenHash) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for session operations');
        return await prisma.session.findUnique({
          where: { sessionTokenHash },
          include: { user: true },
        });
      });
    },

    async revokeSession(sessionTokenHash) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for session operations');
        return await prisma.session.updateMany({
          where: { sessionTokenHash },
          data: { revokedAt: new Date() },
        });
      });
    },

    async revokeUserSessions(userId) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for session operations');
        return await prisma.session.updateMany({
          where: { userId },
          data: { revokedAt: new Date() },
        });
      });
    },

    // --- Tokens ---
    async createVerificationToken({ id, tokenHash, email, expiresAt }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return await prisma.verificationToken.create({
          data: { id, tokenHash, email: email.toLowerCase().trim(), expiresAt },
        });
      });
    },

    async findVerificationTokenByHash(tokenHash) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return await prisma.verificationToken.findUnique({
          where: { tokenHash },
        });
      });
    },

    async deleteVerificationToken(tokenHash) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return await prisma.verificationToken.deleteMany({
          where: { tokenHash },
        });
      });
    },

    async deleteVerificationTokensByEmail(email) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return await prisma.verificationToken.deleteMany({
          where: { email: email.toLowerCase().trim() },
        });
      });
    },

    async createPasswordResetToken({ id, tokenHash, email, expiresAt }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return await prisma.passwordResetToken.create({
          data: { id, tokenHash, email: email.toLowerCase().trim(), expiresAt },
        });
      });
    },

    async findPasswordResetTokenByHash(tokenHash) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return await prisma.passwordResetToken.findUnique({
          where: { tokenHash },
        });
      });
    },

    async deletePasswordResetToken(tokenHash) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return await prisma.passwordResetToken.deleteMany({
          where: { tokenHash },
        });
      });
    },

    async deletePasswordResetTokensByEmail(email) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return await prisma.passwordResetToken.deleteMany({
          where: { email: email.toLowerCase().trim() },
        });
      });
    },

    // --- Inspection Snapshots ---
    async createInspectionSnapshot({
      id,
      profileId,
      userId,
      targetUrl,
      httpStatus,
      durationMs,
      rateLimitHeaders,
      rawHeaders,
      extractedLimits,
    }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for inspection snapshot operations');
        return await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927111)`;
          const count = await tx.inspectionSnapshot.count();
          if (count >= limits.inspection_snapshots) throw new DatabaseCapacityError();
          return await tx.inspectionSnapshot.create({
            data: {
              id,
              profileId,
              userId: userId ?? null,
              targetUrl,
              httpStatus,
              durationMs,
              rateLimitHeaders,
              rawHeaders,
              extractedLimits: extractedLimits ?? null,
            },
          });
        });
      });
    },

    async listInspectionSnapshots(profileId, { limit = 50 } = {}) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for inspection snapshot operations');
        return await prisma.inspectionSnapshot.findMany({
          where: { profileId },
          take: Math.min(limit, 100),
          orderBy: { createdAt: 'desc' },
        });
      });
    },

    async getInspectionSnapshot(id) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for inspection snapshot operations');
        return await prisma.inspectionSnapshot.findUnique({ where: { id } });
      });
    },

    // --- Request Budgets (Atomic Accounting) ---
    async checkAndReserveBudget({ scopeType, scopeKey, windowType, windowStart, limit, increment = 1 }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for budget operations');
        return await prisma.$transaction(async (tx) => {
          const existing = await tx.requestBudget.findUnique({
            where: {
              scopeType_scopeKey_windowType_windowStart: {
                scopeType,
                scopeKey,
                windowType,
                windowStart,
              },
            },
          });
          const currentCount = existing ? existing.requestCount : 0;
          if (currentCount + increment > limit) {
            return {
              allowed: false,
              current: currentCount,
              remaining: Math.max(0, limit - currentCount),
              limit,
            };
          }
          const record = await tx.requestBudget.upsert({
            where: {
              scopeType_scopeKey_windowType_windowStart: {
                scopeType,
                scopeKey,
                windowType,
                windowStart,
              },
            },
            create: {
              scopeType,
              scopeKey,
              windowType,
              windowStart,
              requestCount: increment,
            },
            update: {
              requestCount: { increment },
            },
          });
          return {
            allowed: true,
            current: record.requestCount,
            remaining: Math.max(0, limit - record.requestCount),
            limit,
          };
        });
      });
    },

    async checkAndReserveBudgetBatch(checks, increment = 1) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for budget operations');
        return await prisma.$transaction(async (tx) => {
          // 1. Transactional advisory lock for budget reservation serialization
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927112)`;

          // 2. Read all existing budget rows and check bounds
          for (const check of checks) {
            const existing = await tx.requestBudget.findUnique({
              where: {
                scopeType_scopeKey_windowType_windowStart: {
                  scopeType: check.scopeType,
                  scopeKey: check.scopeKey,
                  windowType: check.windowType,
                  windowStart: check.windowStart,
                },
              },
            });
            const currentCount = existing ? existing.requestCount : 0;
            if (currentCount + increment > check.limit) {
              return {
                allowed: false,
                failedCheck: check,
                current: currentCount,
                limit: check.limit,
              };
            }
          }

          // 3. All checks passed: atomically upsert all checks in the same transaction
          for (const check of checks) {
            await tx.requestBudget.upsert({
              where: {
                scopeType_scopeKey_windowType_windowStart: {
                  scopeType: check.scopeType,
                  scopeKey: check.scopeKey,
                  windowType: check.windowType,
                  windowStart: check.windowStart,
                },
              },
              create: {
                scopeType: check.scopeType,
                scopeKey: check.scopeKey,
                windowType: check.windowType,
                windowStart: check.windowStart,
                requestCount: increment,
              },
              update: {
                requestCount: { increment },
              },
            });
          }

          return { allowed: true };
        });
      });
    },

    async pruneRequestBudgets({ scopeType, before }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for budget operations');
        const result = await prisma.requestBudget.deleteMany({
          where: {
            scopeType,
            windowStart: { lt: before },
          },
        });
        return result.count;
      });
    },

    async getBudgetStatus({ scopeType, scopeKey, windowType, windowStart, limit }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for budget operations');
        const existing = await prisma.requestBudget.findUnique({
          where: {
            scopeType_scopeKey_windowType_windowStart: {
              scopeType,
              scopeKey,
              windowType,
              windowStart,
            },
          },
        });
        const current = existing ? existing.requestCount : 0;
        return {
          current,
          limit,
          remaining: Math.max(0, limit - current),
        };
      });
    },

    // --- Distributed Concurrency Leases ---
    async acquireConcurrencyLease({ leaseKey, ttlMs = 30_000, now = Date.now() }) {
      return safely(async () => {
        if (!prisma) return { allowed: true, durable: false };
        const windowStart = new Date(0);
        return await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927113)`;
          const existing = await tx.requestBudget.findUnique({
            where: {
              scopeType_scopeKey_windowType_windowStart: {
                scopeType: 'concurrency_lease',
                scopeKey: leaseKey,
                windowType: 'active_lease',
                windowStart,
              },
            },
          });

          const lastUpdated = existing ? new Date(existing.updatedAt).getTime() : 0;
          const isHeld = existing && existing.requestCount > 0 && (now - lastUpdated < ttlMs);

          if (isHeld) {
            const remainingTtlMs = Math.max(0, ttlMs - (now - lastUpdated));
            return {
              allowed: false,
              remainingTtlMs,
              durable: true,
            };
          }

          await tx.requestBudget.upsert({
            where: {
              scopeType_scopeKey_windowType_windowStart: {
                scopeType: 'concurrency_lease',
                scopeKey: leaseKey,
                windowType: 'active_lease',
                windowStart,
              },
            },
            create: {
              scopeType: 'concurrency_lease',
              scopeKey: leaseKey,
              windowType: 'active_lease',
              windowStart,
              requestCount: 1,
            },
            update: {
              requestCount: 1,
              updatedAt: new Date(now),
            },
          });

          return { allowed: true, durable: true };
        });
      });
    },

    async releaseConcurrencyLease({ leaseKey }) {
      return safely(async () => {
        if (!prisma) return;
        const windowStart = new Date(0);
        await prisma.requestBudget.upsert({
          where: {
            scopeType_scopeKey_windowType_windowStart: {
              scopeType: 'concurrency_lease',
              scopeKey: leaseKey,
              windowType: 'active_lease',
              windowStart,
            },
          },
          create: {
            scopeType: 'concurrency_lease',
            scopeKey: leaseKey,
            windowType: 'active_lease',
            windowStart,
            requestCount: 0,
          },
          update: {
            requestCount: 0,
            updatedAt: new Date(0),
          },
        }).catch(() => {});
      });
    },

    // --- Client Policies ---
    async saveClientPolicy({ id, profileId, userId, recommendations, exportJson, markdownReport }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for policy operations');
        return await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(741927111)`;
          const count = await tx.clientPolicy.count();
          if (count >= limits.client_policies) throw new DatabaseCapacityError();
          return await tx.clientPolicy.create({
            data: {
              id,
              profileId,
              userId: userId ?? null,
              recommendations,
              exportJson,
              markdownReport,
            },
          });
        });
      });
    },

    async getClientPolicy(profileId) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for policy operations');
        return await prisma.clientPolicy.findFirst({
          where: { profileId },
          orderBy: { createdAt: 'desc' },
        });
      });
    },

    async listClientPolicies(userId) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for policy operations');
        const where = userId ? { userId } : {};
        return await prisma.clientPolicy.findMany({
          where,
          take: 100,
          orderBy: { createdAt: 'desc' },
        });
      });
    },

    // --- Audit Events ---
    async recordAuditEvent({ id, userId, action, details, ipAddress }) {
      return safely(async () => {
        if (!prisma) return null;
        return await prisma.auditEvent.create({
          data: {
            id,
            userId: userId ?? null,
            action,
            details: details ?? {},
            ipAddress: ipAddress ?? null,
          },
        });
      });
    },

    // --- Readiness Check ---
    async checkReady() {
      return safely(async () => {
        const clause = requiredMigrationsClause();
        const statement = `SELECT migration_name, finished_at, rolled_back_at
          FROM _prisma_migrations
          WHERE ${clause}`;
        const rows = prisma
          ? await prisma.$queryRawUnsafe(statement, ...REQUIRED_PRISMA_MIGRATIONS)
          : (await pool.query(statement, REQUIRED_PRISMA_MIGRATIONS)).rows;
        assertRequiredMigrations(rows);
        return true;
      });
    },
  });
}
