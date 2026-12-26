import { randomUUID } from 'node:crypto';
import { DatabaseAccountConflictError, DatabaseCapacityError, DatabaseOperationError } from './errors.js';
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

export const USER_ANALYSIS_LIMITS = Object.freeze({
  simulation_runs: 100,
  inference_runs: 100,
  experiment_results: 100,
  benchmark_summaries: 25,
});

export const USER_RESOURCE_LIMITS = Object.freeze({
  api_profiles: 20,
  api_observation_imports: 100,
  inspection_snapshots: 100,
  client_policies: 25,
});
export const PROFILE_HISTORY_LIMITS = Object.freeze({ inspection_snapshots: 30, client_policies: 10 });
export const PROFILE_IMPORT_LIMIT = 50;

async function safely(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof DatabaseCapacityError || error instanceof DatabaseAccountConflictError) throw error;
    throw new DatabaseOperationError(error?.message ?? 'Database operation failed');
  }
}

async function lockAuthUser(tx, email) {
  const rows = await tx.$queryRaw`
    SELECT id, password_hash, email_verified FROM users WHERE email = ${email} FOR UPDATE
  `;
  return rows[0] ?? null;
}

// Helper to determine if the given db parameter is a PrismaClient instance
function isPrismaClient(db) {
  return db && typeof db.$transaction === 'function' && typeof db.simulationRun !== 'undefined';
}

function requireOwnerId(userId) {
  if (typeof userId !== 'string' || !userId) throw new DatabaseOperationError('Analysis owner is required');
}

class BudgetReservationDenied extends Error {
  constructor(result) {
    super('Request budget exhausted');
    this.result = result;
  }
}

function budgetKey({ scopeType, scopeKey, windowType, windowStart }) {
  return JSON.stringify([scopeType, scopeKey, windowType, windowStart.toISOString()]);
}

async function reserveBudgetRow(db, check, increment) {
  const { scopeType, scopeKey, windowType, windowStart, limit } = check;
  const maxInt = 2_147_483_647;
  if (!Number.isInteger(increment) || increment < 1 || increment > maxInt
    || !Number.isInteger(limit) || limit < 0 || limit > maxInt) {
    throw new RangeError('Request budget increment and limit must fit a PostgreSQL integer');
  }
  if (increment <= limit) {
    // The conflict update locks this row and checks the current count under
    // that lock. Comparing against limit minus increment avoids int overflow.
    const [reserved] = await db.$queryRaw`
      INSERT INTO request_budgets (scope_type, scope_key, window_type, window_start, request_count, updated_at)
      VALUES (${scopeType}, ${scopeKey}, ${windowType}, ${windowStart}, ${increment}::integer, now())
      ON CONFLICT (scope_type, scope_key, window_type, window_start)
      DO UPDATE SET request_count = request_budgets.request_count + EXCLUDED.request_count, updated_at = now()
      WHERE request_budgets.request_count <= ${limit - increment}::integer
      RETURNING request_count
    `;
    if (reserved) return { allowed: true, current: reserved.request_count };
  }

  const existing = await db.requestBudget.findUnique({
    where: { scopeType_scopeKey_windowType_windowStart: { scopeType, scopeKey, windowType, windowStart } },
    select: { requestCount: true },
  });
  return { allowed: false, current: existing?.requestCount ?? 0 };
}

// Prisma and direct PostgreSQL writers for a table must hold the same lock.
function lockStorageTable(tx, table) {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(741927111, hashtext(${table}::text))`;
}

async function assertOwnedHistoryCapacity(tx, model, { userId, profileId, globalLimit, userLimit, profileLimit }) {
  const profile = await tx.apiProfile.findFirst({ where: { id: profileId, userId }, select: { id: true } });
  if (!profile) throw new DatabaseOperationError();
  if (await model.count() >= globalLimit
    || await model.count({ where: { userId } }) >= userLimit
    || await model.count({ where: { profileId } }) >= profileLimit) {
    throw new DatabaseCapacityError();
  }
}

async function createBoundedDirectPg(pool, table, storageLimits, statement, values, { userId, userLimit, profileId, profileLimit, profileOwnerLimit } = {}) {
  try {
    return await withTransaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(741927111, hashtext($1::text))', [table]);
      const count = await client.query(`SELECT count(*)::bigint AS count FROM ${table}`);
      if (count.rows[0].count >= storageLimits[table]) throw new DatabaseCapacityError();
      if (userId) {
        const owned = await client.query(`SELECT count(*)::bigint AS count FROM ${table} WHERE user_id = $1`, [userId]);
        if (owned.rows[0].count >= userLimit) throw new DatabaseCapacityError();
      }
      if (profileId) {
        const profileCount = await client.query(`SELECT count(*)::bigint AS count FROM ${table} WHERE profile_id = $1`, [profileId]);
        if (profileCount.rows[0].count >= profileLimit) throw new DatabaseCapacityError();
        if (profileOwnerLimit) {
          const profile = await client.query('SELECT user_id FROM api_profiles WHERE id = $1', [profileId]);
          const ownerId = profile.rows[0]?.user_id;
          if (ownerId) {
            const owned = await client.query('SELECT count(*)::bigint AS count FROM api_observation_imports AS imports JOIN api_profiles AS profiles ON profiles.id = imports.profile_id WHERE profiles.user_id = $1', [ownerId]);
            if (owned.rows[0].count >= profileOwnerLimit) throw new DatabaseCapacityError();
          }
        }
      }
      return client.query(statement, values);
    });
  } catch (error) {
    if (error instanceof DatabaseCapacityError) throw error;
    throw new DatabaseOperationError();
  }
}

export function createRepositories(dbOrPool, { storageLimits = STORAGE_LIMITS, userAnalysisLimits = USER_ANALYSIS_LIMITS, userResourceLimits = USER_RESOURCE_LIMITS, profileImportLimit = PROFILE_IMPORT_LIMIT, profileHistoryLimits = PROFILE_HISTORY_LIMITS } = {}) {
  const limits = { ...STORAGE_LIMITS, ...storageLimits };
  const userLimits = { ...USER_ANALYSIS_LIMITS, ...userAnalysisLimits };
  const resourceLimits = { ...USER_RESOURCE_LIMITS, ...userResourceLimits };
  const historyLimits = { ...PROFILE_HISTORY_LIMITS, ...profileHistoryLimits };
  for (const table of Object.keys(profileHistoryLimits)) {
    if (!Object.hasOwn(PROFILE_HISTORY_LIMITS, table) || !Number.isSafeInteger(historyLimits[table]) || historyLimits[table] < 1) {
      throw new TypeError('Every per-profile history cap must be a positive safe integer');
    }
  }
  for (const key of Object.keys(userAnalysisLimits)) {
    if (!Object.hasOwn(USER_ANALYSIS_LIMITS, key) || !Number.isSafeInteger(userLimits[key]) || userLimits[key] < 1) {
      throw new TypeError('Every per-user analysis cap must be a positive safe integer');
    }
  }
  for (const table of Object.keys(storageLimits)) {
    if (!Number.isSafeInteger(limits[table]) || limits[table] < 1) {
      throw new TypeError('Every local storage cap must be a positive safe integer');
    }
  }
  for (const table of Object.keys(userResourceLimits)) {
    if (!Object.hasOwn(USER_RESOURCE_LIMITS, table) || !Number.isSafeInteger(resourceLimits[table]) || resourceLimits[table] < 1) {
      throw new TypeError('Every per-user resource cap must be a positive safe integer');
    }
  }
  if (!Number.isSafeInteger(profileImportLimit) || profileImportLimit < 1) {
    throw new TypeError('Per-profile import cap must be a positive safe integer');
  }

  const isPrisma = isPrismaClient(dbOrPool);
  const prisma = isPrisma ? dbOrPool : null;
  const pool = !isPrisma ? dbOrPool : null;

  return Object.freeze({
    // --- Simulation Runs ---
    async createSimulation({ id, userId, model, parameters, trace }) {
      requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await lockStorageTable(tx, 'simulation_runs');
            const count = await tx.simulationRun.count();
            if (count >= limits.simulation_runs) throw new DatabaseCapacityError();
            if (await tx.simulationRun.count({ where: { userId } }) >= userLimits.simulation_runs) throw new DatabaseCapacityError();
            const row = await tx.simulationRun.create({
              data: { id, userId, model, parameters, trace },
              select: { id: true, createdAt: true },
            });
            return { id: row.id, createdAt: row.createdAt };
          });
        }
        const result = await createBoundedDirectPg(pool, 'simulation_runs', limits,
          `INSERT INTO simulation_runs (id, model, parameters, trace, user_id)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)
           RETURNING id, created_at`,
          [id, model, JSON.stringify(parameters), JSON.stringify(trace), userId], { userId, userLimit: userLimits.simulation_runs },
        );
        return { id: result.rows[0].id, createdAt: result.rows[0].created_at };
      });
    },

    async getSimulation(id, userId) {
      requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          const row = await prisma.simulationRun.findFirst({ where: { id, userId } });
          return row ? { id: row.id, model: row.model, parameters: row.parameters, trace: row.trace, created_at: row.createdAt } : null;
        }
        const result = await pool.query(
          'SELECT id, model, parameters, trace, created_at FROM simulation_runs WHERE id = $1 AND user_id = $2',
          [id, userId],
        );
        return result.rows[0] ?? null;
      });
    },

    // --- Inference Runs ---
    async createInference({ id, userId, traceHash, candidateCount, evaluationCount, result: inferenceResult }) {
      requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await lockStorageTable(tx, 'inference_runs');
            const count = await tx.inferenceRun.count();
            if (count >= limits.inference_runs) throw new DatabaseCapacityError();
            if (await tx.inferenceRun.count({ where: { userId } }) >= userLimits.inference_runs) throw new DatabaseCapacityError();
            const row = await tx.inferenceRun.create({
              data: { id, userId, traceHash, candidateCount, evaluationCount, result: inferenceResult },
              select: { id: true, createdAt: true },
            });
            return { id: row.id, createdAt: row.createdAt };
          });
        }
        const result = await createBoundedDirectPg(pool, 'inference_runs', limits,
          `INSERT INTO inference_runs (id, trace_hash, candidate_count, evaluation_count, result, user_id)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)
           RETURNING id, created_at`,
          [id, traceHash, candidateCount, evaluationCount, JSON.stringify(inferenceResult), userId], { userId, userLimit: userLimits.inference_runs },
        );
        return { id: result.rows[0].id, createdAt: result.rows[0].created_at };
      });
    },

    async getInference(id, userId) {
      requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          const row = await prisma.inferenceRun.findFirst({ where: { id, userId } });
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
          'SELECT id, trace_hash, candidate_count, evaluation_count, result, created_at FROM inference_runs WHERE id = $1 AND user_id = $2',
          [id, userId],
        );
        return result.rows[0] ?? null;
      });
    },

    // --- Experiment Results ---
    async createExperiment({ id, userId, traceHash, candidateCount, evaluationCount, result: experimentResult }) {
      requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await lockStorageTable(tx, 'experiment_results');
            const count = await tx.experimentResult.count();
            if (count >= limits.experiment_results) throw new DatabaseCapacityError();
            if (await tx.experimentResult.count({ where: { userId } }) >= userLimits.experiment_results) throw new DatabaseCapacityError();
            const row = await tx.experimentResult.create({
              data: { id, userId, traceHash, candidateCount, evaluationCount, result: experimentResult },
              select: { id: true, createdAt: true },
            });
            return { id: row.id, createdAt: row.createdAt };
          });
        }
        const result = await createBoundedDirectPg(pool, 'experiment_results', limits,
          `INSERT INTO experiment_results (id, trace_hash, candidate_count, evaluation_count, result, user_id)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)
           RETURNING id, created_at`,
          [id, traceHash, candidateCount, evaluationCount, JSON.stringify(experimentResult), userId], { userId, userLimit: userLimits.experiment_results },
        );
        return { id: result.rows[0].id, createdAt: result.rows[0].created_at };
      });
    },

    async getExperiment(id, userId) {
      requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          const row = await prisma.experimentResult.findFirst({ where: { id, userId } });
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
          'SELECT id, trace_hash, candidate_count, evaluation_count, result, created_at FROM experiment_results WHERE id = $1 AND user_id = $2',
          [id, userId],
        );
        return result.rows[0] ?? null;
      });
    },

    // --- Benchmark Summaries ---
    async createBenchmark({ id, userId, seed, summary, trialCount }) {
      requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await lockStorageTable(tx, 'benchmark_summaries');
            const count = await tx.benchmarkSummary.count();
            if (count >= limits.benchmark_summaries) throw new DatabaseCapacityError();
            if (await tx.benchmarkSummary.count({ where: { userId } }) >= userLimits.benchmark_summaries) throw new DatabaseCapacityError();
            const row = await tx.benchmarkSummary.create({
              data: { id, userId, seed: BigInt(seed), trialCount, summary },
              select: { id: true, createdAt: true },
            });
            return { id: row.id, createdAt: row.createdAt };
          });
        }
        const result = await createBoundedDirectPg(pool, 'benchmark_summaries', limits,
          `INSERT INTO benchmark_summaries (id, seed, trial_count, summary, user_id)
           VALUES ($1, $2, $3, $4::jsonb, $5)
           RETURNING id, created_at`,
          [id, seed, trialCount, JSON.stringify(summary), userId], { userId, userLimit: userLimits.benchmark_summaries },
        );
        return { id: result.rows[0].id, createdAt: result.rows[0].created_at };
      });
    },

    async listBenchmarks(limit, userId) {
      requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          const rows = await prisma.benchmarkSummary.findMany({
            where: { userId },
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
           FROM benchmark_summaries WHERE user_id = $2 ORDER BY created_at DESC, id DESC LIMIT $1`,
          [limit, userId],
        );
        return result.rows.map((row) => ({ ...row, seed: Number(row.seed) }));
      });
    },

    async getBenchmark(id, userId) {
      requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          const row = await prisma.benchmarkSummary.findFirst({ where: { id, userId } });
          return row ? {
            id: row.id,
            seed: Number(row.seed),
            trial_count: row.trialCount,
            summary: row.summary,
            created_at: row.createdAt,
          } : null;
        }
        const result = await pool.query(
          'SELECT id, seed, trial_count, summary, created_at FROM benchmark_summaries WHERE id = $1 AND user_id = $2',
          [id, userId],
        );
        const row = result.rows[0];
        return row ? { ...row, seed: Number(row.seed) } : null;
      });
    },

    async deleteAnalysis(kind, id, userId) {
      requireOwnerId(userId);
      const models = {
        simulation: ['simulationRun', 'simulation_runs'],
        inference: ['inferenceRun', 'inference_runs'],
        experiment: ['experimentResult', 'experiment_results'],
        benchmark: ['benchmarkSummary', 'benchmark_summaries'],
      };
      const model = Object.hasOwn(models, kind) ? models[kind] : null;
      if (!model) throw new TypeError('Unknown analysis record type');
      return safely(async () => {
        if (prisma) return (await prisma[model[0]].deleteMany({ where: { id, userId } })).count > 0;
        const result = await pool.query(`DELETE FROM ${model[1]} WHERE id = $1 AND user_id = $2`, [id, userId]);
        return result.rowCount > 0;
      });
    },

    // --- API Profiles ---
    async createApiProfile({ id, userId, name, baseUrl, notes, authAck = false }) {
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await lockStorageTable(tx, 'api_profiles');
            const count = await tx.apiProfile.count();
            if (count >= limits.api_profiles) throw new DatabaseCapacityError();
            if (userId && await tx.apiProfile.count({ where: { userId } }) >= resourceLimits.api_profiles) throw new DatabaseCapacityError();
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
          'INSERT INTO api_profiles (id, user_id, name, base_url, notes, auth_ack) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, user_id AS "userId", name, base_url, notes, auth_ack, created_at',
          [id, userId ?? null, name, baseUrl ?? null, notes ?? null, Boolean(authAck)],
          { userId, userLimit: resourceLimits.api_profiles });
        return result.rows[0];
      });
    },

    async listApiProfiles({ userId } = {}) {
      if (userId !== undefined) requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          const where = userId !== undefined ? { userId } : {};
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
        const result = userId !== undefined
          ? await pool.query('SELECT id, user_id AS "userId", name, base_url, notes, auth_ack, created_at FROM api_profiles WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100', [userId])
          : await pool.query('SELECT id, user_id AS "userId", name, base_url, notes, auth_ack, created_at FROM api_profiles ORDER BY created_at DESC, id DESC LIMIT 100');
        return result.rows;
      });
    },

    async getApiProfile(id, { userId } = {}) {
      if (userId !== undefined) requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          const where = { id };
          if (userId !== undefined) where.userId = userId;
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
        const result = userId !== undefined
          ? await pool.query('SELECT id, user_id AS "userId", name, base_url, notes, auth_ack, created_at FROM api_profiles WHERE id = $1 AND user_id = $2', [id, userId])
          : await pool.query('SELECT id, user_id AS "userId", name, base_url, notes, auth_ack, created_at FROM api_profiles WHERE id = $1', [id]);
        return result.rows[0] ?? null;
      });
    },

    async deleteApiProfile(id, { userId } = {}) {
      if (userId !== undefined) requireOwnerId(userId);
      return safely(async () => {
        if (prisma) {
          const where = { id };
          if (userId !== undefined) where.userId = userId;
          const result = await prisma.apiProfile.deleteMany({ where });
          return result.count === 1;
        }
        const res = userId !== undefined
          ? await pool.query('DELETE FROM api_profiles WHERE id = $1 AND user_id = $2', [id, userId])
          : await pool.query('DELETE FROM api_profiles WHERE id = $1', [id]);
        return (res.rowCount ?? 0) > 0;
      });
    },

    // --- Observation Imports ---
    async createObservationImport({ id, profileId, format, trace, records }) {
      return safely(async () => {
        if (prisma) {
          return await prisma.$transaction(async (tx) => {
            await lockStorageTable(tx, 'api_observation_imports');
            const count = await tx.apiObservationImport.count();
            if (count >= limits.api_observation_imports) throw new DatabaseCapacityError();
            if (await tx.apiObservationImport.count({ where: { profileId } }) >= profileImportLimit) throw new DatabaseCapacityError();
            const profile = await tx.apiProfile.findUnique({ where: { id: profileId }, select: { userId: true } });
            if (profile?.userId && await tx.apiObservationImport.count({ where: { profile: { userId: profile.userId } } }) >= resourceLimits.api_observation_imports) {
              throw new DatabaseCapacityError();
            }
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
          [id, profileId, format, JSON.stringify(trace), JSON.stringify(records), records.length], { profileId, profileLimit: profileImportLimit, profileOwnerLimit: resourceLimits.api_observation_imports });
        return result.rows[0];
      });
    },

    async deleteObservationImport(id, profileId) {
      return safely(async () => {
        if (prisma) return (await prisma.apiObservationImport.deleteMany({ where: { id, profileId } })).count > 0;
        return (await pool.query('DELETE FROM api_observation_imports WHERE id = $1 AND profile_id = $2', [id, profileId])).rowCount > 0;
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

    async countObservationImports(profileId) {
      return safely(async () => {
        if (prisma) return prisma.apiObservationImport.count({ where: { profileId } });
        const result = await pool.query('SELECT count(*)::int AS count FROM api_observation_imports WHERE profile_id = $1', [profileId]);
        return result.rows[0].count;
      });
    },

    async listObservationImports(profileId) {
      return safely(async () => {
        if (prisma) {
          const rows = await prisma.apiObservationImport.findMany({
            select: { id: true, profileId: true, sourceFormat: true, observationCount: true, createdAt: true },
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
        const normalized = email.toLowerCase().trim();
        try {
          return await prisma.$transaction(async (tx) => {
            await lockStorageTable(tx, 'users');
            if (await tx.user.findUnique({ where: { email: normalized }, select: { id: true } })) throw new DatabaseAccountConflictError();
            if (await tx.user.count() >= limits.users) throw new DatabaseCapacityError();
            return tx.user.create({
              data: {
                id,
                email: normalized,
                passwordHash,
                emailVerified,
                emailVerifiedAt: emailVerified ? new Date() : null,
              },
            });
          });
        } catch (error) {
          if (error?.code === 'P2002' || error?.code === '23505') throw new DatabaseAccountConflictError();
          throw error;
        }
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

    async resolveGoogleIdentity({ provider, providerAccountId, email }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for account operations');
        const lookup = {
          where: { provider_providerAccountId: { provider, providerAccountId } },
          include: { user: true },
        };
        const existing = await prisma.account.findUnique(lookup);
        if (existing) return { user: existing.user, accountCreated: false, accountLinked: false };

        return prisma.$transaction(async (tx) => {
          await lockStorageTable(tx, 'users');
          const concurrent = await tx.account.findUnique(lookup);
          if (concurrent) return { user: concurrent.user, accountCreated: false, accountLinked: false };
          const normalized = email.toLowerCase().trim();
          let user = await tx.user.findUnique({ where: { email: normalized } });
          const accountCreated = !user;
          if (user && !user.emailVerified) return null;
          if (!user) {
            if (await tx.user.count() >= limits.users) throw new DatabaseCapacityError();
            user = await tx.user.create({ data: { email: normalized, emailVerified: true, emailVerifiedAt: new Date() } });
          }
          await tx.account.create({ data: { userId: user.id, provider, providerAccountId } });
          return { user, accountCreated, accountLinked: !accountCreated };
        });
      });
    },

    // --- Sessions ---
    async createSession({ id, sessionTokenHash, userId, expiresAt, ipAddress, userAgent, expectedPasswordHash, previousSessionTokenHash }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for session operations');
        return prisma.$transaction(async (tx) => {
          if (expectedPasswordHash !== undefined) {
            // Serialize password sign-in with password reset. A sign-in verified
            // before a reset may issue a session only if that hash is still current.
            const rows = await tx.$queryRaw`SELECT password_hash FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
            if (rows.length !== 1 || rows[0].password_hash !== expectedPasswordHash) return false;
          }
          const session = await tx.session.create({
            data: {
              id,
              sessionTokenHash,
              userId,
              expiresAt,
              ipAddress: ipAddress ?? null,
              userAgent: userAgent ?? null,
            },
          });
          if (previousSessionTokenHash) {
            await tx.session.updateMany({
              where: { sessionTokenHash: previousSessionTokenHash },
              data: { revokedAt: new Date() },
            });
          }
          return session;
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

    async touchSession(sessionTokenHash, { now, idleCutoff }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for session operations');
        const updated = await prisma.$executeRaw`
          UPDATE sessions
          SET last_activity_at = GREATEST(last_activity_at, ${now})
          WHERE session_token_hash = ${sessionTokenHash}
            AND revoked_at IS NULL AND expires_at > ${now} AND last_activity_at > ${idleCutoff}
        `;
        return updated === 1;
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
    async replaceAuthToken(kind, { tokenHash, email, expiresAt, expectedPasswordHash }) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        if (kind !== 'verification' && kind !== 'passwordReset') throw new DatabaseOperationError();
        const normalized = email.toLowerCase().trim();
        return prisma.$transaction(async (tx) => {
          const user = await lockAuthUser(tx, normalized);
          if (!user || (kind === 'verification' && user.email_verified)
            || (expectedPasswordHash !== undefined && user.password_hash !== expectedPasswordHash)) return false;
          const tokens = kind === 'verification' ? tx.verificationToken : tx.passwordResetToken;
          await tokens.deleteMany({ where: { email: normalized } });
          await tokens.create({ data: { tokenHash, email: normalized, expiresAt } });
          return true;
        });
      });
    },

    async verifyEmailWithToken(tokenHash) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return prisma.$transaction(async (tx) => {
          const record = await tx.verificationToken.findUnique({ where: { tokenHash } });
          if (!record) return null;
          const user = await lockAuthUser(tx, record.email);
          if (!user) return null;
          const now = new Date();
          const consumed = await tx.verificationToken.deleteMany({ where: { tokenHash, expiresAt: { gt: now } } });
          if (consumed.count !== 1) return null;
          await tx.user.updateMany({
            where: { id: user.id, emailVerified: false },
            data: { emailVerified: true, emailVerifiedAt: now },
          });
          await tx.verificationToken.deleteMany({ where: { email: record.email } });
          return user.id;
        });
      });
    },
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

    async resetPasswordWithToken(tokenHash, passwordHash, { ipAddress = null } = {}) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for token operations');
        return prisma.$transaction(async (tx) => {
          const record = await tx.passwordResetToken.findUnique({ where: { tokenHash } });
          if (!record) return false;
          const user = await lockAuthUser(tx, record.email);
          if (!user) return false;
          const consumed = await tx.passwordResetToken.deleteMany({
            where: { tokenHash, expiresAt: { gt: new Date() } },
          });
          if (consumed.count !== 1) return false;
          await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
          await tx.passwordResetToken.deleteMany({ where: { email: record.email } });
          await tx.session.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } });
          await tx.auditEvent.createMany({ data: [{ action: 'auth.password.reset', userId: user.id, ipAddress, details: {} }] });
          return true;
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
      requireOwnerId(userId);
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for inspection snapshot operations');
        return await prisma.$transaction(async (tx) => {
          await lockStorageTable(tx, 'inspection_snapshots');
          await assertOwnedHistoryCapacity(tx, tx.inspectionSnapshot, {
            userId,
            profileId,
            globalLimit: limits.inspection_snapshots,
            userLimit: resourceLimits.inspection_snapshots,
            profileLimit: historyLimits.inspection_snapshots,
          });
          return await tx.inspectionSnapshot.create({
            data: {
              id,
              profileId,
              userId,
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
        const result = await reserveBudgetRow(prisma, { scopeType, scopeKey, windowType, windowStart, limit }, increment);
        return { ...result, remaining: Math.max(0, limit - result.current), limit };
      });
    },

    async checkAndReserveBudgetBatch(checks, increment = 1) {
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for budget operations');
        if (!Array.isArray(checks) || checks.length === 0) throw new TypeError('Budget checks must be a nonempty array');
        const keyedChecks = new Map(checks.map((check) => [budgetKey(check), check]));
        if (keyedChecks.size !== checks.length) throw new TypeError('Budget checks must identify distinct windows');

        const reserve = async (db, check) => {
          const result = await reserveBudgetRow(db, check, increment);
          if (!result.allowed) {
            throw new BudgetReservationDenied({ ...result, failedCheck: check, limit: check.limit });
          }
          return result;
        };

        try {
          if (checks.length === 1) return await reserve(prisma, checks[0]);
          return await prisma.$transaction(async (tx) => {
            let firstCurrent;
            // All batches acquire their PostgreSQL row locks in the same order.
            // Throwing on a rejected scope rolls back every earlier reservation.
            for (const key of [...keyedChecks.keys()].sort()) {
              const check = keyedChecks.get(key);
              const result = await reserve(tx, check);
              if (check === checks[0]) firstCurrent = result.current;
            }
            return { allowed: true, current: firstCurrent };
          });
        } catch (error) {
          if (error instanceof BudgetReservationDenied) return error.result;
          throw error;
        }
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
        if (!prisma) throw new DatabaseOperationError('Durable lease storage is required');
        const ownerToken = randomUUID();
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
          const isHeld = existing && existing.requestCount > 0 && existing.ownerToken && (now - lastUpdated < ttlMs);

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
              ownerToken,
              updatedAt: new Date(now),
            },
            update: {
              requestCount: 1,
              ownerToken,
              updatedAt: new Date(now),
            },
          });

          return { allowed: true, durable: true, ownerToken };
        });
      });
    },

    async renewConcurrencyLease({ leaseKey, ownerToken, ttlMs = 30_000, now = Date.now() }) {
      return safely(async () => {
        if (!prisma || !ownerToken) return false;
        const result = await prisma.requestBudget.updateMany({
          where: { scopeType: 'concurrency_lease', scopeKey: leaseKey, windowType: 'active_lease', windowStart: new Date(0), ownerToken, requestCount: 1, updatedAt: { gt: new Date(now - ttlMs) } },
          data: { updatedAt: new Date(now) },
        });
        return result.count === 1;
      });
    },

    async releaseConcurrencyLease({ leaseKey, ownerToken }) {
      return safely(async () => {
        if (!prisma || !ownerToken) return false;
        const result = await prisma.requestBudget.updateMany({
          where: { scopeType: 'concurrency_lease', scopeKey: leaseKey, windowType: 'active_lease', windowStart: new Date(0), ownerToken, requestCount: 1 },
          data: { requestCount: 0, ownerToken: null, updatedAt: new Date(0) },
        });
        return result.count === 1;
      });
    },

    // --- Client Policies ---
    async saveClientPolicy({ id, profileId, userId, recommendations, exportJson, markdownReport }) {
      requireOwnerId(userId);
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for policy operations');
        return await prisma.$transaction(async (tx) => {
          await lockStorageTable(tx, 'client_policies');
          await assertOwnedHistoryCapacity(tx, tx.clientPolicy, {
            userId,
            profileId,
            globalLimit: limits.client_policies,
            userLimit: resourceLimits.client_policies,
            profileLimit: historyLimits.client_policies,
          });
          return await tx.clientPolicy.create({
            data: {
              id,
              profileId,
              userId,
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
      if (userId !== undefined) requireOwnerId(userId);
      return safely(async () => {
        if (!prisma) throw new DatabaseOperationError('Prisma client required for policy operations');
        const where = userId !== undefined ? { userId } : {};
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
        // createMany returns a count without RETURNING row data, so the
        // runtime database role needs INSERT but not SELECT on audit_events.
        return await prisma.auditEvent.createMany({
          data: [{
            id,
            userId: userId ?? null,
            action,
            details: details ?? {},
            ipAddress: ipAddress ?? null,
          }],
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
