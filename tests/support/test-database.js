const TEST_DATABASE_NAME = /(?:^|[_-])test(?:[_-]|$)/i;

function readAllowlist(value) {
  return typeof value === 'string'
    ? value.split(',').map((entry) => entry.trim()).filter(Boolean)
    : [];
}

export function isTestDatabaseName(name, allowlist = []) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (allowlist.includes(name)) return true;
  return TEST_DATABASE_NAME.test(name);
}

export function validateTestDatabaseUrl(value, { allowlist = [] } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('LIMITSCOPE_TEST_DATABASE_URL is required for database-backed tests');
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('LIMITSCOPE_TEST_DATABASE_URL must be a valid PostgreSQL connection URL');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error('LIMITSCOPE_TEST_DATABASE_URL must use the PostgreSQL protocol');
  }

  let databaseName;
  try {
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  } catch {
    throw new Error('LIMITSCOPE_TEST_DATABASE_URL must contain a valid database name');
  }
  if (!databaseName) {
    throw new Error('LIMITSCOPE_TEST_DATABASE_URL must include a database name');
  }
  if (!isTestDatabaseName(databaseName, allowlist)) {
    throw new Error(
      `Refusing to use database "${databaseName}" for tests. `
      + 'Use a database whose name clearly contains a test marker, or add its exact name to LIMITSCOPE_TEST_DATABASE_ALLOWLIST.',
    );
  }

  return value;
}

export function getTestDatabaseUrl(environment = process.env) {
  const value = environment.LIMITSCOPE_TEST_DATABASE_URL;
  if (!value) return null;
  return validateTestDatabaseUrl(value, {
    allowlist: readAllowlist(environment.LIMITSCOPE_TEST_DATABASE_ALLOWLIST),
  });
}

// Database-backed tests must call this before constructing Prisma or a pg Pool.
// It deliberately never falls back to DATABASE_URL: importing Prisma loads the
// project's .env file, which may point at the development database.
export function requireTestDatabase(t, environment = process.env) {
  const url = getTestDatabaseUrl(environment);
  if (!url) {
    t.skip('LIMITSCOPE_TEST_DATABASE_URL is not set; refusing to use DATABASE_URL for tests');
    return null;
  }

  environment.DATABASE_URL = url;
  environment.DIRECT_URL = url;
  return url;
}
