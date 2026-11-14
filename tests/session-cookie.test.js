import assert from 'node:assert/strict';
import test from 'node:test';
import { createAuthMiddleware } from '../src/server/auth/middleware.js';
import {
  HOST_CSRF_COOKIE_NAME,
  HOST_SESSION_COOKIE_NAME,
  LEGACY_CSRF_COOKIE_NAME,
  LEGACY_SESSION_COOKIE_NAME,
  clearAuthCookies,
  extractSessionTokenDetails,
  getCsrfCookieName,
  getSessionCookieName,
  readCsrfToken,
  useHostPrefixedCookies,
} from '../src/server/auth/session.js';

async function withAccessMode(accessMode, run) {
  const previous = process.env.LIMITSCOPE_ACCESS_MODE;
  try {
    if (accessMode === undefined) delete process.env.LIMITSCOPE_ACCESS_MODE;
    else process.env.LIMITSCOPE_ACCESS_MODE = accessMode;
    return await run();
  } finally {
    if (previous === undefined) delete process.env.LIMITSCOPE_ACCESS_MODE;
    else process.env.LIMITSCOPE_ACCESS_MODE = previous;
  }
}

function sessionRepository() {
  const lookups = [];
  return {
    lookups,
    async findSessionByHash(hash) {
      lookups.push(hash);
      return { user: { id: 'user-1' }, expiresAt: new Date(Date.now() + 60_000) };
    },
  };
}

function runAuthenticate(middleware, request) {
  const written = [];
  const cleared = [];
  const response = {
    cookie: (name, value, options) => written.push({ name, value, options }),
    clearCookie: (name, options) => cleared.push({ name, options }),
  };
  return new Promise((resolve, reject) => {
    middleware.authenticate(request, response, (error) => {
      if (error) reject(error);
      else resolve({ request, written, cleared });
    });
  });
}

test('Cookie names: hosted mode uses __Host- and local mode keeps legacy names', async () => {
  await withAccessMode(undefined, () => {
    assert.equal(useHostPrefixedCookies(), false);
    assert.equal(getSessionCookieName(), LEGACY_SESSION_COOKIE_NAME);
    assert.equal(getCsrfCookieName(), LEGACY_CSRF_COOKIE_NAME);
  });

  await withAccessMode('hosted', () => {
    assert.equal(useHostPrefixedCookies(), true);
    assert.equal(getSessionCookieName(), HOST_SESSION_COOKIE_NAME);
    assert.equal(getCsrfCookieName(), HOST_CSRF_COOKIE_NAME);
  });
});

test('Cookie reads: hosted mode accepts only __Host- and ignores a planted legacy cookie', async () => {
  await withAccessMode('hosted', () => {
    const both = {
      cookies: {
        [HOST_SESSION_COOKIE_NAME]: 'host-token',
        [LEGACY_SESSION_COOKIE_NAME]: 'legacy-token',
        [HOST_CSRF_COOKIE_NAME]: 'host-csrf',
        [LEGACY_CSRF_COOKIE_NAME]: 'legacy-csrf',
      },
    };
    assert.deepEqual(extractSessionTokenDetails(both), { token: 'host-token', cookieName: HOST_SESSION_COOKIE_NAME });
    assert.deepEqual(readCsrfToken(both), { token: 'host-csrf', cookieName: HOST_CSRF_COOKIE_NAME });

    // A `Domain=` cookie planted by a sibling subdomain must not authenticate.
    const legacyOnly = {
      cookies: {
        [LEGACY_SESSION_COOKIE_NAME]: 'planted-token',
        [LEGACY_CSRF_COOKIE_NAME]: 'planted-csrf',
      },
    };
    assert.equal(extractSessionTokenDetails(legacyOnly), null);
    assert.equal(readCsrfToken(legacyOnly), null);

    const bearerOnly = { cookies: {}, get: (name) => (name === 'authorization' ? 'Bearer bearer-token' : undefined) };
    assert.deepEqual(extractSessionTokenDetails(bearerOnly), { token: 'bearer-token', cookieName: null });
  });
});

test('Cookie reads: local mode reads the legacy name', async () => {
  await withAccessMode(undefined, () => {
    const legacyOnly = {
      cookies: {
        [LEGACY_SESSION_COOKIE_NAME]: 'legacy-token',
        [LEGACY_CSRF_COOKIE_NAME]: 'legacy-csrf',
      },
    };
    assert.deepEqual(extractSessionTokenDetails(legacyOnly), { token: 'legacy-token', cookieName: LEGACY_SESSION_COOKIE_NAME });
    assert.deepEqual(readCsrfToken(legacyOnly), { token: 'legacy-csrf', cookieName: LEGACY_CSRF_COOKIE_NAME });
  });
});

test('Hosted authentication ignores a legacy session cookie and performs no lookup', async () => {
  await withAccessMode('hosted', async () => {
    const repository = sessionRepository();
    const middleware = createAuthMiddleware(repository);
    const request = {
      cookies: { [LEGACY_SESSION_COOKIE_NAME]: 'planted-token' },
      get: () => undefined,
    };

    const { written, cleared } = await runAuthenticate(middleware, request);
    assert.equal(request.user, null);
    assert.equal(repository.lookups.length, 0, 'a planted legacy token must not reach the database');
    assert.deepEqual(written, []);
    assert.deepEqual(cleared, []);
  });
});

test('Hosted authentication accepts a __Host- session without rewriting cookies', async () => {
  await withAccessMode('hosted', async () => {
    const repository = sessionRepository();
    const middleware = createAuthMiddleware(repository);
    const request = {
      cookies: {
        [HOST_SESSION_COOKIE_NAME]: 'host-token',
        [HOST_CSRF_COOKIE_NAME]: 'csrf-token',
      },
      get: () => undefined,
    };

    const { written, cleared } = await runAuthenticate(middleware, request);
    assert.equal(request.user.id, 'user-1');
    assert.equal(repository.lookups.length, 1);
    assert.deepEqual(written, []);
    assert.deepEqual(cleared, []);
  });
});

test('Cookie logout clears both the current and legacy names', () => {
  const cleared = [];
  clearAuthCookies({ clearCookie: (name, options) => cleared.push({ name, options }) });
  assert.deepEqual(cleared.map(({ name }) => name).sort(), [
    HOST_CSRF_COOKIE_NAME,
    HOST_SESSION_COOKIE_NAME,
    LEGACY_CSRF_COOKIE_NAME,
    LEGACY_SESSION_COOKIE_NAME,
  ].sort());
  assert.ok(cleared.every(({ options }) => options.path === '/'));

  // Browsers reject a `__Host-` deletion header that lacks Secure, which would
  // leave the session cookie alive after logout.
  const hostSessionClear = cleared.find(({ name }) => name === HOST_SESSION_COOKIE_NAME);
  const hostCsrfClear = cleared.find(({ name }) => name === HOST_CSRF_COOKIE_NAME);
  assert.equal(hostSessionClear.options.secure, true);
  assert.equal(hostSessionClear.options.httpOnly, true);
  assert.equal(hostCsrfClear.options.secure, true);
});
