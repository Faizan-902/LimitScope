import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseConfigurationError } from '../src/db/errors.js';
import { createPool } from '../src/db/pool.js';
import { readAllowedOrigins, readPort, readRuntimeConfig } from '../src/server/config.js';

test('runtime defaults bind to loopback and use a finite local origin allowlist', () => {
  const config = readRuntimeConfig({});
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3000);
  assert.equal(config.accessMode, 'local-only');
  assert.equal(config.serveClient, false);
  assert.equal(config.trustProxy, false);
  assert.ok(config.allowedOrigins.includes('http://127.0.0.1:5173'));
});

test('standalone hosted mode trusts only the immediate peer in configured proxy subnets', () => {
  const environment = {
    LIMITSCOPE_ACCESS_MODE: 'hosted', APP_ORIGIN: 'https://app.example.test',
    SMTP_HOST: 'smtp.example.test', SMTP_PORT: '465', SMTP_SECURE: 'true',
    SMTP_USER: 'mailer', SMTP_PASSWORD: 'placeholder-password', EMAIL_FROM: 'no-reply@example.test',
  };
  const defaults = readRuntimeConfig(environment).trustProxy;
  assert.equal(defaults('::ffff:127.0.0.1', 0), true);
  assert.equal(defaults('198.51.100.1', 0), false);
  const trust = readRuntimeConfig({ ...environment, TRUSTED_PROXY_CIDRS: '192.0.2.0/24, 2001:db8:1::/48' }).trustProxy;
  assert.equal(trust('192.0.2.50', 0), true);
  assert.equal(trust('2001:db8:1::23', 0), true);
  assert.equal(trust('192.0.2.50', 1), false);
  assert.equal(trust('192.0.3.50', 0), false);
  assert.equal(trust('hostname', 0), false);
  for (const value of ['0.0.0.0/0', '::/0', '192.0.2.1/33', 'bad/24', '127.0.0.1', '192.0.2.0/24,']) {
    assert.throws(() => readRuntimeConfig({ ...environment, TRUSTED_PROXY_CIDRS: value }), /TRUSTED_PROXY_CIDRS/);
  }
});

test('the configured application port is always allowed as its own loopback browser origin', () => {
  const config = readRuntimeConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '4300' });
  assert.ok(config.allowedOrigins.includes('http://127.0.0.1:4300'));
});

test('runtime rejects remote binds, invalid origins, and production without explicit local-only mode', () => {
  assert.throws(() => readRuntimeConfig({ HOST: '0.0.0.0' }), /loopback address/);
  assert.throws(() => readRuntimeConfig({ HOST: '192.0.2.10' }), /loopback address/);
  assert.throws(() => readRuntimeConfig({ NODE_ENV: 'production' }), /ACCESS_MODE=local-only/);
  assert.throws(() => readRuntimeConfig({ NODE_ENV: 'staging' }), /NODE_ENV/);
  assert.throws(() => readAllowedOrigins('https://example.com'), /loopback origins/);
});

test('ports and exact local origins reject malformed values', () => {
  assert.equal(readPort('4312'), 4312);
  for (const port of ['0', '65536', '3.5', 'abc']) assert.throws(() => readPort(port), /PORT/);
  assert.deepEqual(readAllowedOrigins('http://localhost:5173,http://127.0.0.1:3000'), [
    'http://localhost:5173', 'http://127.0.0.1:3000',
  ]);
  assert.throws(() => readAllowedOrigins('http://localhost:3000/'), /loopback origins/);
});

test('application startup cannot construct a PostgreSQL pool without a database URL', () => {
  assert.throws(() => createPool({ connectionString: '' }), DatabaseConfigurationError);
});

test('the OAuth return origin is APP_ORIGIN, the served client origin, or the Vite dev origin', () => {
  assert.equal(
    readRuntimeConfig({ NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '3000', SERVE_CLIENT: 'true' }).frontendOrigin,
    'http://127.0.0.1:3000',
  );
  assert.equal(
    readRuntimeConfig({ NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '3000' }).frontendOrigin,
    'http://127.0.0.1:5173',
  );
  assert.equal(
    readRuntimeConfig({ NODE_ENV: 'development', APP_ORIGIN: 'http://127.0.0.1:5173', SERVE_CLIENT: 'true' }).frontendOrigin,
    'http://127.0.0.1:5173',
  );
  assert.equal(
    readRuntimeConfig({
      LIMITSCOPE_ACCESS_MODE: 'hosted',
      APP_ORIGIN: 'https://limitscope.vercel.app',
      SMTP_HOST: 'smtp.example.test',
      SMTP_PORT: '587',
      SMTP_SECURE: 'false',
      SMTP_USER: 'mailer',
      SMTP_PASSWORD: 'placeholder-password',
      EMAIL_FROM: 'LimitScope <no-reply@example.test>',
    }).frontendOrigin,
    'https://limitscope.vercel.app',
  );
});
