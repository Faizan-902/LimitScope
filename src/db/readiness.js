export const REQUIRED_PRISMA_MIGRATIONS = Object.freeze([
  '001_create_run_records',
  '002_api_observations',
  '003_auth_and_platform',
  '004_analysis_ownership',
  '005_session_activity',
  '006_lease_ownership',
  '007_schema_alignment',
]);

export function assertRequiredMigrations(rows) {
  const applied = new Set(
    (Array.isArray(rows) ? rows : [])
      .filter((row) => row
        && row.finished_at !== null
        && row.finished_at !== undefined
        && row.rolled_back_at === null)
      .map((row) => row.migration_name),
  );
  const missing = REQUIRED_PRISMA_MIGRATIONS.filter((name) => !applied.has(name));
  if (missing.length > 0) {
    throw new Error(`Required Prisma migrations are not applied: ${missing.join(', ')}`);
  }
}

// Fixed migration names only: no caller input reaches the SQL text.
export function requiredMigrationsClause(placeholderStart = 1) {
  const placeholders = REQUIRED_PRISMA_MIGRATIONS.map((_, index) => `$${placeholderStart + index}`);
  return `migration_name IN (${placeholders.join(', ')})`;
}
