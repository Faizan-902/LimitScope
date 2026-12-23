import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import handler from '../api/index.js';
import { disconnectPrisma } from '../src/db/prisma.js';
import { startServer } from '../src/server/index.js';
import { requireTestDatabase } from './support/test-database.js';

test('cold-start configuration failures return a retryable non-cacheable JSON error', async (t) => {
  const names = ['VERCEL', 'VERCEL_ENV', 'LIMITSCOPE_ACCESS_MODE'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  Object.assign(process.env, { VERCEL: '1', VERCEL_ENV: 'production', LIMITSCOPE_ACCESS_MODE: 'local-only' });
  const headers = {};
  let body;
  const response = {
    setHeader(name, value) { headers[name.toLowerCase()] = value; },
    end(value) { body = JSON.parse(value); },
  };
  await handler({ url: '/api/v1/health' }, response);
  assert.equal(response.statusCode, 503);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['retry-after'], '30');
  assert.equal(body.error.code, 'SERVICE_UNAVAILABLE');
  assert.equal(JSON.stringify(body).includes('LIMITSCOPE_ACCESS_MODE'), false);
});

test('hosted versioned probes distinguish process liveness from database failure', async () => {
  const environment = {
    VERCEL: '1', VERCEL_ENV: 'preview', LIMITSCOPE_ACCESS_MODE: 'hosted', NODE_ENV: 'test',
    APP_ORIGIN: 'https://limitscope.example.test', ALLOWED_ORIGINS: '',
    DATABASE_URL: 'postgresql://unused@127.0.0.1:1/limitscope_test?sslmode=verify-full',
    SMTP_HOST: 'smtp.example.test', SMTP_PORT: '465', SMTP_SECURE: 'true',
    SMTP_USER: 'test', SMTP_PASSWORD: 'test', EMAIL_FROM: 'test@example.test',
  };
  const previous = Object.fromEntries(Object.keys(environment).map((name) => [name, process.env[name]]));
  Object.assign(process.env, environment);
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await fetch(`${origin}/api/v1/HEALTH/?probe=true`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });
    const readiness = await fetch(`${origin}/api/v1/READY/`);
    assert.equal(readiness.status, 503);
    assert.equal((await readiness.json()).error.code, 'DATABASE_UNAVAILABLE');
    assert.ok(readiness.headers.get('x-request-id'), 'readiness response should come from Express');
    const api = await fetch(`${origin}/api/v1/auth/me`);
    assert.equal(api.status, 503);
    assert.deepEqual(await api.json(), { status: 'unavailable' });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await disconnectPrisma();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('Vercel static pages reject untrusted scripts and unnecessary device permissions', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const headers = config.headers.find((entry) => entry.source === '/(.*)').headers;
  const csp = headers.find((header) => header.key === 'Content-Security-Policy').value;
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /object-src 'none';/);
  assert.match(csp, /frame-ancestors 'self';/);
  assert.equal(csp.includes('unsafe-eval'), false);
  assert.equal(headers.find((header) => header.key === 'Permissions-Policy').value, 'camera=(), microphone=(), geolocation=()');
});

test('standalone shutdown waits for the server and removes signal listeners', async (t) => {
  const databaseUrl = requireTestDatabase(t);
  if (!databaseUrl) return;
  const temporary = createServer();
  await new Promise((resolve) => temporary.listen(0, '127.0.0.1', resolve));
  const port = temporary.address().port;
  await new Promise((resolve, reject) => temporary.close((error) => error ? reject(error) : resolve()));
  const sigint = process.listenerCount('SIGINT');
  const sigterm = process.listenerCount('SIGTERM');
  const previousExitCode = process.exitCode;
  const runtime = await startServer({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), DATABASE_URL: databaseUrl });
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(response.status, 200);
    await response.json();
    const closed = new Promise((resolve) => runtime.server.once('close', resolve));
    await Promise.all([runtime.shutdown('test'), runtime.shutdown('test')]);
    await closed;
    assert.equal(runtime.server.listening, false);
    assert.equal(process.listenerCount('SIGINT'), sigint);
    assert.equal(process.listenerCount('SIGTERM'), sigterm);
  } finally {
    await disconnectPrisma();
    process.exitCode = previousExitCode;
  }
});

test('standalone reset mail responds before SMTP and is drained during shutdown', { timeout: 5000 }, async (t) => {
  const databaseUrl = requireTestDatabase(t);
  if (!databaseUrl) return;
  const temporary = createServer();
  await new Promise((resolve) => temporary.listen(0, '127.0.0.1', resolve));
  const port = temporary.address().port;
  await new Promise((resolve, reject) => temporary.close((error) => error ? reject(error) : resolve()));
  const previousExitCode = process.exitCode;
  const { promise: delivery, resolve: finishDelivery } = Promise.withResolvers();
  const { promise: started, resolve: startDelivery } = Promise.withResolvers();
  const email = `standalone-reset-${randomUUID()}@example.test`;
  const runtime = await startServer({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), DATABASE_URL: databaseUrl }, {
    emailService: {
      async sendPasswordResetEmail() {
        startDelivery();
        await delivery;
      },
    },
  });
  let shutdown;
  try {
    await runtime.prisma.user.create({ data: { email } });
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/auth/forgot-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(1000),
    });
    assert.equal(response.status, 200);
    await response.json();
    await started;
    await runtime.prisma.passwordResetToken.deleteMany({ where: { email } });
    await runtime.prisma.user.deleteMany({ where: { email } });
    let shutdownFinished = false;
    const closed = new Promise((resolve) => runtime.server.once('close', resolve));
    shutdown = runtime.shutdown('test').then(() => { shutdownFinished = true; });
    await closed;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownFinished, false);
    finishDelivery();
    await shutdown;
  } finally {
    finishDelivery();
    await (shutdown ?? runtime.shutdown('test'));
    await disconnectPrisma();
    process.exitCode = previousExitCode;
  }
});
