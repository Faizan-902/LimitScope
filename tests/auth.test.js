import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import express from 'express';
import cookieParser from 'cookie-parser';
import { getPrismaClient, disconnectPrisma } from '../src/db/prisma.js';
import { createRepositories } from '../src/db/repositories.js';
import { createAuthMiddleware } from '../src/server/auth/middleware.js';
import { createSharedRateLimitStore } from '../src/server/auth/rate-limit-store.js';
import { createAuthRouter } from '../src/server/routes/auth.js';
import { hashPassword, verifyPassword, validatePassword } from '../src/server/auth/password.js';
import { hashToken } from '../src/server/auth/tokens.js';
import { validateSession } from '../src/server/auth/session.js';
import { getSentMailLog, clearSentMailLog } from '../src/server/auth/email.js';
import { requireTestDatabase } from './support/test-database.js';

test('Authentication: Password hashing and validation with Argon2id', async () => {
  assert.throws(() => validatePassword('short'), /at least 8 characters/);
  assert.throws(() => validatePassword('        '), /cannot be only whitespace/);

  const hash = await hashPassword('CorrectHorseBatteryStaple123!');
  assert.ok(hash.startsWith('$argon2id$'));
  assert.equal(await verifyPassword(hash, 'CorrectHorseBatteryStaple123!'), true);
  assert.equal(await verifyPassword(hash, 'WrongPassword'), false);
});

test('active PostgreSQL sessions refresh idle activity without extending absolute expiry', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const userId = randomUUID();
  const token = randomUUID();
  const tokenHash = hashToken(token);
  const now = Date.now();
  try {
    await repository.createUser({ id: userId, email: `${userId}@example.test`, passwordHash: null });
    await repository.createSession({ userId, sessionTokenHash: tokenHash, expiresAt: new Date(now + 60000) });
    await prisma.session.update({ where: { sessionTokenHash: tokenHash }, data: { createdAt: new Date(now - 25 * 60 * 60 * 1000), lastActivityAt: new Date(now - 2 * 60 * 1000) } });
    assert.ok(await validateSession(repository, token));
    const touched = await prisma.session.findUnique({ where: { sessionTokenHash: tokenHash } });
    assert.ok(touched.lastActivityAt.getTime() >= now);
    const cutoff = new Date(now - 24 * 60 * 60 * 1000);
    await repository.touchSession(tokenHash, { now: new Date(now - 60000), idleCutoff: cutoff });
    assert.equal((await prisma.session.findUnique({ where: { sessionTokenHash: tokenHash } })).lastActivityAt.getTime(), touched.lastActivityAt.getTime());
    await prisma.session.update({ where: { sessionTokenHash: tokenHash }, data: { lastActivityAt: new Date(now - 25 * 60 * 60 * 1000) } });
    assert.equal(await validateSession(repository, token), null);
    await prisma.session.update({ where: { sessionTokenHash: tokenHash }, data: { lastActivityAt: new Date(), expiresAt: new Date(now - 1000) } });
    assert.equal(await validateSession(repository, token), null);
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } });
    await disconnectPrisma();
  }
});

async function withAuthServer(repository, run, { rateLimitStore, emailService, scheduleAuthEmail } = {}) {
  const authMiddleware = createAuthMiddleware(repository, rateLimitStore ? { rateLimitStore } : {});
  const router = createAuthRouter({
    repository,
    authMiddleware,
    ...(emailService ? { emailService } : {}),
    scheduleAuthEmail,
  });

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(authMiddleware.authenticate);
  // Mirror the production mount so session-cookie writes are CSRF-checked.
  app.use('/api/v1', authMiddleware.verifyCsrf);
  app.use('/api/v1/auth', router);

  // Protected test route requiring authentication
  app.get('/api/v1/protected', authMiddleware.requireAuth, (req, res) => {
    res.json({ secret: 'authorized', userId: req.user.id });
  });
  app.use((err, _req, res, _next) => {
    res.status(err.status ?? 500).json({ error: { code: err.code ?? 'INTERNAL_ERROR', message: err.message } });
  });

  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;

  try {
    await run(base);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test('concurrent signups return one success and one account conflict', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const email = `signup-race-${randomUUID()}@example.test`;
  const { promise: bothRead, resolve } = Promise.withResolvers();
  let lookups = 0;
  const concurrent = {
    ...repository,
    async findUserByEmail(value) {
      const user = await repository.findUserByEmail(value);
      if (++lookups === 2) resolve();
      await bothRead;
      return user;
    },
  };
  try {
    await withAuthServer(concurrent, async (base) => {
      const post = (password) => fetch(`${base}/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(5000),
      });
      const results = await Promise.all([post('SignupRacePassword1!'), post('SignupRacePassword2!')]);
      assert.deepEqual(results.map((response) => response.status).sort(), [201, 409]);
      assert.equal((await results.find((response) => response.status === 409).json()).error.code, 'ACCOUNT_EXISTS');
      assert.equal(await prisma.user.count({ where: { email } }), 1);
    }, { emailService: { async sendVerificationEmail() {} } });
  } finally {
    await prisma.verificationToken.deleteMany({ where: { email } });
    await prisma.user.deleteMany({ where: { email } });
    await disconnectPrisma();
  }
});

test('concurrent verification consumes a token only once', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const email = `verify-race-${randomUUID()}@example.test`;
  const token = randomUUID();
  const { promise: bothRead, resolve } = Promise.withResolvers();
  let reads = 0;
  const concurrent = {
    ...repository,
    async verifyEmailWithToken(hash) {
      if (++reads === 2) resolve();
      await bothRead;
      return repository.verifyEmailWithToken(hash);
    },
  };
  try {
    await repository.createUser({ email, passwordHash: null });
    await repository.createVerificationToken({ email, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60_000) });
    await withAuthServer(concurrent, async (base) => {
      const post = () => fetch(`${base}/auth/verify-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(5000),
      });
      const results = await Promise.all([post(), post()]);
      assert.deepEqual(results.map((response) => response.status).sort(), [200, 400]);
      assert.equal((await repository.findUserByEmail(email)).emailVerified, true);
      assert.equal(await repository.findVerificationTokenByHash(hashToken(token)), null);
    });
  } finally {
    await prisma.verificationToken.deleteMany({ where: { email } });
    await prisma.user.deleteMany({ where: { email } });
    await disconnectPrisma();
  }
});

test('auth token replacement serializes requests and keeps the previous token if insertion fails', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const email = `token-race-${randomUUID()}@example.test`;
  const otherEmail = `token-other-${randomUUID()}@example.test`;
  const expiresAt = new Date(Date.now() + 60_000);
  const conflictHash = hashToken(randomUUID());
  try {
    await repository.createUser({ email, passwordHash: null });
    for (const [kind, tokens] of [['verification', prisma.verificationToken], ['passwordReset', prisma.passwordResetToken]]) {
      await Promise.all([randomUUID(), randomUUID()].map((token) => repository.replaceAuthToken(kind, {
        email, tokenHash: hashToken(token), expiresAt,
      })));
      const active = await tokens.findMany({ where: { email } });
      assert.equal(active.length, 1);
      await tokens.create({ data: { email: otherEmail, tokenHash: conflictHash, expiresAt } });
      await assert.rejects(repository.replaceAuthToken(kind, { email, tokenHash: conflictHash, expiresAt }));
      assert.ok(await tokens.findUnique({ where: { tokenHash: active[0].tokenHash } }));
    }
  } finally {
    const filter = { where: { email: { in: [email, otherEmail] } } };
    await prisma.verificationToken.deleteMany(filter);
    await prisma.passwordResetToken.deleteMany(filter);
    await prisma.user.deleteMany({ where: { email } });
    await disconnectPrisma();
  }
});

test('Google account resolution rolls back failed linking and converges on one user', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const email = `google-race-${randomUUID()}@example.test`;
  const identity = { provider: 'google', providerAccountId: randomUUID(), email };
  const failingLink = {
    account: prisma.account,
    simulationRun: prisma.simulationRun,
    $transaction: (callback) => prisma.$transaction((tx) => callback(new Proxy(tx, {
      get(target, key, receiver) {
        if (key !== 'account') return Reflect.get(target, key, receiver);
        return new Proxy(target.account, {
          get(account, method, delegate) {
            if (method === 'create') return async () => { throw new Error('injected link failure'); };
            return Reflect.get(account, method, delegate);
          },
        });
      },
    }))),
  };
  try {
    await assert.rejects(createRepositories(failingLink).resolveGoogleIdentity(identity));
    assert.equal(await repository.findUserByEmail(email), null);
    const calls = await Promise.all([repository.resolveGoogleIdentity(identity), repository.resolveGoogleIdentity(identity)]);
    assert.equal(calls[0].user.id, calls[1].user.id);
    assert.equal(calls.filter((result) => result.accountCreated).length, 1);
    assert.equal(await prisma.account.count({ where: { userId: calls[0].user.id } }), 1);
  } finally {
    await prisma.user.deleteMany({ where: { email } });
    await disconnectPrisma();
  }
});

test('signup recovery cannot issue a session after a concurrent password reset', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const email = `recovery-race-${randomUUID()}@example.test`;
  const password = 'PreviousPassword123!';
  const resetHash = hashToken(randomUUID());
  try {
    const user = await repository.createUser({ email, passwordHash: await hashPassword(password) });
    await repository.createPasswordResetToken({ email, tokenHash: resetHash, expiresAt: new Date(Date.now() + 60_000) });
    const emailService = {
      async sendVerificationEmail() {
        assert.ok(await repository.resetPasswordWithToken(resetHash, await hashPassword('ReplacementPassword123!')));
      },
    };
    await withAuthServer(repository, async (base) => {
      const response = await fetch(`${base}/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal(await prisma.session.count({ where: { userId: user.id } }), 0);
    }, { emailService });
  } finally {
    await prisma.verificationToken.deleteMany({ where: { email } });
    await prisma.passwordResetToken.deleteMany({ where: { email } });
    await prisma.user.deleteMany({ where: { email } });
    await disconnectPrisma();
  }
});

test('auth checks a hashed normalized email budget before account lookup', async () => {
  const email = 'private@example.test';
  const keys = [];
  const store = {
    async consume(key) {
      keys.push(key);
      return { allowed: !key.includes(':email:'), resetAt: Date.now() + 5000 };
    },
  };
  const repository = { async findUserByEmail() { assert.fail('rate-limited request looked up an account'); } };
  await withAuthServer(repository, async (base) => {
    const response = await fetch(`${base}/auth/signin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: ' Private@EXAMPLE.test ', password: 'Password123!' }),
    });
    assert.equal(response.status, 429);
    assert.match(response.headers.get('retry-after'), /^\d+$/);
    assert.equal(keys.length, 2);
    assert.equal(keys[1], `auth:signin:email:${hashToken(email)}`);
  }, { rateLimitStore: store });
});

test('Authentication: hosted reset and resend keep delivery alive behind a uniform response', async () => {
  const email = 'known@example.test';
  const tasks = [];
  const delivered = [];
  const { promise: smtp, resolve: finishDelivery } = Promise.withResolvers();
  const repository = {
    replaceAuthToken: async (_kind, value) => value.email === email,
  };
  const emailService = {
    async sendVerificationEmail({ to }) {
      await smtp;
      delivered.push(['verify', to]);
    },
    async sendPasswordResetEmail({ to }) {
      await smtp;
      delivered.push(['reset', to]);
    },
  };

  await withAuthServer(repository, async (base) => {
    const post = (path, address) => fetch(`${base}/auth/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: address }),
      signal: AbortSignal.timeout(2000),
    });
    try {
      for (const path of ['resend-verification', 'forgot-password']) {
        const known = await post(path, email);
        const unknown = await post(path, 'unknown@example.test');
        assert.equal(known.status, 200);
        assert.equal(unknown.status, 200);
        assert.deepEqual(await known.json(), await unknown.json());
      }
      assert.equal(tasks.length, 4);
      assert.deepEqual(delivered, []);
    } finally {
      finishDelivery();
      await Promise.all(tasks);
    }
    assert.deepEqual(delivered, [['verify', email], ['reset', email]]);
  }, { emailService, scheduleAuthEmail: (task) => tasks.push(task) });
});

test('Authentication: malformed credentials return 400, never 500', async () => {
  await withAuthServer({}, async (base) => {
    const post = (path, body) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const badEmail = await post('/auth/signin', { email: 'user@localhost', password: 'whatever' });
    assert.equal(badEmail.status, 400);
    assert.equal((await badEmail.json()).error.code, 'INVALID_EMAIL');

    const nonStringEmail = await post('/auth/signin', { email: 42, password: 'whatever' });
    assert.equal(nonStringEmail.status, 400);
    assert.equal((await nonStringEmail.json()).error.code, 'INVALID_EMAIL');

    const weakPassword = await post('/auth/signup', { email: 'valid@example.test', password: 'short' });
    assert.equal(weakPassword.status, 400);
    assert.equal((await weakPassword.json()).error.code, 'INVALID_PASSWORD');

    const nonStringToken = await post('/auth/reset-password', { token: 123, password: 'LongEnoughPassword123!' });
    assert.equal(nonStringToken.status, 400);
    assert.equal((await nonStringToken.json()).error.code, 'INVALID_TOKEN');
  });
});

test('authentication rejects unsafe credential input before looking up an account', async () => {
  await withAuthServer({}, async (base) => {
    for (const [route, email, password, code] of [
      ['signin', 'user\0@example.test', 'valid-password', 'INVALID_EMAIL'],
      ['signin', 'user@example.test\u007f', 'valid-password', 'INVALID_EMAIL'],
      ['signin', 'user@example.test', ['valid-password'], 'INVALID_PASSWORD'],
      ['signin', 'user@example.test', 'x'.repeat(129), 'INVALID_PASSWORD'],
      ['signup', 'user@example.test', 'valid\0password', 'INVALID_PASSWORD'],
    ]) {
      const result = await fetch(`${base}/auth/${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
      });
      assert.equal(result.status, 400);
      assert.equal((await result.json()).error.code, code);
    }
  });
});

test('signout clears malformed session cookies and clears valid cookies when revocation fails', async () => {
  let revocations = 0;
  await withAuthServer({
    async findSessionByHash() { return null; },
    async revokeSession() { revocations += 1; throw new Error('database unavailable'); },
  }, async (base) => {
    const malformed = await fetch(`${base}/auth/signout`, {
      method: 'POST', headers: { cookie: `limitscope_session=${encodeURIComponent('j:{"x":1}')}` },
    });
    assert.equal(malformed.status, 200);
    assert.match(malformed.headers.get('set-cookie'), /limitscope_session=;/);
    assert.equal(revocations, 0);
    const failed = await fetch(`${base}/auth/signout`, {
      method: 'POST', headers: { cookie: 'limitscope_session=session; limitscope_csrf=csrf', 'x-csrf-token': 'csrf' },
    });
    assert.equal(failed.status, 500);
    assert.match(failed.headers.get('set-cookie'), /limitscope_session=;/);
    assert.match(failed.headers.get('set-cookie'), /limitscope_csrf=;/);
    assert.equal(revocations, 1);
  });
});

test('authenticated status replaces malformed CSRF cookies with a string token', async () => {
  await withAuthServer({ async findSessionByHash() {
    return { expiresAt: new Date(Date.now() + 60_000), user: { id: 'user', email: 'user@example.test' } };
  } }, async (base) => {
    const result = await fetch(`${base}/auth/me`, {
      headers: { cookie: `limitscope_session=session; limitscope_csrf=${encodeURIComponent('j:{}')}` },
    });
    const { authenticated, csrfToken } = await result.json();
    assert.equal(authenticated, true);
    assert.match(csrfToken, /^[0-9a-f]{32}$/);
    assert.match(result.headers.get('set-cookie'), new RegExp(`limitscope_csrf=${csrfToken};`));
  });
});

test('Authentication: verification and reset endpoints use distinct shared-limit keys', async () => {
  const keys = [];
  const rateLimitStore = {
    async consume(key) {
      keys.push(key);
      return { allowed: true };
    },
  };

  await withAuthServer({}, async (base) => {
    const post = (path) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    await post('/auth/verify-email');
    await post('/auth/resend-verification');
    await post('/auth/reset-password');
  }, { rateLimitStore });

  assert.equal(keys.length, 3);
  assert.match(keys[0], /^auth:verify_email:/);
  assert.match(keys[1], /^auth:resend_verification:/);
  assert.match(keys[2], /^auth:reset_password:/);
  assert.equal(new Set(keys).size, 3, 'endpoints with different limits must not share a budget');
});

test('Authentication: End-to-end signup, signin, verify email, reset password and sessions', async (t) => {
  if (!requireTestDatabase(t)) return;

  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);

  const testEmail = `test-${randomUUID()}@example.test`;
  const initialPassword = 'InitialSecurePassword123!';
  let createdUserId;

  try {
    await withAuthServer(repository, async (base) => {
      clearSentMailLog();

      // 1. Sign Up
      const signupRes = await fetch(`${base}/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: testEmail, password: initialPassword }),
      });
      assert.equal(signupRes.status, 201);
      const signupData = await signupRes.json();
      assert.equal(signupData.user.email, testEmail);
      assert.equal(signupData.user.emailVerified, false);
      assert.ok(signupData.csrfToken);
      createdUserId = signupData.user.id;

      const rawSetCookie = signupRes.headers.get('set-cookie');
      assert.ok(rawSetCookie && rawSetCookie.includes('limitscope_session'));
      const sessionCookie = rawSetCookie.match(/limitscope_session=([^;]+)/)[1];
      const csrfCookie = rawSetCookie.match(/limitscope_csrf=([^;]+)/)[1];
      assert.equal(signupData.csrfToken, csrfCookie);

      // Verification email sent
      const mailLog = getSentMailLog();
      assert.ok(mailLog.some((m) => m.to === testEmail && m.subject.includes('Verify your LimitScope account')));

      // 2. Access protected route with session cookie
      const protectedRes = await fetch(`${base}/protected`, {
        headers: { cookie: `limitscope_session=${sessionCookie}` },
      });
      assert.equal(protectedRes.status, 200);
      const protectedData = await protectedRes.json();
      assert.equal(protectedData.userId, createdUserId);

      // 3. Unauthenticated access rejected
      const unauthRes = await fetch(`${base}/protected`);
      assert.equal(unauthRes.status, 401);

      // 4. Duplicate signup rejected
      const duplicateRes = await fetch(`${base}/auth/signup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: testEmail, password: 'AnotherPassword123!' }),
      });
      assert.equal(duplicateRes.status, 409);

      // 5. Sign Out requires the double-submit CSRF token, then revokes session
      const missingCsrf = await fetch(`${base}/auth/signout`, {
        method: 'POST',
        headers: { cookie: `limitscope_session=${sessionCookie}; limitscope_csrf=${csrfCookie}` },
      });
      assert.equal(missingCsrf.status, 403);
      assert.equal((await missingCsrf.json()).error.code, 'CSRF_TOKEN_INVALID');

      const signoutRes = await fetch(`${base}/auth/signout`, {
        method: 'POST',
        headers: {
          cookie: `limitscope_session=${sessionCookie}; limitscope_csrf=${csrfCookie}`,
          'x-csrf-token': csrfCookie,
        },
      });
      assert.equal(signoutRes.status, 200);

      // Revoked session cannot access protected route
      const postSignoutCheck = await fetch(`${base}/protected`, {
        headers: { cookie: `limitscope_session=${sessionCookie}` },
      });
      assert.equal(postSignoutCheck.status, 401);

      // 6. Sign In
      const signinRes = await fetch(`${base}/auth/signin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: testEmail, password: initialPassword }),
      });
      assert.equal(signinRes.status, 200);
      const signinData = await signinRes.json();
      assert.equal(signinData.user.id, createdUserId);
      const newSessionCookie = signinRes.headers.get('set-cookie').match(/limitscope_session=([^;]+)/)[1];

      // 7. Forgot Password
      clearSentMailLog();
      const forgotRes = await fetch(`${base}/auth/forgot-password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: testEmail }),
      });
      assert.equal(forgotRes.status, 200);

      // Check mail and extract token
      const resetMail = getSentMailLog().find((m) => m.to === testEmail);
      assert.ok(resetMail);
      const resetTokenMatch = resetMail.text.match(/token=([a-f0-9]+)/);
      assert.ok(resetTokenMatch);
      const resetToken = resetTokenMatch[1];

      // 8. Reset Password
      const newPassword = 'BrandNewPassword456!';
      const resetRequest = () => fetch(`${base}/auth/reset-password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: resetToken, password: newPassword }),
      });
      const resets = await Promise.all([resetRequest(), resetRequest()]);
      assert.deepEqual(resets.map((response) => response.status).sort(), [200, 400]);

      // Previous session must be revoked after password reset
      const postResetSessionCheck = await fetch(`${base}/protected`, {
        headers: { cookie: `limitscope_session=${newSessionCookie}` },
      });
      assert.equal(postResetSessionCheck.status, 401);

      // Sign in with new password succeeds
      const newSigninRes = await fetch(`${base}/auth/signin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: testEmail, password: newPassword }),
      });
      assert.equal(newSigninRes.status, 200);

      // Old password fails
      const oldPassSigninRes = await fetch(`${base}/auth/signin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: testEmail, password: initialPassword }),
      });
      assert.equal(oldPassSigninRes.status, 401);
    });
  } finally {
    await prisma.verificationToken.deleteMany({ where: { email: testEmail } }).catch(() => {});
    await prisma.passwordResetToken.deleteMany({ where: { email: testEmail } }).catch(() => {});
    if (createdUserId) {
      await prisma.user.delete({ where: { id: createdUserId } }).catch(() => {});
    }
    await disconnectPrisma();
  }
});

test('password reset rolls back token and password if session revocation fails', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const userId = randomUUID();
  const email = `${userId}@example.test`;
  const tokenHash = hashToken(randomUUID());
  const repository = createRepositories(prisma);
  try {
    await repository.createUser({ id: userId, email, passwordHash: 'old-hash' });
    await repository.createPasswordResetToken({ tokenHash, email, expiresAt: new Date(Date.now() + 60000) });
    await repository.createSession({ id: randomUUID(), userId, sessionTokenHash: hashToken(randomUUID()), expiresAt: new Date(Date.now() + 60000) });
    const injected = {
      simulationRun: prisma.simulationRun,
      $transaction: (callback) => prisma.$transaction((tx) => callback(new Proxy(tx, {
        get(target, key, receiver) {
          if (key === 'session') return new Proxy(target.session, {
            get(session, method, sessionReceiver) {
              if (method === 'updateMany') return async () => { throw new Error('injected failure'); };
              return Reflect.get(session, method, sessionReceiver);
            },
          });
          return Reflect.get(target, key, receiver);
        },
      }))),
    };
    await assert.rejects(createRepositories(injected).resetPasswordWithToken(tokenHash, 'new-hash'));
    assert.ok(await prisma.passwordResetToken.findUnique({ where: { tokenHash } }));
    assert.equal((await prisma.user.findUnique({ where: { id: userId } })).passwordHash, 'old-hash');
    assert.equal((await prisma.session.findFirst({ where: { userId } })).revokedAt, null);
  } finally {
    await prisma.passwordResetToken.deleteMany({ where: { tokenHash } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await disconnectPrisma();
  }
});

test('password sign-in session creation cannot cross a completed password reset', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const userId = randomUUID();
  const email = `${userId}@example.test`;
  const oldHash = 'verified-old-password-hash';
  const newHash = 'new-password-hash';
  const earlierTokenHash = hashToken(randomUUID());
  const staleTokenHash = hashToken(randomUUID());
  const freshTokenHash = hashToken(randomUUID());
  const resetTokenHash = hashToken(randomUUID());
  const expiresAt = new Date(Date.now() + 60_000);
  try {
    await repository.createUser({ id: userId, email, passwordHash: oldHash });
    await repository.createPasswordResetToken({ tokenHash: resetTokenHash, email, expiresAt });
    assert.ok(await repository.createSession({ userId, sessionTokenHash: earlierTokenHash, expiresAt, expectedPasswordHash: oldHash }));
    assert.equal(await repository.resetPasswordWithToken(resetTokenHash, newHash), true);
    assert.equal((await prisma.session.findUnique({ where: { sessionTokenHash: earlierTokenHash } })).revokedAt !== null, true);

    // The password was verified before reset, but its session is attempted after.
    assert.equal(await repository.createSession({ userId, sessionTokenHash: staleTokenHash, expiresAt, expectedPasswordHash: oldHash }), false);
    assert.equal(await prisma.session.findUnique({ where: { sessionTokenHash: staleTokenHash } }), null);
    assert.ok(await repository.createSession({ userId, sessionTokenHash: freshTokenHash, expiresAt, expectedPasswordHash: newHash }));
  } finally {
    await prisma.passwordResetToken.deleteMany({ where: { email } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await disconnectPrisma();
  }
});

test('a delayed password sign-in returns 401 when reset wins the race', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const userId = randomUUID();
  const email = `${userId}@example.test`;
  const oldPassword = 'OldPassword123!';
  const resetTokenHash = hashToken(randomUUID());
  let reachedSessionCreation;
  let continueSessionCreation;
  const atSessionCreation = new Promise((resolve) => { reachedSessionCreation = resolve; });
  const afterReset = new Promise((resolve) => { continueSessionCreation = resolve; });
  const delayedRepository = {
    ...repository,
    async createSession(options) {
      if (options.expectedPasswordHash !== undefined) {
        reachedSessionCreation();
        await afterReset;
      }
      return repository.createSession(options);
    },
  };
  try {
    await repository.createUser({ id: userId, email, passwordHash: await hashPassword(oldPassword) });
    await repository.createPasswordResetToken({ tokenHash: resetTokenHash, email, expiresAt: new Date(Date.now() + 60_000) });
    await withAuthServer(delayedRepository, async (base) => {
      const signIn = fetch(`${base}/auth/signin`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: oldPassword }),
      });
      await atSessionCreation;
      assert.equal(await repository.resetPasswordWithToken(resetTokenHash, await hashPassword('NewPassword123!')), true);
      continueSessionCreation();
      const response = await signIn;
      assert.equal(response.status, 401);
      assert.equal((await response.json()).error.code, 'INVALID_CREDENTIALS');
      assert.equal(await prisma.session.count({ where: { userId } }), 0);
    });
  } finally {
    continueSessionCreation();
    await prisma.passwordResetToken.deleteMany({ where: { email } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await disconnectPrisma();
  }
});

test('session rotation rolls back its new session when old-session revocation fails', async (t) => {
  if (!requireTestDatabase(t)) return;
  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const userId = randomUUID();
  const previousSessionTokenHash = hashToken(randomUUID());
  const nextSessionTokenHash = hashToken(randomUUID());
  const expiresAt = new Date(Date.now() + 60_000);
  try {
    await repository.createUser({ id: userId, email: `${userId}@example.test`, passwordHash: null });
    await repository.createSession({ userId, sessionTokenHash: previousSessionTokenHash, expiresAt });
    const injected = {
      simulationRun: prisma.simulationRun,
      $transaction: (callback) => prisma.$transaction((tx) => callback(new Proxy(tx, {
        get(target, key, receiver) {
          if (key === 'session') return new Proxy(target.session, {
            get(session, method, sessionReceiver) {
              if (method === 'updateMany') return async () => { throw new Error('injected failure'); };
              return Reflect.get(session, method, sessionReceiver);
            },
          });
          return Reflect.get(target, key, receiver);
        },
      }))),
    };
    await assert.rejects(createRepositories(injected).createSession({
      userId, sessionTokenHash: nextSessionTokenHash, previousSessionTokenHash, expiresAt,
    }));
    assert.equal(await prisma.session.findUnique({ where: { sessionTokenHash: nextSessionTokenHash } }), null);
    assert.equal((await prisma.session.findUnique({ where: { sessionTokenHash: previousSessionTokenHash } })).revokedAt, null);
    await repository.createSession({ userId, sessionTokenHash: nextSessionTokenHash, previousSessionTokenHash, expiresAt });
    assert.ok((await prisma.session.findUnique({ where: { sessionTokenHash: previousSessionTokenHash } })).revokedAt);
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } });
    await disconnectPrisma();
  }
});

test('Authentication: delivery failures are recoverable and do not enumerate accounts', async (t) => {
  if (!requireTestDatabase(t)) return;

  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const testEmail = `email-failure-${randomUUID()}@example.test`;
  const password = 'RecoverablePassword123!';
  const sent = [];
  const emailService = {
    failVerification: true,
    failReset: true,
    async sendVerificationEmail(message) {
      if (this.failVerification) throw new Error('smtp unavailable');
      sent.push({ kind: 'verify', ...message });
    },
    async sendPasswordResetEmail(message) {
      if (this.failReset) throw new Error('smtp unavailable');
      sent.push({ kind: 'reset', ...message });
    },
  };
  let createdUserId;

  try {
    await withAuthServer(repository, async (base) => {
      const post = (path, body) => fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      const failedSignup = await post('/auth/signup', { email: testEmail, password });
      assert.equal(failedSignup.status, 503);
      assert.equal((await failedSignup.json()).error.code, 'EMAIL_DELIVERY_FAILED');

      const existing = await repository.findUserByEmail(testEmail);
      assert.ok(existing, 'the account must exist so the user can recover');
      createdUserId = existing.id;

      emailService.failVerification = false;
      const retry = await post('/auth/signup', { email: testEmail, password });
      assert.equal(retry.status, 200);
      const retryBody = await retry.json();
      assert.equal(retryBody.recovery, true);
      assert.equal(sent.filter((message) => message.kind === 'verify').length, 1);

      const failedReset = await post('/auth/forgot-password', { email: testEmail });
      assert.equal(failedReset.status, 200);
      assert.match((await failedReset.json()).message, /If an account exists/);

      const unknownReset = await post('/auth/forgot-password', {
        email: `unknown-${randomUUID()}@example.test`,
      });
      assert.equal(unknownReset.status, 200);
      assert.match((await unknownReset.json()).message, /If an account exists/);
    }, { emailService });
  } finally {
    await prisma.verificationToken.deleteMany({ where: { email: testEmail } }).catch(() => {});
    await prisma.passwordResetToken.deleteMany({ where: { email: testEmail } }).catch(() => {});
    if (createdUserId) {
      await prisma.user.delete({ where: { id: createdUserId } }).catch(() => {});
    }
    await disconnectPrisma();
  }
});

test('Authentication: rate limits key on the forwarded client when the proxy is trusted', async () => {
  const { rateLimit } = createAuthMiddleware({});
  const handler = rateLimit('unit', 1, 60_000);

  const request = ({ ip, remoteAddress = '10.0.0.1', trustProxy = false }) => ({
    ip,
    socket: { remoteAddress },
    app: { get: (key) => (key === 'trust proxy' ? (trustProxy ? 1 : false) : undefined) },
  });
  const run = async (req) => {
    let outcome = 'next';
    await handler(req, {}, (error) => { outcome = error ?? 'next'; });
    return outcome;
  };

  // Behind a trusted proxy the socket address is shared by every client, so the
  // forwarded address must be used: one noisy client cannot exhaust the bucket.
  assert.equal(await run(request({ ip: '203.0.113.10', trustProxy: true })), 'next');
  assert.equal(await run(request({ ip: '203.0.113.11', trustProxy: true })), 'next');
  const limited = await run(request({ ip: '203.0.113.10', trustProxy: true }));
  assert.equal(limited.code, 'AUTH_RATE_LIMITED');

  // Without a trusted proxy the direct socket address still applies.
  assert.equal(await run(request({ ip: undefined, remoteAddress: '198.51.100.1' })), 'next');
  assert.equal(await run(request({ ip: undefined, remoteAddress: '198.51.100.2' })), 'next');
  assert.equal((await run(request({ ip: undefined, remoteAddress: '198.51.100.1' }))).code, 'AUTH_RATE_LIMITED');
});

test('Authentication: CSRF applies to session-cookie writes, not pre-auth or Bearer requests', () => {
  const { verifyCsrf } = createAuthMiddleware({});
  const run = (request) => {
    let outcome = 'next';
    verifyCsrf(request, {}, (error) => { outcome = error ?? 'next'; });
    return outcome;
  };
  const request = ({ path = '/api-profiles', method = 'POST', cookies = {}, header } = {}) => ({
    path,
    method,
    cookies,
    get: (name) => (name === 'x-csrf-token' ? header : undefined),
  });

  assert.equal(run(request({ cookies: { limitscope_session: 'session' } })).code, 'CSRF_TOKEN_INVALID');
  assert.equal(run(request({ cookies: { limitscope_session: 'session' }, header: 'token' })).code, 'CSRF_TOKEN_INVALID');
  assert.equal(run(request({
    cookies: { limitscope_session: 'session', limitscope_csrf: 'token' },
    header: 'different',
  })).code, 'CSRF_TOKEN_INVALID');
  assert.equal(run(request({
    cookies: { limitscope_session: 'session', limitscope_csrf: 'token' },
    header: 'token',
  })), 'next');

  // Pre-authentication endpoints establish the session (or consume a one-time
  // emailed token) and are covered by the Origin guard instead.
  assert.equal(run(request({ path: '/auth/signin', cookies: { limitscope_session: 'session' } })), 'next');
  assert.equal(run(request({ path: '/auth/reset-password', cookies: { limitscope_session: 'session' } })), 'next');

  // No session cookie means no ambient credential to forge.
  assert.equal(run(request({ cookies: {} })), 'next');
  // Safe methods never require a token.
  assert.equal(run(request({ method: 'GET', cookies: { limitscope_session: 'session' } })), 'next');
});

test('Authentication: the shared limiter enforces one budget across instances and fails closed', async () => {
  const buckets = new Map();
  const reservations = [];
  const repository = {
    async checkAndReserveBudgetBatch(checks) {
      reservations.push(checks);
      const check = checks[0];
      const bucketKey = `${check.scopeKey}:${check.windowStart.getTime()}`;
      const current = buckets.get(bucketKey) ?? 0;
      if (current + 1 > check.limit) return { allowed: false, failedCheck: check, current, limit: check.limit };
      buckets.set(bucketKey, current + 1);
      return { allowed: true };
    },
    async pruneRequestBudgets() { return 0; },
  };

  const request = {
    ip: '203.0.113.44',
    socket: { remoteAddress: '10.0.0.1' },
    app: { get: () => 1 },
  };
  const run = async (handler) => {
    let outcome = 'next';
    await handler(request, {}, (error) => { outcome = error ?? 'next'; });
    return outcome;
  };

  // Two middleware instances model two serverless instances sharing the table.
  const firstInstance = createAuthMiddleware(repository, { rateLimitStore: createSharedRateLimitStore({ repository }) });
  const secondInstance = createAuthMiddleware(repository, { rateLimitStore: createSharedRateLimitStore({ repository }) });
  assert.equal(await run(firstInstance.rateLimit('signin', 1, 60_000)), 'next');
  assert.equal((await run(secondInstance.rateLimit('signin', 1, 60_000))).code, 'AUTH_RATE_LIMITED');

  const reservation = reservations[0][0];
  assert.equal(reservation.scopeType, 'auth_rate_limit');
  assert.equal(reservation.scopeKey, 'auth:signin:203.0.113.44');
  assert.equal(reservation.windowType, 'fixed_window');
  assert.equal(reservation.windowStart instanceof Date, true);

  // A shared store that cannot reserve must reject, never fall back to a
  // per-instance allowance.
  const unavailable = createAuthMiddleware({}, {
    rateLimitStore: { async consume() { throw new Error('database unavailable'); } },
  });
  const failure = await run(unavailable.rateLimit('signin', 10, 60_000));
  assert.equal(failure.status, 503);
  assert.equal(failure.code, 'AUTH_RATE_LIMIT_UNAVAILABLE');
});

test('authentication requests do not trigger background pruning', async () => {
  let pruneCalls = 0;
  const store = createSharedRateLimitStore({
    repository: {
      async checkAndReserveBudgetBatch() { return { allowed: true, current: 1 }; },
      async pruneRequestBudgets() { pruneCalls += 1; },
    },
    now: () => Date.UTC(2026, 0, 1),
  });
  assert.equal((await store.consume('auth:signin:203.0.113.44', { limit: 10, windowMs: 1000 })).allowed, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pruneCalls, 0);
});
