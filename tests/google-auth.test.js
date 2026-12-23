import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createAuthMiddleware } from '../src/server/auth/middleware.js';
import { createAuthRouter } from '../src/server/routes/auth.js';
import {
  createPkcePair,
  generateGoogleAuthUrl,
  getGoogleOAuthClient,
  readGoogleOAuthConfig,
  verifyGoogleAuthCode,
} from '../src/server/auth/google.js';
import { getCookieOptions } from '../src/server/auth/session.js';

const GOOGLE_REDIRECT_URI = 'http://127.0.0.1:3000/api/v1/auth/google/callback';
const CONFIGURED_ENV = {
  GOOGLE_CLIENT_ID: 'mock-client-id.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'mock-client-secret',
  GOOGLE_REDIRECT_URI,
};
const TEST_CODE_VERIFIER = 'v'.repeat(43);

function fixtureRepository() {
  const accounts = new Map();
  const users = new Map();
  const sessions = new Map();
  const auditEvents = [];

  const findUserById = (id) => [...users.values()].find((user) => user.id === id) ?? null;

  return {
    accounts,
    users,
    sessions,
    auditEvents,
    async recordAuditEvent(event) {
      auditEvents.push(event);
      return event;
    },
    async findAccountByProvider({ provider, providerAccountId }) {
      const account = accounts.get(`${provider}:${providerAccountId}`);
      if (!account) return null;
      // Real repositories eager-load the owning user with the account.
      return { ...account, user: findUserById(account.userId) };
    },
    async createAccount(record) {
      accounts.set(`${record.provider}:${record.providerAccountId}`, record);
      return { ...record, user: findUserById(record.userId) };
    },
    async findUserByEmail(email) {
      return users.get(email) ?? null;
    },
    async createUser(record) {
      users.set(record.email, record);
      return record;
    },
    async resolveGoogleIdentity({ provider, providerAccountId, email }) {
      const account = await this.findAccountByProvider({ provider, providerAccountId });
      if (account) return { user: account.user, accountCreated: false, accountLinked: false };
      let user = users.get(email);
      const accountCreated = !user;
      if (user && !user.emailVerified) return null;
      if (!user) user = await this.createUser({ id: randomUUID(), email, emailVerified: true, passwordHash: null });
      await this.createAccount({ id: randomUUID(), userId: user.id, provider, providerAccountId });
      return { user, accountCreated, accountLinked: !accountCreated };
    },
    async createSession(record) {
      sessions.set(record.sessionTokenHash, record);
      if (record.previousSessionTokenHash) sessions.delete(record.previousSessionTokenHash);
      return record;
    },
    async findSessionByHash(hash) {
      return sessions.get(hash) ?? null;
    },
    async revokeSession(hash) {
      sessions.delete(hash);
    },
  };
}

function baseGooglePayload(overrides = {}) {
  return {
    iss: 'https://accounts.google.com',
    aud: 'mock-client-id.apps.googleusercontent.com',
    sub: 'google-subject-1',
    email: 'Person@Example.Test',
    email_verified: true,
    name: 'Test Person',
    ...overrides,
  };
}

// Builds a fake OAuth2 client plus a route-level google collaborator that runs
// the REAL verification code against it. The nonce is echoed exactly as the
// server generated it, just like Google does.
function createFakeGoogle({ payload = {} } = {}) {
  const captured = { state: null, nonce: null, codeChallenge: null, audience: null, codes: [], codeVerifiers: [] };

  const client = {
    async getToken(options) {
      if (typeof options === 'string') {
        captured.codes.push(options);
        captured.codeVerifiers.push(undefined);
      } else {
        captured.codes.push(options?.code);
        captured.codeVerifiers.push(options?.codeVerifier);
      }
      return { tokens: { id_token: 'fake-id-token' } };
    },
    async verifyIdToken({ audience }) {
      captured.audience = audience;
      return { getPayload: () => baseGooglePayload({ ...payload, nonce: captured.nonce }) };
    },
  };

  return {
    captured,
    generateGoogleAuthUrl({ state, nonce, codeChallenge }) {
      captured.state = state;
      captured.nonce = nonce;
      captured.codeChallenge = codeChallenge;
      return `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}&nonce=${encodeURIComponent(nonce)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`;
    },
    verifyGoogleAuthCode(args) {
      return verifyGoogleAuthCode({ ...args, client });
    },
  };
}

async function withTestServer(envOverrides, run, { google, frontendOrigin, allowedOrigins } = {}) {
  const origEnv = { ...process.env };
  for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI', 'APP_ORIGIN', 'NODE_ENV', 'LIMITSCOPE_ACCESS_MODE']) {
    delete process.env[key];
  }
  Object.assign(process.env, envOverrides);

  const repository = fixtureRepository();
  const authMiddleware = createAuthMiddleware(repository);
  const router = createAuthRouter({
    repository,
    authMiddleware,
    ...(google ? { google } : {}),
    ...(frontendOrigin ? { frontendOrigin } : {}),
    ...(allowedOrigins ? { allowedOrigins } : {}),
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(authMiddleware.authenticate);
  app.use('/api/v1/auth', router);
  app.use((err, _req, res, _next) => {
    res.status(err.status ?? 500).json({
      error: {
        code: err.code ?? 'INTERNAL_ERROR',
        message: err.message,
      },
    });
  });

  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/auth`;

  try {
    await run(base, repository);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    process.env = origEnv;
  }
}

function setCookies(response) {
  return response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie')];
}

function cookieHeader(response) {
  return setCookies(response).map((value) => value.split(';')[0]).join('; ');
}

function cookieNamed(response, name) {
  return setCookies(response).find((value) => value.startsWith(`${name}=`));
}

async function startGoogleFlow(base, { returnTo } = {}) {
  const query = returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : '';
  const response = await fetch(`${base}/google/url${query}`);
  const body = await response.json();
  const url = new URL(body.url);
  return { response, body, url, cookies: cookieHeader(response), state: url.searchParams.get('state') };
}

// --- Configuration and status ---

test('Google OAuth: status reports missing, partial, and complete configuration without leaking secrets', async () => {
  await withTestServer({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' }, async (base) => {
    const response = await fetch(`${base}/google/status`);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.configured, false);
    assert.equal(data.redirectUri, GOOGLE_REDIRECT_URI);
    assert.deepEqual(Object.keys(data).sort(), ['configured', 'redirectUri']);
  });

  // A client id without a secret is still unconfigured.
  await withTestServer({ GOOGLE_CLIENT_ID: CONFIGURED_ENV.GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET: '' }, async (base) => {
    const data = await (await fetch(`${base}/google/status`)).json();
    assert.equal(data.configured, false);
  });

  await withTestServer(CONFIGURED_ENV, async (base) => {
    const response = await fetch(`${base}/google/status`);
    const data = await response.json();
    assert.equal(data.configured, true);
    const raw = JSON.stringify(data);
    assert.ok(!raw.includes(CONFIGURED_ENV.GOOGLE_CLIENT_SECRET));
    assert.ok(!raw.includes(CONFIGURED_ENV.GOOGLE_CLIENT_ID));
  });
});

test('Google OAuth: redirect URI is explicit, APP_ORIGIN-derived, or the documented local default', () => {
  assert.equal(readGoogleOAuthConfig(CONFIGURED_ENV).redirectUri, GOOGLE_REDIRECT_URI);

  assert.equal(
    readGoogleOAuthConfig({ ...CONFIGURED_ENV, GOOGLE_REDIRECT_URI: ' https://custom.example.com/callback ' }).redirectUri,
    'https://custom.example.com/callback',
  );

  const derived = readGoogleOAuthConfig({
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    APP_ORIGIN: 'https://limitscope.vercel.app/',
  });
  assert.equal(derived.redirectUri, 'https://limitscope.vercel.app/api/v1/auth/google/callback');

  // VERCEL_URL is never used to infer a public origin. Hosted startup already
  // requires APP_ORIGIN; without it or an explicit redirect URI, this helper
  // only exposes the local development default.
  const hosted = readGoogleOAuthConfig({
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    LIMITSCOPE_ACCESS_MODE: 'hosted',
    VERCEL_URL: 'limitscope-preview.vercel.app',
  });
  assert.equal(hosted.redirectUri, GOOGLE_REDIRECT_URI);

  // An explicit GOOGLE_REDIRECT_URI always wins.
  const explicit = readGoogleOAuthConfig({
    ...CONFIGURED_ENV,
    LIMITSCOPE_ACCESS_MODE: 'hosted',
    VERCEL_URL: 'limitscope-preview.vercel.app',
  });
  assert.equal(explicit.redirectUri, GOOGLE_REDIRECT_URI);

  const fallback = readGoogleOAuthConfig({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' });
  assert.equal(fallback.redirectUri, GOOGLE_REDIRECT_URI);

  // The URI handed to Google during token exchange must be the same one used
  // to build the authorization URL.
  const client = getGoogleOAuthClient(CONFIGURED_ENV);
  assert.equal(client.redirectUri, GOOGLE_REDIRECT_URI);
});

test('Google OAuth: the real authorization URL carries PKCE and the exact configured redirect URI', () => {
  const { codeVerifier, codeChallenge } = createPkcePair();
  assert.match(codeVerifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(codeChallenge, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(codeChallenge, codeVerifier);

  const url = new URL(generateGoogleAuthUrl({ state: 'state-value', nonce: 'nonce-value', codeChallenge, env: CONFIGURED_ENV }));
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.pathname, '/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('redirect_uri'), GOOGLE_REDIRECT_URI);
  assert.equal(url.searchParams.get('client_id'), CONFIGURED_ENV.GOOGLE_CLIENT_ID);
  assert.equal(url.searchParams.get('state'), 'state-value');
  assert.equal(url.searchParams.get('nonce'), 'nonce-value');
  assert.equal(url.searchParams.get('scope'), 'openid email profile');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('access_type'), null, 'refresh tokens are not requested');
  assert.equal(url.searchParams.get('code_challenge'), codeChallenge);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');

  assert.throws(() => generateGoogleAuthUrl({ state: '', nonce: 'n', codeChallenge, env: CONFIGURED_ENV }), /state value is required/);
  assert.throws(() => generateGoogleAuthUrl({ state: 's', nonce: '', codeChallenge, env: CONFIGURED_ENV }), /nonce value is required/);
  assert.throws(() => generateGoogleAuthUrl({ state: 's', nonce: 'n', env: CONFIGURED_ENV }), /PKCE challenge is required/);
});

test('Google OAuth: authorization URL endpoint uses server-generated values and HttpOnly cookies', async () => {
  const google = createFakeGoogle();
  await withTestServer(CONFIGURED_ENV, async (base) => {
    const first = await startGoogleFlow(base);
    assert.equal(first.response.status, 200);
    assert.ok(first.state && first.state.length >= 32);
    assert.ok(first.url.searchParams.get('nonce'));
    // Only the URL is returned; state/nonce stay in HttpOnly cookies and the URL.
    assert.deepEqual(Object.keys(first.body), ['url']);

    const stateCookie = cookieNamed(first.response, 'oauth_state');
    const nonceCookie = cookieNamed(first.response, 'oauth_nonce');
    const pkceCookie = cookieNamed(first.response, 'oauth_pkce');
    assert.ok(stateCookie.includes('HttpOnly'));
    assert.ok(stateCookie.includes('SameSite=Lax'));
    assert.match(stateCookie, /Max-Age=600/, 'OAuth handshake cookies must expire after 10 minutes');
    assert.ok(nonceCookie.includes('HttpOnly'));
    assert.ok(pkceCookie.includes('HttpOnly'), 'the PKCE verifier must not be readable by scripts');
    assert.match(pkceCookie, /Max-Age=600/);
    assert.equal(first.url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(first.url.searchParams.get('code_challenge'));
    assert.equal(google.captured.codeChallenge, first.url.searchParams.get('code_challenge'));

    // A caller-supplied state must not be honoured.
    const attacker = await fetch(`${base}/google/url?state=attacker-chosen`);
    const attackerUrl = new URL((await attacker.json()).url);
    assert.notEqual(attackerUrl.searchParams.get('state'), 'attacker-chosen');

    // Every initiation must use fresh values.
    const second = await startGoogleFlow(base);
    assert.notEqual(second.state, first.state);
    assert.notEqual(second.url.searchParams.get('nonce'), first.url.searchParams.get('nonce'));
  }, { google });
});

test('Google OAuth: hosted mode binds the handshake with __Host- cookies', async () => {
  const google = createFakeGoogle();
  await withTestServer({ ...CONFIGURED_ENV, LIMITSCOPE_ACCESS_MODE: 'hosted' }, async (base) => {
    const started = await startGoogleFlow(base);
    assert.ok(cookieNamed(started.response, '__Host-oauth_state'));
    assert.ok(cookieNamed(started.response, '__Host-oauth_nonce'));
    assert.ok(cookieNamed(started.response, '__Host-oauth_pkce'));
    assert.equal(cookieNamed(started.response, 'oauth_state'), undefined, 'the legacy name must not be issued');

    // A subdomain-planted legacy cookie cannot satisfy the handshake.
    const forged = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(started.state)}`, {
      headers: { cookie: `oauth_state=${started.state}; oauth_nonce=anything; oauth_pkce=${'v'.repeat(43)}` },
      redirect: 'manual',
    });
    assert.equal(forged.status, 302);
    assert.ok(forged.headers.get('location').includes('session%20expired%20or%20was%20invalid'));
  }, { google, frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: unconfigured environment refuses to build an authorization URL', async () => {
  await withTestServer({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' }, async (base) => {
    const response = await fetch(`${base}/google/url`);
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.equal(data.error.code, 'GOOGLE_AUTH_NOT_CONFIGURED');
  });
});

// --- ID token validation ---

async function expectRejection(args, pattern) {
  await assert.rejects(() => verifyGoogleAuthCode(args), pattern);
}

test('Google OAuth: state and nonce are mandatory and must match', async () => {
  const valid = {
    code: 'auth-code',
    state: 'state-value',
    expectedState: 'state-value',
    expectedNonce: 'nonce-value',
    codeVerifier: TEST_CODE_VERIFIER,
    env: CONFIGURED_ENV,
    client: {
      getToken: async () => ({ tokens: { id_token: 'fake' } }),
      verifyIdToken: async () => ({ getPayload: () => baseGooglePayload({ nonce: 'nonce-value' }) }),
    },
  };
  const identity = await verifyGoogleAuthCode(valid);
  assert.equal(identity.providerAccountId, 'google-subject-1');
  assert.equal(identity.email, 'person@example.test');

  // Missing state cookie must fail closed (previously the check was skipped).
  await expectRejection({ ...valid, expectedState: undefined }, /state parameter mismatch/);
  await expectRejection({ ...valid, state: undefined }, /state parameter mismatch/);
  await expectRejection({ ...valid, state: 'other-state' }, /state parameter mismatch/);

  // Missing nonce cookie must fail closed.
  await expectRejection({ ...valid, expectedNonce: undefined }, /nonce mismatch/);
  await expectRejection({ ...valid, expectedNonce: '' }, /nonce mismatch/);

  // An ID token without a nonce claim must fail closed (previously it passed).
  await expectRejection({
    ...valid,
    client: {
      getToken: async () => ({ tokens: { id_token: 'fake' } }),
      verifyIdToken: async () => ({ getPayload: () => baseGooglePayload({ nonce: undefined }) }),
    },
  }, /nonce mismatch/);

  await expectRejection({
    ...valid,
    client: {
      getToken: async () => ({ tokens: { id_token: 'fake' } }),
      verifyIdToken: async () => ({ getPayload: () => baseGooglePayload({ nonce: 'replayed-nonce' }) }),
    },
  }, /nonce mismatch/);

  // Token exchange and signature failures never echo provider details.
  await expectRejection({
    ...valid,
    client: { getToken: async () => { throw new Error('invalid_grant secret-provider-detail'); } },
  }, (error) => error.code === 'OAUTH_TOKEN_EXCHANGE_FAILED' && !/secret-provider-detail/.test(error.message));

  await expectRejection({
    ...valid,
    client: {
      getToken: async () => ({ tokens: { id_token: 'fake' } }),
      verifyIdToken: async () => { throw new Error('signature detail'); },
    },
  }, (error) => error.code === 'INVALID_ID_TOKEN' && !/signature detail/.test(error.message));
});

test('Google OAuth: the audience check can never be skipped', async () => {
  // An injected client without a configured client id must be rejected rather
  // than falling back to an undefined audience (which google-auth-library
  // treats as "do not verify the audience").
  await assert.rejects(() => verifyGoogleAuthCode({
    code: 'auth-code',
    state: 'state-value',
    expectedState: 'state-value',
    expectedNonce: 'nonce-value',
    codeVerifier: TEST_CODE_VERIFIER,
    env: { GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: 'secret' },
    client: {
      getToken: async () => ({ tokens: { id_token: 'fake' } }),
      verifyIdToken: async () => ({ getPayload: () => baseGooglePayload({ nonce: 'nonce-value' }) }),
    },
  }), (error) => error.code === 'GOOGLE_CLIENT_ID_MISSING');
});

test('Google OAuth: a PKCE verifier is mandatory and forwarded to the token exchange', async () => {
  const exchanges = [];
  const client = {
    async getToken(options) {
      exchanges.push(options);
      return { tokens: { id_token: 'fake' } };
    },
    async verifyIdToken() {
      return { getPayload: () => baseGooglePayload({ nonce: 'nonce-value' }) };
    },
  };
  const base = {
    code: 'auth-code',
    state: 'state-value',
    expectedState: 'state-value',
    expectedNonce: 'nonce-value',
    env: CONFIGURED_ENV,
    client,
  };

  await assert.rejects(
    () => verifyGoogleAuthCode(base),
    (error) => error.code === 'PKCE_MISSING',
  );
  await assert.rejects(
    () => verifyGoogleAuthCode({ ...base, codeVerifier: 'too-short' }),
    (error) => error.code === 'PKCE_MISSING',
  );
  assert.equal(exchanges.length, 0, 'no code may be exchanged without a verifier');

  const identity = await verifyGoogleAuthCode({ ...base, codeVerifier: TEST_CODE_VERIFIER });
  assert.equal(identity.providerAccountId, 'google-subject-1');
  assert.deepEqual(exchanges, [{ code: 'auth-code', codeVerifier: TEST_CODE_VERIFIER }]);
});

test('Google OAuth: issuer, subject, verified email, and audience are enforced', async () => {
  const withPayload = (payload) => ({
    code: 'auth-code',
    state: 'state-value',
    expectedState: 'state-value',
    expectedNonce: 'nonce-value',
    codeVerifier: TEST_CODE_VERIFIER,
    env: CONFIGURED_ENV,
    client: {
      getToken: async () => ({ tokens: { id_token: 'fake' } }),
      verifyIdToken: async ({ audience }) => {
        assert.equal(audience, CONFIGURED_ENV.GOOGLE_CLIENT_ID);
        return { getPayload: () => baseGooglePayload({ nonce: 'nonce-value', ...payload }) };
      },
    },
  });

  await assert.rejects(() => verifyGoogleAuthCode(withPayload({ iss: 'https://evil.example.com' })), /issuer is invalid/);
  await assert.rejects(() => verifyGoogleAuthCode(withPayload({ sub: '' })), /subject identifier/);
  await assert.rejects(() => verifyGoogleAuthCode(withPayload({ email_verified: false })), /verified email/);
  await assert.rejects(() => verifyGoogleAuthCode(withPayload({ email_verified: 'true' })), /verified email/);
  await assert.rejects(() => verifyGoogleAuthCode(withPayload({ email: '' })), /did not provide an email/);
  await assert.rejects(() => verifyGoogleAuthCode(withPayload({ email: 'not-an-email' })), /not valid/);

  const identity = await verifyGoogleAuthCode(withPayload({ email: '  MiXeD@Example.Test  ' }));
  assert.equal(identity.email, 'mixed@example.test');
});

// --- Callback behaviour ---

test('Google OAuth: cancellation returns the user to the frontend without a session', async () => {
  await withTestServer({ ...CONFIGURED_ENV, NODE_ENV: 'development' }, async (base, repository) => {
    const started = await startGoogleFlow(base);
    const cancelled = await fetch(
      `${base}/google/callback?error=access_denied&state=${encodeURIComponent(started.state)}&error_description=User%20denied%20access`,
      { headers: { cookie: started.cookies }, redirect: 'manual' },
    );
    assert.equal(cancelled.status, 302);
    const location = cancelled.headers.get('location');
    assert.ok(location.includes('page=auth'));
    assert.ok(location.includes('authError=Google%20sign-in%20was%20cancelled.'));
    assert.equal(cookieNamed(cancelled, 'limitscope_session'), undefined);
    assert.equal(repository.sessions.size, 0);

    // A code-less callback that carries this browser's state is also handled.
    const noCode = await fetch(`${base}/google/callback?state=${encodeURIComponent(started.state)}`, {
      headers: { cookie: started.cookies },
      redirect: 'manual',
    });
    assert.equal(noCode.status, 302);
    assert.ok(noCode.headers.get('location').includes('authError='));
    assert.equal(cookieNamed(noCode, 'limitscope_session'), undefined);
  }, { frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: error and code-less callbacks must carry the state issued to this browser', async () => {
  const google = createFakeGoogle();
  await withTestServer(CONFIGURED_ENV, async (base, repository) => {
    // Forged direct hits are not treated as cancellations.
    for (const query of ['?error=access_denied', '?error=server_error', '']) {
      const forged = await fetch(`${base}/google/callback${query}`, { redirect: 'manual' });
      assert.equal(forged.status, 302);
      assert.ok(forged.headers.get('location').includes('session%20expired%20or%20was%20invalid'));
      assert.equal(cookieNamed(forged, 'limitscope_session'), undefined);
    }

    // A real flow with a substituted state is rejected even on the error path,
    // but the genuine handshake cookies are left untouched so an unsolicited
    // callback cannot cancel a sign-in that is still in progress.
    const started = await startGoogleFlow(base);
    const swapped = await fetch(`${base}/google/callback?error=access_denied&state=attacker-state`, {
      headers: { cookie: started.cookies },
      redirect: 'manual',
    });
    assert.ok(swapped.headers.get('location').includes('session%20expired%20or%20was%20invalid'));
    assert.equal(cookieNamed(swapped, 'oauth_state'), undefined);
    assert.equal(cookieNamed(swapped, 'oauth_nonce'), undefined);
    assert.equal(repository.sessions.size, 0);
    assert.ok(repository.auditEvents.some(
      (event) => event.action === 'oauth.google.signin.failure' && event.details?.reason === 'STATE_MISMATCH',
    ), 'a forged callback must leave a failure audit event without identifying the caller');

    // The original handshake still completes after the forged callback.
    const completed = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(started.state)}`, {
      headers: { cookie: started.cookies },
      redirect: 'manual',
    });
    assert.equal(completed.headers.get('location'), 'http://127.0.0.1:3000/');
    assert.ok(cookieNamed(completed, 'limitscope_session'));
  }, { google, frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: unexpected failures still return the browser to the frontend', async () => {
  const google = createFakeGoogle();
  await withTestServer(CONFIGURED_ENV, async (base, repository) => {
    repository.createSession = async () => {
      const error = new Error('connection terminated');
      error.name = 'DatabaseOperationError';
      throw error;
    };

    const started = await startGoogleFlow(base);
    const callback = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(started.state)}`, {
      headers: { cookie: started.cookies },
      redirect: 'manual',
    });

    assert.equal(callback.status, 302, 'a browser must never land on a JSON error page');
    const location = callback.headers.get('location');
    assert.ok(location.startsWith('http://127.0.0.1:3000/?page=auth&authError='));
    assert.ok(!location.includes('connection%20terminated'), 'internal details must not reach the browser');
    assert.equal(cookieNamed(callback, 'limitscope_session'), undefined);
    const cleared = cookieNamed(callback, 'oauth_state');
    assert.match(cleared, /Expires=Thu, 01 Jan 1970|Max-Age=0/i);
  }, { google, frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: a callback without the state cookie fails closed and starts no session', async () => {
  const google = createFakeGoogle();
  await withTestServer(CONFIGURED_ENV, async (base, repository) => {
    const response = await fetch(`${base}/google/callback?code=auth-code&state=anything`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.ok(response.headers.get('location').includes('authError='));
    assert.equal(cookieNamed(response, 'limitscope_session'), undefined);
    assert.equal(repository.sessions.size, 0);
    assert.deepEqual(google.captured.codes, []);
  }, { google, frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: a successful callback links identity, rotates cookies, and redirects to the validated return origin', async () => {
  const google = createFakeGoogle();
  await withTestServer(CONFIGURED_ENV, async (base, repository) => {
    const started = await startGoogleFlow(base, { returnTo: 'http://127.0.0.1:5173' });
    assert.ok(cookieNamed(started.response, 'oauth_return'));

    const callback = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(started.state)}`, {
      headers: { cookie: started.cookies },
      redirect: 'manual',
    });

    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), 'http://127.0.0.1:5173/');

    const sessionCookie = cookieNamed(callback, 'limitscope_session');
    assert.ok(sessionCookie, 'session cookie must be set');
    assert.ok(sessionCookie.includes('HttpOnly'));
    assert.ok(sessionCookie.includes('SameSite=Lax'));
    assert.ok(sessionCookie.includes('Path=/'));
    assert.ok(cookieNamed(callback, 'limitscope_csrf'));

    // OAuth state/nonce/PKCE/return cookies are one-time and cleared.
    for (const name of ['oauth_state', 'oauth_nonce', 'oauth_pkce', 'oauth_return']) {
      const cleared = cookieNamed(callback, name);
      assert.ok(cleared, `${name} must be cleared`);
      assert.match(cleared, /Expires=Thu, 01 Jan 1970|Max-Age=0/i);
    }

    assert.equal(repository.sessions.size, 1);
    const user = repository.users.get('person@example.test');
    assert.ok(user, 'user should be provisioned from the verified Google identity');
    assert.equal(user.emailVerified, true);
    assert.equal(user.passwordHash, null);
    assert.ok(repository.accounts.get('google:google-subject-1'));
    assert.equal(google.captured.codes.length, 1);
    assert.equal(google.captured.audience, CONFIGURED_ENV.GOOGLE_CLIENT_ID);
    assert.match(google.captured.codeVerifiers[0], /^[A-Za-z0-9_-]{43}$/);

    const successAudit = repository.auditEvents.find((event) => event.action === 'oauth.google.signin.success');
    assert.ok(successAudit);
    assert.equal(successAudit.userId, user.id);
    assert.deepEqual(successAudit.details, { provider: 'google', accountCreated: true, accountLinked: false });
    const auditText = JSON.stringify(repository.auditEvents);
    assert.ok(!auditText.includes('person@example.test'), 'audit events must not contain email addresses');
    assert.ok(!auditText.includes('auth-code'), 'audit events must not contain authorization codes');
    assert.ok(!auditText.includes('fake-id-token'), 'audit events must not contain tokens');
    assert.ok(!auditText.includes(google.captured.codeVerifiers[0]), 'audit events must not contain the PKCE verifier');

    // Secrets never appear in the redirect.
    const location = callback.headers.get('location');
    assert.ok(!location.includes('auth-code'));
    assert.ok(!location.includes('fake-id-token'));
  }, {
    google,
    frontendOrigin: 'http://127.0.0.1:3000',
    allowedOrigins: ['http://127.0.0.1:5173'],
  });
});

test('Google OAuth: a repeat sign-in revokes the previous session before issuing a new one', async () => {
  const google = createFakeGoogle();
  await withTestServer(CONFIGURED_ENV, async (base, repository) => {
    const first = await startGoogleFlow(base);
    const firstCallback = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(first.state)}`, {
      headers: { cookie: first.cookies },
      redirect: 'manual',
    });
    const firstSessionCookie = cookieNamed(firstCallback, 'limitscope_session').split(';')[0];
    assert.ok(firstSessionCookie);
    assert.equal(repository.sessions.size, 1);
    const firstHash = [...repository.sessions.keys()][0];

    const second = await startGoogleFlow(base);
    const secondCallback = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(second.state)}`, {
      headers: { cookie: `${firstSessionCookie}; ${second.cookies}` },
      redirect: 'manual',
    });

    const secondSessionCookie = cookieNamed(secondCallback, 'limitscope_session').split(';')[0];
    assert.ok(secondSessionCookie);
    assert.notEqual(secondSessionCookie, firstSessionCookie);
    assert.equal(repository.sessions.size, 1, 'the pre-rotation session must be revoked');
    assert.equal(repository.sessions.has(firstHash), false);
  }, { google, frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: returnTo outside the allow-list cannot redirect off-site', async () => {
  const google = createFakeGoogle();
  await withTestServer(CONFIGURED_ENV, async (base) => {
    const started = await startGoogleFlow(base, { returnTo: 'https://attacker.example.com' });
    assert.equal(cookieNamed(started.response, 'oauth_return'), undefined, 'untrusted returnTo must not be stored');

    const callback = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(started.state)}`, {
      headers: { cookie: started.cookies },
      redirect: 'manual',
    });
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), 'http://127.0.0.1:3000/');

    // A forged oauth_return cookie is ignored as well.
    const forged = await fetch(`${base}/google/callback?code=auth-code&state=forged`, {
      headers: { cookie: 'oauth_return=https%3A%2F%2Fattacker.example.com' },
      redirect: 'manual',
    });
    assert.equal(forged.status, 302);
    assert.ok(forged.headers.get('location').startsWith('http://127.0.0.1:3000/'));
  }, { google, frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: an unverified local account with the same email is never auto-linked', async () => {
  const google = createFakeGoogle();
  await withTestServer(CONFIGURED_ENV, async (base, repository) => {
    repository.users.set('person@example.test', {
      id: 'existing-user',
      email: 'person@example.test',
      passwordHash: 'argon2-hash-of-attacker-chosen-password',
      emailVerified: false,
    });

    const started = await startGoogleFlow(base);
    const callback = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(started.state)}`, {
      headers: { cookie: started.cookies },
      redirect: 'manual',
    });

    assert.equal(callback.status, 302);
    assert.ok(callback.headers.get('location').includes('already%20exists'));
    assert.equal(cookieNamed(callback, 'limitscope_session'), undefined);
    assert.equal(repository.sessions.size, 0);
    assert.equal(repository.accounts.size, 0);
    assert.equal(repository.users.get('person@example.test').id, 'existing-user');
  }, { google, frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: a verified local account is linked instead of duplicated', async () => {
  const google = createFakeGoogle();
  await withTestServer(CONFIGURED_ENV, async (base, repository) => {
    repository.users.set('person@example.test', {
      id: 'verified-user',
      email: 'person@example.test',
      passwordHash: 'argon2-hash',
      emailVerified: true,
    });

    const started = await startGoogleFlow(base);
    const callback = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(started.state)}`, {
      headers: { cookie: started.cookies },
      redirect: 'manual',
    });

    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), 'http://127.0.0.1:3000/');
    assert.ok(cookieNamed(callback, 'limitscope_session'));
    assert.equal(repository.users.size, 1);
    assert.equal(repository.accounts.get('google:google-subject-1').userId, 'verified-user');
    assert.equal(repository.sessions.size, 1);
  }, { google, frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: unverified Google email is rejected before any account is created', async () => {
  const google = createFakeGoogle({ payload: { email_verified: false } });
  await withTestServer(CONFIGURED_ENV, async (base, repository) => {
    const started = await startGoogleFlow(base);
    const callback = await fetch(`${base}/google/callback?code=auth-code&state=${encodeURIComponent(started.state)}`, {
      headers: { cookie: started.cookies },
      redirect: 'manual',
    });

    assert.equal(callback.status, 302);
    assert.ok(callback.headers.get('location').includes('not%20been%20verified'));
    assert.equal(repository.users.size, 0);
    assert.equal(repository.sessions.size, 0);
  }, { google, frontendOrigin: 'http://127.0.0.1:3000' });
});

test('Google OAuth: the removed POST callback endpoint is no longer exposed', async () => {
  await withTestServer(CONFIGURED_ENV, async (base) => {
    const response = await fetch(`${base}/google/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'auth-code', state: 'state', nonce: 'nonce' }),
    });
    assert.equal(response.status, 404);
  });
});

test('Session cookies are secure outside local HTTP development', () => {
  const previous = process.env.LIMITSCOPE_ACCESS_MODE;
  try {
    delete process.env.LIMITSCOPE_ACCESS_MODE;
    const dev = getCookieOptions({ nodeEnv: 'development' });
    assert.equal(dev.httpOnly, true);
    assert.equal(dev.sameSite, 'lax');
    assert.equal(dev.secure, false);

    const production = getCookieOptions({ nodeEnv: 'production' });
    assert.equal(production.secure, true);
    process.env.LIMITSCOPE_ACCESS_MODE = 'local-only';
    assert.equal(getCookieOptions({ nodeEnv: 'production' }).secure, false);

    process.env.LIMITSCOPE_ACCESS_MODE = 'hosted';
    const hosted = getCookieOptions({ nodeEnv: 'development' });
    assert.equal(hosted.secure, true);

    // The local HTTP escape hatch must never weaken hosted cookies.
    process.env.COOKIE_INSECURE_DEV = 'true';
    assert.equal(getCookieOptions({ nodeEnv: 'development' }).secure, true);
    delete process.env.LIMITSCOPE_ACCESS_MODE;
    assert.equal(getCookieOptions({ nodeEnv: 'development' }).secure, false);
  } finally {
    delete process.env.COOKIE_INSECURE_DEV;
    if (previous === undefined) delete process.env.LIMITSCOPE_ACCESS_MODE;
    else process.env.LIMITSCOPE_ACCESS_MODE = previous;
  }
});
