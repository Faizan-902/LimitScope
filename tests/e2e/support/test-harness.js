import { createServer } from 'node:http';
import { createApp } from '../../../src/server/app.js';
import { createMockRepository } from './mock-repository.js';

export async function createTestHarness({ repository = null, emailService = null, ...appOptions } = {}) {
  const repo = repository ?? createMockRepository();
  const sentEmails = [];
  const mailer = emailService ?? {
    async sendVerificationEmail(payload) {
      sentEmails.push({
        type: 'verify',
        to: payload.to,
        email: payload.to ?? payload.email,
        ...payload,
      });
    },
    async sendPasswordResetEmail(payload) {
      sentEmails.push({
        type: 'reset',
        to: payload.to,
        email: payload.to ?? payload.email,
        ...payload,
      });
    },
  };

  const app = createApp({
    repository: repo,
    emailService: mailer,
    logEvent: () => {}, // Suppress stdout logging during tests
    requestGuardOptions: {
      general: { maxRequests: 50_000, windowMs: 60_000 },
      expensive: { maxRequests: 50_000, windowMs: 60_000 },
      maxConcurrentExpensive: 100,
      ...appOptions.requestGuardOptions,
    },
    ...appOptions,
  });

  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const rootUrl = `http://127.0.0.1:${port}`;
  const baseUrl = `${rootUrl}/api/v1`;

  const client = {
    rootUrl,
    baseUrl,
    sentEmails,
    repository: repo,

    async request(path, {
      method = 'GET',
      body,
      headers = {},
      cookie = null,
      bearer = null,
      csrf = null,
    } = {}) {
      let targetUrl;
      if (path.startsWith('http://') || path.startsWith('https://')) {
        targetUrl = path;
      } else if (
        path.startsWith('/health') ||
        path.startsWith('/ready') ||
        path.startsWith('/api/health') ||
        path.startsWith('/api/ready')
      ) {
        targetUrl = `${rootUrl}${path}`;
      } else if (path.startsWith('/')) {
        targetUrl = `${baseUrl}${path}`;
      } else {
        targetUrl = `${baseUrl}/${path}`;
      }

      const reqHeaders = { ...headers };
      if (body !== undefined && !reqHeaders['content-type']) {
        reqHeaders['content-type'] = 'application/json';
      }
      if (cookie) {
        reqHeaders.cookie = cookie;
      }
      if (bearer) {
        reqHeaders.authorization = `Bearer ${bearer}`;
      }
      if (csrf) {
        reqHeaders['x-csrf-token'] = csrf;
      }

      let payload = undefined;
      if (body !== undefined) {
        payload = typeof body === 'string' ? body : JSON.stringify(body);
      }

      const response = await fetch(targetUrl, {
        method,
        headers: reqHeaders,
        body: payload,
      });

      const text = await response.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* not json */
      }

      return {
        status: response.status,
        headers: response.headers,
        data: json,
        rawText: text,
      };
    },

    async createAuthenticatedUser({ email, password }) {
      // 1. Sign up
      const signupRes = await client.request('/auth/signup', {
        method: 'POST',
        body: { email, password },
      });
      if (signupRes.status !== 201) {
        throw new Error(`Failed to sign up test user (${signupRes.status}): ${signupRes.rawText}`);
      }

      // 2. Extract verification email token
      const verifyEmail = sentEmails.find((e) => e.type === 'verify' && e.email.toLowerCase() === email.toLowerCase());
      if (!verifyEmail || !verifyEmail.token) {
        throw new Error(`Verification email was not delivered for ${email}`);
      }

      // 3. Verify email
      const verifyRes = await client.request('/auth/verify-email', {
        method: 'POST',
        body: { token: verifyEmail.token },
      });
      if (verifyRes.status !== 200) {
        throw new Error(`Failed to verify email for ${email} (${verifyRes.status}): ${verifyRes.rawText}`);
      }

      // 4. Sign in
      const signinRes = await client.request('/auth/signin', {
        method: 'POST',
        body: { email, password },
      });
      if (signinRes.status !== 200) {
        throw new Error(`Failed to sign in ${email} (${signinRes.status}): ${signinRes.rawText}`);
      }

      // 5. Extract cookies and tokens
      const rawCookies = signinRes.headers.getSetCookie
        ? signinRes.headers.getSetCookie()
        : [signinRes.headers.get('set-cookie')].filter(Boolean);

      let sessionToken = null;
      let csrfToken = null;
      let sessionCookieName = 'limitscope_session';
      let csrfCookieName = 'limitscope_csrf';

      for (const c of rawCookies) {
        const matchSession = c.match(/(?:^|;\s*)(__Host-limitscope_session|limitscope_session)=([^;]+)/);
        if (matchSession) {
          sessionCookieName = matchSession[1];
          sessionToken = matchSession[2];
        }
        const matchCsrf = c.match(/(?:^|;\s*)(__Host-limitscope_csrf|limitscope_csrf)=([^;]+)/);
        if (matchCsrf) {
          csrfCookieName = matchCsrf[1];
          csrfToken = matchCsrf[2];
        }
      }

      const cookieHeader = `${sessionCookieName}=${sessionToken}; ${csrfCookieName}=${csrfToken}`;

      return {
        user: signinRes.data.user,
        email,
        sessionToken,
        csrfToken,
        cookie: cookieHeader,
        authHeaders: {
          cookie: cookieHeader,
          'x-csrf-token': csrfToken,
          authorization: `Bearer ${sessionToken}`,
        },
      };
    },

    async close() {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };

  return client;
}
