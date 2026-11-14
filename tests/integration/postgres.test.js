import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool } from '../../src/db/pool.js';
import { createRepositories } from '../../src/db/repositories.js';
import { REQUIRED_PRISMA_MIGRATIONS } from '../../src/db/readiness.js';
import { withTransaction } from '../../src/db/transaction.js';
import { getTestDatabaseUrl, requireTestDatabase } from '../support/test-database.js';

const hasTestDatabase = getTestDatabaseUrl() !== null;
const integration = hasTestDatabase ? test : test.skip;

integration('PostgreSQL Prisma-managed schema, repositories, constraints, and rollback', async (t) => {
  const connectionString = requireTestDatabase(t);
  if (!connectionString) return;
  const pool = createPool({ connectionString });
  const ids = { simulation: randomUUID(), inference: randomUUID(), experiment: randomUUID(), benchmark: randomUUID() };
  const profileId = randomUUID();
  const importId = randomUUID();
  try {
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
    await repositories.createSimulation({ id: ids.simulation, model: 'fixed-window', parameters: { limit: 1, windowMs: 100 }, trace });
    assert.equal((await repositories.getSimulation(ids.simulation)).trace.observations.length, 1);
    await repositories.createInference({ id: ids.inference, traceHash: 'a'.repeat(64), candidateCount: 1, evaluationCount: 1, result: { bestCandidates: [] } });
    assert.equal((await repositories.getInference(ids.inference)).candidate_count, 1);
    await repositories.createExperiment({ id: ids.experiment, traceHash: 'b'.repeat(64), candidateCount: 1, evaluationCount: 1, result: { schedules: [] } });
    assert.ok(await repositories.getExperiment(ids.experiment));
    await repositories.createBenchmark({ id: ids.benchmark, seed: 1, trialCount: 1, summary: { trialCount: 1 } });
    assert.equal((await repositories.listBenchmarks(1)).length, 1);
    assert.ok(await repositories.getBenchmark(ids.benchmark));

    await assert.rejects(pool.query(
      'INSERT INTO simulation_runs (id, model, parameters, trace) VALUES ($1, $2, $3::jsonb, $4::jsonb)',
      [randomUUID(), 'unsupported-model', '{}', JSON.stringify(trace)],
    ));
    const rollbackId = randomUUID();
    await assert.rejects(withTransaction(pool, async (client) => {
      await client.query('INSERT INTO benchmark_summaries (id, seed, trial_count, summary) VALUES ($1, 1, 1, $2::jsonb)', [rollbackId, '{}']);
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
    await pool.end();
  }
});
