import { randomBytes } from 'node:crypto';
import { generateSecureToken, hashToken } from './tokens.js';

// Hosted (HTTPS) deployments issue and accept only the `__Host-` names. A
// subdomain can plant a Domain-scoped legacy cookie, so accepting the legacy
// name in hosted mode would reintroduce session fixation; hosted users sign in
// once after upgrading. Local HTTP development keeps the legacy names.
export const LEGACY_SESSION_COOKIE_NAME = 'limitscope_session';
export const LEGACY_CSRF_COOKIE_NAME = 'limitscope_csrf';
export const HOST_SESSION_COOKIE_NAME = '__Host-limitscope_session';
export const HOST_CSRF_COOKIE_NAME = '__Host-limitscope_csrf';

const ABSOLUTE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const IDLE_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
const ACTIVITY_WRITE_INTERVAL_MS = 60 * 1000;

// `__Host-` requires Secure, Path=/, and no Domain. Only hosted deployments are
// guaranteed to be HTTPS, so local HTTP development keeps the legacy names.
export function useHostPrefixedCookies({ accessMode = process.env.LIMITSCOPE_ACCESS_MODE ?? 'local-only' } = {}) {
  return accessMode === 'hosted';
}

export function getSessionCookieName(options = {}) {
  return useHostPrefixedCookies(options) ? HOST_SESSION_COOKIE_NAME : LEGACY_SESSION_COOKIE_NAME;
}

export function getCsrfCookieName(options = {}) {
  return useHostPrefixedCookies(options) ? HOST_CSRF_COOKIE_NAME : LEGACY_CSRF_COOKIE_NAME;
}

// Reads and writes use exactly one name. Hosted mode never falls back to the
// legacy name (see the comment above); local mode only uses the legacy name.
export function getSessionCookieNames(options = {}) {
  return [getSessionCookieName(options)];
}

export function getCsrfCookieNames(options = {}) {
  return [getCsrfCookieName(options)];
}

export function getCookieOptions({ nodeEnv = process.env.NODE_ENV ?? 'development', maxAge = ABSOLUTE_EXPIRY_MS } = {}) {
  const isSecure = nodeEnv === 'production' || process.env.LIMITSCOPE_ACCESS_MODE === 'hosted';
  // The local HTTP escape hatch is never honoured in hosted mode: cookies must
  // stay Secure there even if COOKIE_INSECURE_DEV is set by mistake.
  const allowInsecure = process.env.COOKIE_INSECURE_DEV === 'true' && process.env.LIMITSCOPE_ACCESS_MODE !== 'hosted';
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecure && !allowInsecure,
    path: '/',
    maxAge,
  };
}

export function getCsrfCookieOptions({ nodeEnv = process.env.NODE_ENV ?? 'development', maxAge = ABSOLUTE_EXPIRY_MS } = {}) {
  const isSecure = nodeEnv === 'production' || process.env.LIMITSCOPE_ACCESS_MODE === 'hosted';
  const allowInsecure = process.env.COOKIE_INSECURE_DEV === 'true' && process.env.LIMITSCOPE_ACCESS_MODE !== 'hosted';
  return {
    httpOnly: false, // readable by JS for header submission
    sameSite: 'lax',
    secure: isSecure && !allowInsecure,
    path: '/',
    maxAge,
  };
}

export function generateCsrfToken() {
  return randomBytes(16).toString('hex');
}

export async function createNewSession(repository, { userId, ipAddress, userAgent, expectedPasswordHash, previousSessionTokenHash }) {
  const plaintextToken = generateSecureToken();
  const sessionTokenHash = hashToken(plaintextToken);
  const expiresAt = new Date(Date.now() + ABSOLUTE_EXPIRY_MS);

  const created = await repository.createSession({
    sessionTokenHash,
    userId,
    expiresAt,
    ipAddress,
    userAgent,
    expectedPasswordHash,
    previousSessionTokenHash,
  });

  if (created === false) return null;

  return { plaintextToken, expiresAt };
}

export function extractSessionTokenDetails(request) {
  // 1. From the single cookie name valid for this access mode
  for (const name of getSessionCookieNames()) {
    const value = request?.cookies?.[name];
    if (value) return { token: value, cookieName: name };
  }
  // 2. From Authorization header: Bearer <token>
  const authHeader = request?.get?.('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return { token, cookieName: null };
  }
  return null;
}

export function extractSessionToken(request) {
  return extractSessionTokenDetails(request)?.token ?? null;
}

export function readCsrfToken(request) {
  for (const name of getCsrfCookieNames()) {
    const token = request?.cookies?.[name];
    if (token) return { token, cookieName: name };
  }
  return null;
}

export function clearAuthCookies(response) {
  // A `__Host-` cookie must be deleted with a Secure Set-Cookie header too;
  // otherwise browsers reject the deletion and the cookie survives logout.
  response.clearCookie(HOST_SESSION_COOKIE_NAME, { path: '/', secure: true, httpOnly: true, sameSite: 'lax' });
  response.clearCookie(HOST_CSRF_COOKIE_NAME, { path: '/', secure: true, sameSite: 'lax' });
  response.clearCookie(LEGACY_SESSION_COOKIE_NAME, { path: '/' });
  response.clearCookie(LEGACY_CSRF_COOKIE_NAME, { path: '/' });
}

export async function validateSession(repository, sessionToken) {
  if (!sessionToken || typeof sessionToken !== 'string') return null;
  const sessionTokenHash = hashToken(sessionToken);
  const session = await repository.findSessionByHash(sessionTokenHash);
  if (!session) return null;

  // Check if revoked
  if (session.revokedAt) return null;

  // Check absolute expiry
  const now = new Date();
  if (now >= session.expiresAt) return null;

  const lastActive = session.lastActivityAt ? new Date(session.lastActivityAt) : session.createdAt ? new Date(session.createdAt) : null;
  if (lastActive && now.getTime() - lastActive.getTime() >= IDLE_EXPIRY_MS) return null;
  if (lastActive && now.getTime() - lastActive.getTime() >= ACTIVITY_WRITE_INTERVAL_MS) {
    if (!repository.touchSession) return null;
    const touched = await repository.touchSession(sessionTokenHash, {
      now,
      idleCutoff: new Date(now.getTime() - IDLE_EXPIRY_MS),
    });
    if (!touched) return null;
  }

  return session;
}
