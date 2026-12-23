import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { getPrismaClient, disconnectPrisma } from '../src/db/prisma.js';
import { createRepositories } from '../src/db/repositories.js';
import { readRuntimeConfig, readAllowedOrigins } from '../src/server/config.js';
import handler, { assertDeployedAccessMode, getApp } from '../api/index.js';
import { performOneShotInspection } from '../src/server/inspection/inspector.js';
import { createSharedRateLimitStore } from '../src/server/auth/rate-limit-store.js';
import { requireTestDatabase } from './support/test-database.js';

function validHostedEnvironment() {
  return {
    LIMITSCOPE_ACCESS_MODE: 'hosted',
    APP_ORIGIN: 'https://limitscope.vercel.app',
    NODE_ENV: 'production',
    SMTP_HOST: 'smtp.example.test',
    SMTP_PORT: '587',
    SMTP_SECURE: 'false',
    SMTP_USER: 'mailer',
    SMTP_PASSWORD: 'placeholder-password',
    EMAIL_FROM: 'LimitScope <no-reply@example.test>',
  };
}

test('Vercel configuration: vercel.json is present, valid JSON, and specifies correct routing', () => {
  assert.ok(existsSync('vercel.json'), 'vercel.json must exist in root');
  const raw = readFileSync('vercel.json', 'utf8');
  const config = JSON.parse(raw);

  assert.equal(config.version, 2);
  assert.deepEqual(config.crons, [{ path: '/api/internal/retention', schedule: '0 3 * * *' }]);
  assert.equal(config.outputDirectory, 'dist/client');
  assert.ok(config.buildCommand.includes('prisma generate'), 'Build command must generate Prisma Client');
  assert.ok(config.buildCommand.includes('npm run build'), 'Build command must build Vite frontend');

  // Verify function configuration
  assert.ok(config.functions?.['api/index.js'], 'api/index.js function must be configured');
  assert.equal(config.functions['api/index.js'].maxDuration, 300);
  assert.equal(config.functions['api/index.js'].memory, 1024);

  // Verify rewrites
  const rewrites = config.rewrites ?? [];
  const apiRewrite = rewrites.find((r) => r.source === '/api/(.*)');
  assert.ok(apiRewrite, 'Must have rewrite for /api/(.*)');
  assert.equal(apiRewrite.destination, '/api');

  const spaRewrite = rewrites.find((r) => r.destination === '/index.html');
  assert.ok(spaRewrite, 'Must have SPA fallback to /index.html');
  assert.ok(spaRewrite.source.includes('(?!api/)'), 'SPA rewrite must exclude /api/');
});

test('Vercel handler: api/index.js exports a callable handler and serves health & API requests', async (t) => {
  if (!requireTestDatabase(t)) return;
  assert.equal(typeof handler, 'function', 'Default export must be a function handler');
  const app = getApp();
  assert.ok(app, 'getApp must return an Express application instance');

  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health endpoint
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.deepEqual(healthJson, { status: 'ok' });
    assert.equal((await fetch(`${baseUrl}/health/`)).status, 200);

    // 2. Ready endpoint
    const readyRes = await fetch(`${baseUrl}/ready`);
    assert.equal(readyRes.status, 200);
    const readyJson = await readyRes.json();
    assert.deepEqual(readyJson, { status: 'ready' });

    // 3. Auth status returns unauthenticated
    const meRes = await fetch(`${baseUrl}/api/v1/auth/me`);
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.deepEqual(meJson, { authenticated: false, user: null });

    // 4. Protected API endpoint requires authentication
    const profilesRes = await fetch(`${baseUrl}/api/v1/api-profiles`);
    assert.equal(profilesRes.status, 401);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('Hosted mode configuration: enforces HTTPS origins, validates APP_ORIGIN, and rejects wildcards', () => {
  // 1. Valid hosted config
  const validHosted = readRuntimeConfig(validHostedEnvironment());
  assert.equal(validHosted.accessMode, 'hosted');
  assert.equal(validHosted.appOrigin, 'https://limitscope.vercel.app');
  assert.ok(validHosted.allowedOrigins.includes('https://limitscope.vercel.app'));
  assert.equal(validHosted.serveClient, false, 'Hosted mode delegates static serving to Vercel CDN');

  // 2. Reject HTTP in production hosted mode
  assert.throws(
    () => readRuntimeConfig({
      LIMITSCOPE_ACCESS_MODE: 'hosted',
      APP_ORIGIN: 'http://insecure-domain.com',
      NODE_ENV: 'production',
    }),
    /Hosted APP_ORIGIN must use HTTPS/
  );

  // 3. Reject trailing slashes in APP_ORIGIN
  assert.throws(
    () => readRuntimeConfig({
      LIMITSCOPE_ACCESS_MODE: 'hosted',
      APP_ORIGIN: 'https://limitscope.vercel.app/',
      NODE_ENV: 'production',
    }),
    /without trailing slash/
  );

  // 4. Reject wildcard in hosted ALLOWED_ORIGINS
  assert.throws(
    () => readAllowedOrigins('https://limitscope.vercel.app, *', { accessMode: 'hosted' }),
    /exact HTTPS origins/
  );
  assert.throws(
    () => readAllowedOrigins('http://127.0.0.1:5173', { accessMode: 'hosted' }),
    /exact HTTPS origins/
  );

  // 5. A platform preview URL is accepted only in the Vercel Preview environment.
  assert.throws(
    () => readRuntimeConfig({
      LIMITSCOPE_ACCESS_MODE: 'hosted',
      VERCEL_URL: 'limitscope-preview-abc.vercel.app',
      NODE_ENV: 'production',
    }),
    /APP_ORIGIN is required in hosted mode/,
  );

  const preview = readRuntimeConfig({
    ...validHostedEnvironment(),
    APP_ORIGIN: undefined,
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_URL: 'limitscope-preview-abc.vercel.app',
  });
  assert.equal(preview.appOrigin, 'https://limitscope-preview-abc.vercel.app');
  assert.equal(preview.publicOrigin, preview.appOrigin);
  assert.ok(preview.allowedOrigins.includes(preview.appOrigin));

  const explicit = readRuntimeConfig({
    ...validHostedEnvironment(), VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_URL: 'other.vercel.app',
  });
  assert.equal(explicit.appOrigin, 'https://limitscope.vercel.app');

  for (const hostname of ['limitscope.vercel.app.evil.test', 'limitscope.vercel.app/path', 'localhost', 'https://limitscope.vercel.app']) {
    assert.throws(() => readRuntimeConfig({
      ...validHostedEnvironment(), APP_ORIGIN: undefined, VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_URL: hostname,
    }), /APP_ORIGIN is required in hosted mode/);
  }
  assert.throws(() => readRuntimeConfig({
    ...validHostedEnvironment(), APP_ORIGIN: undefined, VERCEL: '1', VERCEL_ENV: 'production', VERCEL_URL: 'limitscope.vercel.app',
  }), /APP_ORIGIN is required in hosted mode/);
});

test('Prisma requires certificate verification and PgBouncer compatibility for hosted Neon', () => {
  const remote = 'postgresql://user:pass@ep-xyz.us-east-2.aws.neon.tech/limitscope';
  const pooled = remote.replace('ep-xyz.', 'ep-xyz-pooler.');
  const configure = (connectionString, options = {}) => getPrismaClient({ connectionString, nodeEnv: 'production', ...options });
  assert.throws(() => configure(remote), /sslmode=verify-full/);
  assert.throws(() => configure(`${remote}?sslmode=require`), /sslmode=verify-full/);
  assert.throws(() => configure(remote, { nodeEnv: 'development', accessMode: 'hosted' }), /sslmode=verify-full/);
  assert.throws(() => configure(`${pooled}?sslmode=verify-full`), /pgbouncer=true/);
  assert.ok(configure(`${pooled}?sslmode=verify-full&pgbouncer=true`));
  assert.ok(configure(`${remote}?sslmode=verify-full`));
  assert.ok(configure('postgresql://user:pass@[::1]:5432/limitscope'));
});

test('Durable distributed concurrency lease: acquires and releases across instances', async (t) => {
  if (!requireTestDatabase(t)) return;

  const prisma = getPrismaClient();
  const repo = createRepositories(prisma);
  const leaseKey = `test_lease_${Date.now()}`;

  try {
    // 1. Acquire lease
    const now = 1_000_000;
    const firstAcquire = await repo.acquireConcurrencyLease({ leaseKey, ttlMs: 5000, now });
    const initial = await prisma.requestBudget.findFirst({ where: { scopeKey: leaseKey } });
    assert.equal(initial.updatedAt.getTime(), now);
    assert.equal(firstAcquire.allowed, true);
    assert.equal(firstAcquire.durable, true);
    assert.ok(firstAcquire.ownerToken);

    // 2. Second concurrent acquire while active must be rejected
    const secondAcquire = await repo.acquireConcurrencyLease({ leaseKey, ttlMs: 5000, now: now + 1 });
    assert.equal(secondAcquire.allowed, false);
    assert.ok(secondAcquire.remainingTtlMs > 0);

    // 3. Release lease
    assert.equal(await repo.releaseConcurrencyLease({ leaseKey, ownerToken: firstAcquire.ownerToken }), true);

    // 4. Can acquire again after release
    const thirdAcquire = await repo.acquireConcurrencyLease({ leaseKey, ttlMs: 5000 });
    assert.equal(thirdAcquire.allowed, true);

    // Clean up
    assert.equal(await repo.releaseConcurrencyLease({ leaseKey, ownerToken: firstAcquire.ownerToken }), false);
    assert.equal(await repo.renewConcurrencyLease({ leaseKey, ownerToken: thirdAcquire.ownerToken, ttlMs: 5000 }), true);
    assert.equal(await repo.releaseConcurrencyLease({ leaseKey, ownerToken: thirdAcquire.ownerToken }), true);
    const expired = await repo.acquireConcurrencyLease({ leaseKey, ttlMs: 5000, now: 100000 });
    assert.equal(expired.allowed, true);
    const replacement = await repo.acquireConcurrencyLease({ leaseKey, ttlMs: 5000, now: 106000 });
    assert.equal(replacement.allowed, true);
    assert.equal(await repo.releaseConcurrencyLease({ leaseKey, ownerToken: expired.ownerToken }), false);
    assert.equal(await repo.renewConcurrencyLease({ leaseKey, ownerToken: expired.ownerToken, ttlMs: 5000, now: 106000 }), false);
    assert.equal(await repo.renewConcurrencyLease({ leaseKey, ownerToken: replacement.ownerToken, ttlMs: 5000, now: 106000 }), true);
    assert.equal(await repo.releaseConcurrencyLease({ leaseKey, ownerToken: replacement.ownerToken }), true);
  } finally {
    await prisma.requestBudget.deleteMany({ where: { scopeKey: leaseKey } }).catch(() => {});
    await disconnectPrisma();
  }
});

test('Vercel deployments refuse to run in local-only access mode', () => {
  assert.throws(
    () => assertDeployedAccessMode({ accessMode: 'local-only' }, { VERCEL: '1', VERCEL_ENV: 'production' }),
    /LIMITSCOPE_ACCESS_MODE=hosted/,
  );
  assert.throws(
    () => assertDeployedAccessMode({ accessMode: 'local-only' }, { VERCEL: '1', VERCEL_ENV: 'preview' }),
    /LIMITSCOPE_ACCESS_MODE=hosted/,
  );

  assert.doesNotThrow(() => assertDeployedAccessMode({ accessMode: 'hosted' }, { VERCEL: '1', VERCEL_ENV: 'production' }));
  // `vercel dev` and ordinary local runs are not deployed environments.
  assert.doesNotThrow(() => assertDeployedAccessMode({ accessMode: 'local-only' }, { VERCEL: '1', VERCEL_ENV: 'development' }));
  assert.doesNotThrow(() => assertDeployedAccessMode({ accessMode: 'local-only' }, {}));
});

test('Durable shared auth rate limiting: one fixed window across instances, and expired windows are prunable', async (t) => {
  if (!requireTestDatabase(t)) return;

  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const scopeKey = `test_auth_rate_${Date.now()}`;
  const windowMs = 60_000;
  const nowMs = Date.now();
  const windowStart = new Date(Math.floor(nowMs / windowMs) * windowMs);

  try {
    // Two stores model two serverless instances; both must observe one counter.
    const firstInstance = createSharedRateLimitStore({ repository, now: () => nowMs });
    const secondInstance = createSharedRateLimitStore({ repository, now: () => nowMs });

    const results = [];
    for (let i = 0; i < 3; i += 1) {
      results.push(await firstInstance.consume(scopeKey, { limit: 3, windowMs, now: nowMs }));
    }
    results.push(await secondInstance.consume(scopeKey, { limit: 3, windowMs, now: nowMs }));

    assert.deepEqual(results.map((result) => result.allowed), [true, true, true, false]);
    assert.equal(results[1].resetAt, windowStart.getTime() + windowMs);

    const removed = await repository.pruneRequestBudgets({ scopeType: 'auth_rate_limit', before: new Date(windowStart.getTime() + 1) });
    assert.ok(removed >= 1, 'expired auth windows must be prunable');
  } finally {
    await prisma.requestBudget.deleteMany({ where: { scopeKey } }).catch(() => {});
    await disconnectPrisma();
  }
});

test('Hosted active inspection release gate: disabled by default in hosted mode', async () => {
  const origAccessMode = process.env.LIMITSCOPE_ACCESS_MODE;
  const origEnableHosted = process.env.ENABLE_HOSTED_ACTIVE_INSPECTION;
  const origEnableOutbound = process.env.ENABLE_OUTBOUND_INSPECTION;

  try {
    process.env.LIMITSCOPE_ACCESS_MODE = 'hosted';
    process.env.ENABLE_HOSTED_ACTIVE_INSPECTION = 'false';
    process.env.ENABLE_OUTBOUND_INSPECTION = 'true';

    await assert.rejects(
      performOneShotInspection(null, {
        profileId: 'dummy',
        userId: 'dummy',
        targetUrl: 'https://example.com/api',
        authAck: true,
      }),
      /Active outbound inspection is disabled by default in hosted environments/
    );
  } finally {
    process.env.LIMITSCOPE_ACCESS_MODE = origAccessMode;
    process.env.ENABLE_HOSTED_ACTIVE_INSPECTION = origEnableHosted;
    process.env.ENABLE_OUTBOUND_INSPECTION = origEnableOutbound;
  }
});
