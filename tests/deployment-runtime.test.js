import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import handler from '../api/index.js';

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
