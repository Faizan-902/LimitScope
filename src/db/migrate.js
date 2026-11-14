// Retired: Prisma migrations in prisma/migrations are the authoritative schema
// path. The previous SQL runner created a conflicting schema_migrations table
// and could not safely coexist with Prisma's _prisma_migrations history.
//
// This function is intentionally kept as a hard stop for any stale caller. It
// does not touch the database. Use `npx prisma migrate deploy` and
// `npx prisma migrate status` instead.
export async function runMigrations() {
  throw new Error(
    'Legacy SQL migration runner is retired. Prisma migrations are authoritative; use `npx prisma migrate deploy` and `npx prisma migrate status`.',
  );
}
