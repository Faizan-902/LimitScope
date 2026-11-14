import express from 'express';
import { randomUUID } from 'node:crypto';
import { hashPassword, verifyPassword, validatePassword } from '../auth/password.js';
import { normalizeEmail, generateSecureToken, hashToken, safeCompare } from '../auth/tokens.js';
import { sendPasswordResetEmail, sendVerificationEmail } from '../auth/email.js';
import {
  createNewSession,
  extractSessionToken,
  getCookieOptions,
  getCsrfCookieOptions,
  getSessionCookieName,
  getCsrfCookieName,
  getSessionCookieNames,
  readCsrfToken,
  clearAuthCookies,
  generateCsrfToken,
  useHostPrefixedCookies,
} from '../auth/session.js';
import {
  createPkcePair,
  generateGoogleAuthUrl,
  verifyGoogleAuthCode,
  isGoogleOAuthConfigured,
  readGoogleOAuthConfig,
} from '../auth/google.js';
import { ApiError } from '../errors.js';
import { resolveClientIp } from '../security.js';

const OAUTH_COOKIE_KINDS = Object.freeze(['state', 'nonce', 'return', 'pkce']);
const OAUTH_COOKIE_TTL_MS = 10 * 60 * 1000; // 10 minutes

// Hosted deployments prefix the short-lived handshake cookies too, so a
// subdomain cannot plant state/nonce/PKCE values that make the victim complete
// an attacker-controlled flow. Local HTTP development cannot use the prefix.
function oauthCookieName(kind) {
  const base = `oauth_${kind}`;
  return useHostPrefixedCookies() ? `__Host-${base}` : base;
}

const DEFAULT_OAUTH_FAILURE_MESSAGE = 'Google sign-in could not be completed. Please try again.';

// A valid hash verified against when the account does not exist. The previous
// placeholder hash was rejected by the argon2 parser immediately, which made
// "unknown email" measurably faster than a real password check.
let dummyPasswordHashPromise = null;
function getDummyPasswordHash() {
  dummyPasswordHashPromise ??= hashPassword(generateSecureToken());
  return dummyPasswordHashPromise;
}

const OAUTH_FAILURE_MESSAGES = Object.freeze({
  GOOGLE_AUTH_NOT_CONFIGURED: 'Google sign-in is not configured on this server.',
  STATE_MISMATCH: 'Your Google sign-in session expired or was invalid. Please try again.',
  NONCE_MISMATCH: 'Your Google sign-in session expired or was invalid. Please try again.',
  PKCE_MISSING: DEFAULT_OAUTH_FAILURE_MESSAGE,
  INVALID_AUTH_CODE: DEFAULT_OAUTH_FAILURE_MESSAGE,
  OAUTH_TOKEN_EXCHANGE_FAILED: 'Google rejected the sign-in attempt. Please try again.',
  MISSING_ID_TOKEN: DEFAULT_OAUTH_FAILURE_MESSAGE,
  INVALID_ID_TOKEN: 'Google sign-in could not be verified. Please try again.',
  EMPTY_ID_TOKEN_PAYLOAD: 'Google sign-in could not be verified. Please try again.',
  INVALID_ISSUER: 'Google sign-in could not be verified. Please try again.',
  INVALID_SUBJECT: 'Google sign-in could not be verified. Please try again.',
  MISSING_EMAIL: 'Your Google account did not share an email address.',
  INVALID_EMAIL: 'Your Google account email address is not valid.',
  UNVERIFIED_EMAIL: 'Your Google account email address has not been verified by Google.',
  ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL:
    'An account with this email already exists. Sign in with its password, or reset the password, then verify the email before using Google sign-in.',
});

function oauthCookieOptions() {
  // Same policy as session cookies, but OAuth handshake state is short-lived.
  return getCookieOptions({ maxAge: OAUTH_COOKIE_TTL_MS });
}

function logSafeValue(value, maxLength = 64) {
  // Strips control characters so untrusted query values cannot forge log lines.
  return String(value).replace(/[^\x20-\x7E]/g, '').slice(0, maxLength);
}

function clearOAuthCookies(response) {
  for (const kind of OAUTH_COOKIE_KINDS) {
    // Clear both names so a pre-deployment handshake is cleaned up as well.
    response.clearCookie(oauthCookieName(kind), { path: '/', secure: true });
    response.clearCookie(`oauth_${kind}`, { path: '/' });
  }
}

// Minimal, non-repudiation-friendly audit trail. Never include tokens, codes,
// emails, subjects, or raw provider errors: action and outcome are enough to
// investigate a sign-in without turning the audit log into a secret store.
async function recordOAuthAudit(repository, { action, userId = null, ipAddress = null, details }) {
  if (!repository || typeof repository.recordAuditEvent !== 'function') return;
  try {
    await repository.recordAuditEvent({
      id: randomUUID(),
      userId,
      action,
      details: details ?? {},
      ipAddress,
    });
  } catch {
    // An audit write must never block or alter the authentication outcome.
  }
}

function normalizeOrigin(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return parsed.origin === value.replace(/\/+$/, '') ? parsed.origin : null;
  } catch {
    return null;
  }
}

function authErrorRedirect(baseOrigin, message) {
  return `${baseOrigin}/?page=auth&authError=${encodeURIComponent(message)}`;
}

// normalizeEmail/validatePassword throw TypeError/RangeError. Convert them at
// the route boundary so malformed form input is a 400, never a 500.
function parseEmail(value) {
  try {
    return normalizeEmail(value);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      throw new ApiError(400, 'INVALID_EMAIL', 'Enter a valid email address');
    }
    throw error;
  }
}

function assertPasswordPolicy(value) {
  try {
    validatePassword(value);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      throw new ApiError(400, 'INVALID_PASSWORD', error.message);
    }
    throw error;
  }
}

export function createAuthRouter({
  repository,
  authMiddleware,
  allowedOrigins = [],
  frontendOrigin = null,
  emailService = null,
  google = Object.freeze({ generateGoogleAuthUrl, verifyGoogleAuthCode }),
}) {
  const router = express.Router();
  const mailer = emailService ?? { sendVerificationEmail, sendPasswordResetEmail };

  async function trySendVerificationEmail(options) {
    try {
      await mailer.sendVerificationEmail(options);
      return true;
    } catch {
      return false;
    }
  }

  async function trySendPasswordResetEmail(options) {
    try {
      await mailer.sendPasswordResetEmail(options);
      return true;
    } catch {
      return false;
    }
  }

  // Only exact, pre-approved origins may receive the post-callback redirect;
  // this prevents open redirects via a forged returnTo or oauth_return cookie.
  const callbackOrigins = new Set(
    [...(Array.isArray(allowedOrigins) ? allowedOrigins : []), frontendOrigin]
      .map(normalizeOrigin)
      .filter(Boolean),
  );

  function resolveCallbackOrigin(request) {
    const requested = normalizeOrigin(request?.cookies?.[oauthCookieName('return')]);
    if (requested && callbackOrigins.has(requested)) return requested;
    return normalizeOrigin(frontendOrigin);
  }

  // Helper to establish a session and set cookies (with session fixation defense)
  async function establishSession(request, response, user) {
    if (request.session && repository.revokeSession) {
      // Session rotation must revoke by token hash, not by row id.
      const previousToken = extractSessionToken(request);
      if (previousToken) {
        await repository.revokeSession(hashToken(previousToken)).catch(() => {});
      }
    }
    const ipAddress = resolveClientIp(request);
    const userAgent = request.get('user-agent');
    const { plaintextToken, expiresAt } = await createNewSession(repository, {
      userId: user.id,
      ipAddress,
      userAgent,
    });

    const csrfToken = generateCsrfToken();
    const cookieOpts = getCookieOptions();
    const csrfCookieOpts = getCsrfCookieOptions();

    response.cookie(getSessionCookieName(), plaintextToken, cookieOpts);
    response.cookie(getCsrfCookieName(), csrfToken, csrfCookieOpts);

    return {
      sessionToken: plaintextToken,
      csrfToken,
      expiresAt,
    };
  }

  // Resolve the local user for a verified Google identity.
  // Linking to an existing password account is allowed only when that account's
  // email was already verified locally. Otherwise an attacker who pre-registered
  // someone else's email address would gain control of the account that the
  // real owner later links through Google.
  async function resolveGoogleUser(repo, identity) {
    const existingAccount = await repo.findAccountByProvider({
      provider: identity.provider,
      providerAccountId: identity.providerAccountId,
    });
    if (existingAccount) {
      return { user: existingAccount.user, accountCreated: false, accountLinked: false };
    }

    const existingUser = await repo.findUserByEmail(identity.email);
    if (existingUser) {
      if (existingUser.emailVerified !== true) {
        throw new ApiError(
          409,
          'ACCOUNT_LINK_REQUIRES_VERIFIED_EMAIL',
          'An account with this email already exists and is not verified; sign in with your password first',
        );
      }
      await repo.createAccount({
        id: randomUUID(),
        userId: existingUser.id,
        provider: identity.provider,
        providerAccountId: identity.providerAccountId,
      });
      return { user: existingUser, accountCreated: false, accountLinked: true };
    }

    const user = await repo.createUser({
      id: randomUUID(),
      email: identity.email,
      passwordHash: null,
      emailVerified: true,
    });
    await repo.createAccount({
      id: randomUUID(),
      userId: user.id,
      provider: identity.provider,
      providerAccountId: identity.providerAccountId,
    });
    return { user, accountCreated: true, accountLinked: false };
  }

  // --- Sign Up ---
  router.post('/signup', authMiddleware.rateLimit('signup', 10, 60 * 60 * 1000), async (request, response, next) => {
    try {
      const { email, password } = request.body ?? {};
      if (!email || !password) {
        throw new ApiError(400, 'MISSING_FIELDS', 'Email and password are required');
      }

      const normalized = parseEmail(email);
      assertPasswordPolicy(password);

      const existing = await repository.findUserByEmail(normalized);
      if (existing) {
        // Idempotent recovery for an interrupted signup: the same password may
        // re-request verification for an unverified account. A verified account,
        // or a password mismatch, still returns the generic conflict.
        const samePassword = existing.emailVerified !== true
          && Boolean(existing.passwordHash)
          && await verifyPassword(existing.passwordHash, password);
        if (!samePassword) {
          throw new ApiError(409, 'ACCOUNT_EXISTS', 'An account with this email address already exists');
        }

        if (repository.deleteVerificationTokensByEmail) {
          await repository.deleteVerificationTokensByEmail(normalized);
        }
        const recoveryToken = generateSecureToken();
        const recoveryHash = hashToken(recoveryToken);
        await repository.createVerificationToken({
          tokenHash: recoveryHash,
          email: normalized,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        });
        if (!await trySendVerificationEmail({ to: normalized, token: recoveryToken })) {
          throw new ApiError(
            503,
            'EMAIL_DELIVERY_FAILED',
            'The account exists but the verification email could not be sent. Sign in and request another verification email, or try again.',
          );
        }
        const recoverySession = await establishSession(request, response, existing);
        response.status(200).json({
          user: { id: existing.id, email: existing.email, emailVerified: false },
          csrfToken: recoverySession.csrfToken,
          recovery: true,
        });
        return;
      }

      const passwordHash = await hashPassword(password);
      const user = await repository.createUser({
        email: normalized,
        passwordHash,
        emailVerified: false,
      });

      // Send verification token
      const verifyToken = generateSecureToken();
      const tokenHash = hashToken(verifyToken);
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

      await repository.createVerificationToken({
        tokenHash,
        email: normalized,
        expiresAt,
      });

      if (!await trySendVerificationEmail({ to: normalized, token: verifyToken })) {
        throw new ApiError(
          503,
          'EMAIL_DELIVERY_FAILED',
          'Your account was created, but the verification email could not be sent. Sign in and request another verification email, or retry signup.',
        );
      }
      const sessionInfo = await establishSession(request, response, user);

      response.status(201).json({
        user: { id: user.id, email: user.email, emailVerified: false },
        csrfToken: sessionInfo.csrfToken,
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Sign In ---
  router.post('/signin', authMiddleware.rateLimit('signin', 10, 15 * 60 * 1000), async (request, response, next) => {
    try {
      const { email, password } = request.body ?? {};
      if (!email || !password) {
        throw new ApiError(400, 'MISSING_FIELDS', 'Email and password are required');
      }

      const normalized = parseEmail(email);
      const user = await repository.findUserByEmail(normalized);

      // Protect against enumeration with generic message and constant-time behavior
      if (!user || !user.passwordHash) {
        // Verify against a real hash so the response time does not reveal
        // whether the account exists.
        await verifyPassword(await getDummyPasswordHash(), password);
        throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const valid = await verifyPassword(user.passwordHash, password);
      if (!valid) {
        throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const sessionInfo = await establishSession(request, response, user);

      response.status(200).json({
        user: { id: user.id, email: user.email, emailVerified: user.emailVerified },
        csrfToken: sessionInfo.csrfToken,
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Sign Out ---
  router.post('/signout', async (request, response, next) => {
    try {
      // Revoke the session token this request presented (cookie or Bearer),
      // then clear both current and legacy cookie names.
      const tokens = new Set();
      for (const name of getSessionCookieNames()) {
        const value = request.cookies?.[name];
        if (value) tokens.add(value);
      }
      const extracted = extractSessionToken(request);
      if (extracted) tokens.add(extracted);
      await Promise.all([...tokens].map((token) => repository.revokeSession(hashToken(token))));

      clearAuthCookies(response);

      response.status(200).json({ success: true, message: 'Signed out successfully' });
    } catch (error) {
      next(error);
    }
  });

  // --- Current User Status ---
  router.get('/me', (request, response) => {
    if (!request.user) {
      return response.status(200).json({ authenticated: false, user: null });
    }

    const existingCsrf = readCsrfToken(request);
    const csrfToken = existingCsrf?.token ?? generateCsrfToken();
    if (!existingCsrf) {
      // Keep the double-submit cookie in sync with the token returned below.
      response.cookie(getCsrfCookieName(), csrfToken, getCsrfCookieOptions());
    }
    response.status(200).json({
      authenticated: true,
      user: {
        id: request.user.id,
        email: request.user.email,
        emailVerified: request.user.emailVerified,
      },
      csrfToken,
    });
  });

  // --- Email Verification ---
  router.post('/verify-email', authMiddleware.rateLimit('verify_email', 10, 60 * 60 * 1000), async (request, response, next) => {
    try {
      const { token } = request.body ?? {};
      if (!token || typeof token !== 'string') {
        throw new ApiError(400, 'INVALID_TOKEN', 'Verification token is required');
      }

      const tokenHash = hashToken(token);
      const record = await repository.findVerificationTokenByHash(tokenHash);

      if (!record || new Date() > record.expiresAt) {
        throw new ApiError(400, 'EXPIRED_TOKEN', 'Verification token is invalid or has expired');
      }

      const user = await repository.findUserByEmail(record.email);
      if (user) {
        await repository.setUserEmailVerified(user.id);
      }

      await repository.deleteVerificationToken(tokenHash);

      response.status(200).json({
        success: true,
        message: 'Email successfully verified',
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Resend Verification Email ---
  router.post('/resend-verification', authMiddleware.rateLimit('resend_verification', 5, 60 * 60 * 1000), async (request, response, next) => {
    try {
      const email = request.user ? request.user.email : request.body?.email;
      if (!email) {
        throw new ApiError(400, 'MISSING_EMAIL', 'Email address is required');
      }

      const normalized = parseEmail(email);
      const user = await repository.findUserByEmail(normalized);

      let delivery = null;
      if (user && !user.emailVerified) {
        if (repository.deleteVerificationTokensByEmail) {
          await repository.deleteVerificationTokensByEmail(normalized);
        }
        const verifyToken = generateSecureToken();
        const tokenHash = hashToken(verifyToken);
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

        await repository.createVerificationToken({
          tokenHash,
          email: normalized,
          expiresAt,
        });

        // Start delivery, but flush the generic response before awaiting SMTP.
        // Otherwise a registered address can be distinguished by response
        // latency even though the JSON body is identical.
        delivery = trySendVerificationEmail({ to: normalized, token: verifyToken });
      }

      // Generic response to avoid email enumeration.
      response.status(200).json({
        success: true,
        message: 'If the account exists and is unverified, a verification email has been sent',
      });
      if (delivery) await delivery;
    } catch (error) {
      next(error);
    }
  });

  // --- Forgot Password ---
  router.post('/forgot-password', authMiddleware.rateLimit('forgot_password', 5, 60 * 60 * 1000), async (request, response, next) => {
    try {
      const { email } = request.body ?? {};
      if (!email) {
        throw new ApiError(400, 'MISSING_EMAIL', 'Email address is required');
      }

      const normalized = parseEmail(email);
      const user = await repository.findUserByEmail(normalized);

      let delivery = null;
      if (user) {
        if (repository.deletePasswordResetTokensByEmail) {
          await repository.deletePasswordResetTokensByEmail(normalized);
        }
        const resetToken = generateSecureToken();
        const tokenHash = hashToken(resetToken);
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

        await repository.createPasswordResetToken({
          tokenHash,
          email: normalized,
          expiresAt,
        });

        // Start delivery, but flush the generic response before awaiting SMTP
        // so delivery latency does not reveal whether the account exists.
        delivery = trySendPasswordResetEmail({ to: normalized, token: resetToken });
      }

      // Safe generic message to prevent account enumeration.
      response.status(200).json({
        success: true,
        message: 'If an account exists with that email, a password reset link has been sent',
      });
      if (delivery) await delivery;
    } catch (error) {
      next(error);
    }
  });

  // --- Reset Password ---
  router.post('/reset-password', authMiddleware.rateLimit('reset_password', 10, 60 * 60 * 1000), async (request, response, next) => {
    try {
      const { token, password } = request.body ?? {};
      if (!token || !password) {
        throw new ApiError(400, 'MISSING_FIELDS', 'Reset token and new password are required');
      }
      if (typeof token !== 'string') {
        throw new ApiError(400, 'INVALID_TOKEN', 'Reset token must be a string');
      }

      assertPasswordPolicy(password);
      const tokenHash = hashToken(token);
      const record = await repository.findPasswordResetTokenByHash(tokenHash);

      if (!record || new Date() > record.expiresAt) {
        throw new ApiError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Password reset token is invalid or has expired');
      }

      const user = await repository.findUserByEmail(record.email);
      if (!user) {
        throw new ApiError(404, 'USER_NOT_FOUND', 'User associated with token not found');
      }

      const newPasswordHash = await hashPassword(password);
      await repository.updateUserPassword(user.id, newPasswordHash);

      // Security: Invalidate all existing sessions on password reset
      await repository.revokeUserSessions(user.id);
      await repository.deletePasswordResetToken(tokenHash);

      response.status(200).json({
        success: true,
        message: 'Password has been reset successfully. Please sign in with your new password.',
      });
    } catch (error) {
      next(error);
    }
  });

  // --- Google OAuth Status ---
  router.get('/google/status', (_request, response) => {
    const { configured, redirectUri } = readGoogleOAuthConfig();
    response.status(200).json({ configured, redirectUri });
  });

  // --- Google OAuth URL ---
  router.get('/google/url', authMiddleware.rateLimit('google_oauth', 30, 15 * 60 * 1000), (request, response, next) => {
    try {
      if (!isGoogleOAuthConfigured()) {
        throw new ApiError(400, 'GOOGLE_AUTH_NOT_CONFIGURED', 'Google OAuth is not configured in this environment');
      }

      // State, nonce, and the PKCE verifier are always generated server-side
      // and bound to this browser through HttpOnly cookies. Callers cannot
      // choose them.
      const state = generateSecureToken();
      const nonce = generateSecureToken();
      const { codeVerifier, codeChallenge } = createPkcePair();
      const url = google.generateGoogleAuthUrl({ state, nonce, codeChallenge });

      const requestedReturnTo = normalizeOrigin(request.query?.returnTo);
      const returnTo = requestedReturnTo && callbackOrigins.has(requestedReturnTo) ? requestedReturnTo : null;

      const cookieOptions = oauthCookieOptions();
      response.cookie(oauthCookieName('state'), state, cookieOptions);
      response.cookie(oauthCookieName('nonce'), nonce, cookieOptions);
      response.cookie(oauthCookieName('pkce'), codeVerifier, cookieOptions);
      if (returnTo) {
        response.cookie(oauthCookieName('return'), returnTo, cookieOptions);
      }

      response.status(200).json({ url });
    } catch (error) {
      next(error);
    }
  });

  // --- Google OAuth Callback ---
  router.get('/google/callback', authMiddleware.rateLimit('google_oauth_callback', 30, 15 * 60 * 1000), async (request, response) => {
    const { code, state, error } = request.query ?? {};
    const baseOrigin = resolveCallbackOrigin(request) ?? '';
    const ipAddress = resolveClientIp(request);

    const fail = (message) => {
      clearOAuthCookies(response);
      response.redirect(authErrorRedirect(baseOrigin, message));
    };
    const auditFailure = (reason) => recordOAuthAudit(repository, {
      action: 'oauth.google.signin.failure',
      ipAddress,
      details: { provider: 'google', reason },
    });

    // The state cookie is validated before any branch: a forged or replayed
    // callback (including ?error=... and code-less hits) must not terminate or
    // imitate a handshake that this browser never started. The OAuth cookies are
    // deliberately left untouched on a mismatch, so an unsolicited callback
    // cannot cancel a genuine sign-in that is still in flight.
    const expectedState = request.cookies?.[oauthCookieName('state')];
    const stateMatches = typeof state === 'string' && typeof expectedState === 'string'
      && expectedState.length > 0 && safeCompare(state, expectedState);

    if (!stateMatches) {
      process.stderr.write('Google OAuth callback rejected: STATE_MISMATCH\n');
      await auditFailure('STATE_MISMATCH');
      response.redirect(authErrorRedirect(baseOrigin, OAUTH_FAILURE_MESSAGES.STATE_MISMATCH));
      return;
    }

    if (error) {
      const cancelled = error === 'access_denied';
      if (!cancelled) {
        process.stderr.write(`Google OAuth provider error: ${logSafeValue(error)}\n`);
      }
      await auditFailure(cancelled ? 'ACCESS_DENIED' : 'PROVIDER_ERROR');
      fail(cancelled ? 'Google sign-in was cancelled.' : DEFAULT_OAUTH_FAILURE_MESSAGE);
      return;
    }

    if (!code || typeof code !== 'string') {
      await auditFailure('MISSING_CODE');
      fail('Google sign-in could not be completed because the authorization code was missing.');
      return;
    }

    const codeVerifier = request.cookies?.[oauthCookieName('pkce')];
    if (typeof codeVerifier !== 'string' || codeVerifier.length === 0) {
      process.stderr.write('Google OAuth callback rejected: PKCE_MISSING\n');
      await auditFailure('PKCE_MISSING');
      fail(OAUTH_FAILURE_MESSAGES.PKCE_MISSING);
      return;
    }

    let googleIdentity;
    try {
      googleIdentity = await google.verifyGoogleAuthCode({
        code,
        state,
        expectedState,
        expectedNonce: request.cookies?.[oauthCookieName('nonce')],
        codeVerifier,
      });
    } catch (error_) {
      if (!(error_ instanceof ApiError)) {
        // Browser-facing endpoint: never leave the user on a JSON error page.
        process.stderr.write(`Google OAuth callback failed: ${logSafeValue(error_?.message ?? error_)}\n`);
        await auditFailure('CALLBACK_FAILED');
        fail(DEFAULT_OAUTH_FAILURE_MESSAGE);
        return;
      }
      process.stderr.write(`Google OAuth callback rejected: ${error_.code}\n`);
      await auditFailure(error_.code);
      fail(OAUTH_FAILURE_MESSAGES[error_.code] ?? DEFAULT_OAUTH_FAILURE_MESSAGE);
      return;
    }

    let resolved;
    try {
      resolved = await resolveGoogleUser(repository, googleIdentity);
      await establishSession(request, response, resolved.user);
    } catch (error_) {
      if (error_ instanceof ApiError) {
        process.stderr.write(`Google OAuth account resolution rejected: ${error_.code}\n`);
        await auditFailure(error_.code);
        fail(OAUTH_FAILURE_MESSAGES[error_.code] ?? DEFAULT_OAUTH_FAILURE_MESSAGE);
        return;
      }
      process.stderr.write(`Google OAuth account resolution failed: ${logSafeValue(error_?.message ?? error_)}\n`);
      await auditFailure('ACCOUNT_RESOLUTION_FAILED');
      fail(DEFAULT_OAUTH_FAILURE_MESSAGE);
      return;
    }

    await recordOAuthAudit(repository, {
      action: 'oauth.google.signin.success',
      userId: resolved.user.id,
      ipAddress,
      details: {
        provider: 'google',
        accountCreated: resolved.accountCreated,
        accountLinked: resolved.accountLinked,
      },
    });

    clearOAuthCookies(response);
    response.redirect(`${baseOrigin}/`);
  });

  return router;
}
