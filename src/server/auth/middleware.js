import {
  extractSessionTokenDetails,
  validateSession,
  readCsrfToken,
} from './session.js';
import { hashToken, safeCompare } from './tokens.js';
import { ApiError } from '../errors.js';
import { resolveClientIp } from '../security.js';
import { createMemoryRateLimitStore } from './rate-limit-store.js';

// These endpoints establish a session or consume a single-use emailed token.
// They are protected by the Origin guard, and requiring a CSRF cookie before a
// user can sign in would break clients whose cookies were partially cleared.
const DEFAULT_CSRF_EXEMPT_PATHS = Object.freeze([
  '/auth/signin',
  '/auth/signup',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/verify-email',
  '/auth/resend-verification',
]);

export function createAuthMiddleware(repository, {
  rateLimitStore = createMemoryRateLimitStore(),
  csrfExemptPaths = DEFAULT_CSRF_EXEMPT_PATHS,
} = {}) {
  // Normalize configured exemptions the same way as request paths so a caller
  // cannot accidentally lose an exemption to case or a trailing slash.
  const csrfExempt = new Set(csrfExemptPaths.map((path) => path.toLowerCase().replace(/\/+$/, '')));

  const authenticate = async (request, _response, next) => {
    try {
      const sessionTokenDetails = extractSessionTokenDetails(request);
      if (!sessionTokenDetails) {
        request.user = null;
        request.session = null;
        return next();
      }

      const session = await validateSession(repository, sessionTokenDetails.token);
      if (!session) {
        request.user = null;
        request.session = null;
        return next();
      }

      request.user = session.user;
      request.session = session;
      return next();
    } catch (error) {
      return next(error);
    }
  };

  const requireAuth = (request, _response, next) => {
    if (!request.user) {
      return next(new ApiError(401, 'UNAUTHORIZED', 'Authentication required to access this resource'));
    }
    return next();
  };

  const verifyCsrf = (request, _response, next) => {
    const isStateChanging = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method);
    if (!isStateChanging) return next();

    // Only cookie-authenticated requests carry ambient credentials and can be
    // forged by another origin. Bearer-token clients are not CSRF-able.
    const hasSessionCookie = Boolean(extractSessionTokenDetails(request)?.cookieName);
    if (!hasSessionCookie) return next();
    // Express routes are case-insensitive and non-strict about a trailing slash;
    // compare the same way so a pre-auth path is not accidentally enforced.
    const normalizedPath = typeof request.path === 'string'
      ? request.path.toLowerCase().replace(/\/+$/, '')
      : '';
    if (csrfExempt.has(normalizedPath)) return next();

    const csrf = readCsrfToken(request);
    const csrfHeader = request.get?.('x-csrf-token');
    if (!csrf || typeof csrfHeader !== 'string' || !safeCompare(csrfHeader, csrf.token)) {
      return next(new ApiError(403, 'CSRF_TOKEN_INVALID', 'Invalid or missing CSRF token'));
    }
    return next();
  };

  async function enforceRateLimit(action, subject, maxRequests, windowMs, response) {
    let result;
    try {
      result = await rateLimitStore.consume(`auth:${action}:${subject}`, { limit: maxRequests, windowMs });
    } catch {
      // Authentication throttling is a security control. If the shared store
      // cannot enforce it, reject the attempt instead of allowing unlimited
      // cross-instance retries.
      throw new ApiError(503, 'AUTH_RATE_LIMIT_UNAVAILABLE', 'Authentication rate limiting is temporarily unavailable; try again shortly');
    }
    if (!result?.allowed) {
      if (typeof response?.set === 'function' && Number.isFinite(result?.resetAt)) {
        response.set('Retry-After', String(Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000))));
      }
      throw new ApiError(429, 'AUTH_RATE_LIMITED', `Too many ${action.replace(/_/g, ' ')} attempts. Please try again later.`);
    }
  }

  const rateLimit = (action, maxRequests, windowMs) => async (request, response, next) => {
    try {
      await enforceRateLimit(action, resolveClientIp(request), maxRequests, windowMs, response);
    } catch (error) {
      return next(error);
    }
    return next();
  };

  const rateLimitEmail = (action, email, maxRequests, windowMs, response) =>
    enforceRateLimit(action, `email:${hashToken(email)}`, maxRequests, windowMs, response);

  return Object.freeze({
    authenticate,
    requireAuth,
    verifyCsrf,
    rateLimit,
    rateLimitEmail,
  });
}
