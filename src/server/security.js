import { isIP } from 'node:net';
import { ApiError } from './errors.js';

const EXPENSIVE_PATHS = new Set(['/simulations', '/inference', '/inference/explain', '/experiments', '/benchmarks']);
const EXPENSIVE_PROFILE_PATH = /^\/api-profiles\/[^/]+\/(imports|import-preview|policy|simulate-policy)$/;

export function createFixedWindowLimiter({ maxRequests, windowMs, maxClients, now }) {
  const clients = new Map();
  return (clientKey) => {
    const timestamp = now();
    for (const [key, bucket] of clients) {
      if (timestamp >= bucket.resetAt) clients.delete(key);
    }
    let bucket = clients.get(clientKey);
    if (!bucket || timestamp >= bucket.resetAt) {
      if (clients.size >= maxClients) clients.delete(clients.keys().next().value);
      bucket = { count: 0, resetAt: timestamp + windowMs };
      clients.set(clientKey, bucket);
    }
    if (bucket.count >= maxRequests) {
      return { allowed: false, remaining: 0, resetAt: bucket.resetAt };
    }
    bucket.count += 1;
    return { allowed: true, remaining: maxRequests - bucket.count, resetAt: bucket.resetAt };
  };
}

// Resolves the client identity used for rate limiting. Behind a trusted proxy
// (hosted mode) the connecting socket is the proxy, so every client would share
// one bucket; only then is the forwarded address used.
//
// Vercel's edge overwrites X-Forwarded-For with the public client IP and does
// not forward a client-supplied value (vercel.com/docs/headers/request-headers).
// Express with `trust proxy = 1` therefore reads that single, proxy-controlled
// hop. In local mode proxy trust is disabled and `request.ip` is the socket
// address, so a forged X-Forwarded-For header is ignored.
function normalizeClientIp(address) {
  if (typeof address !== 'string' || address.includes('%')) return null;
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) return null;
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function resolveClientIp(request) {
  const trusted = request?.app?.get('trust proxy');
  return (trusted && normalizeClientIp(request.ip)) || normalizeClientIp(request?.socket?.remoteAddress) || 'unknown';
}

export function createRequestGuards({
  readiness = { maxRequests: 30, windowMs: 60_000 },
  general = { maxRequests: 120, windowMs: 60_000 },
  expensive = { maxRequests: 8, windowMs: 60_000 },
  maxConcurrentExpensive = 2,
  maxTrackedClients = 512,
  now = Date.now,
  rateLimitStore = null,
} = {}) {
  if (![readiness.maxRequests, readiness.windowMs, general.maxRequests, general.windowMs, expensive.maxRequests, expensive.windowMs, maxConcurrentExpensive, maxTrackedClients]
    .every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new TypeError('Request guard limits must be positive safe integers');
  }
  // Probes must not depend on a database write to check database availability.
  const readinessLimit = createFixedWindowLimiter({ ...readiness, maxClients: maxTrackedClients, now });
  const generalLimit = createFixedWindowLimiter({ ...general, maxClients: maxTrackedClients, now });
  const expensiveLimit = createFixedWindowLimiter({ ...expensive, maxClients: maxTrackedClients, now });
  let activeExpensive = 0;

  async function consume(request, kind, config, localLimiter) {
    if (!rateLimitStore) return { ...localLimiter(resolveClientIp(request)), limit: config.maxRequests };
    try {
      return await rateLimitStore.consume(`api:${kind}:${resolveClientIp(request)}`, { limit: config.maxRequests, windowMs: config.windowMs });
    } catch {
      throw new ApiError(503, 'RATE_LIMIT_UNAVAILABLE', 'API rate limiting is temporarily unavailable');
    }
  }

  function applyRateLimit(response, result, label) {
    response.set('RateLimit-Limit', String(result.limit));
    response.set('RateLimit-Remaining', String(result.remaining));
    response.set('RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
    if (result.allowed) return false;
    response.set('Retry-After', String(Math.max(1, Math.ceil((result.resetAt - now()) / 1000))));
    response.status(429).json({ error: { code: 'RATE_LIMITED', message: `Request limit exceeded for ${label}; retry after the indicated delay` } });
    return true;
  }

  const readinessMiddleware = (request, response, next) => {
    const result = readinessLimit(resolveClientIp(request));
    if (!applyRateLimit(response, { ...result, limit: readiness.maxRequests }, 'readiness probes')) next();
  };

  const generalMiddleware = async (request, response, next) => {
    try {
      const result = await consume(request, 'general', general, generalLimit);
      if (!applyRateLimit(response, result, 'API requests')) next();
    } catch (error) { next(error); }
  };

  const expensiveMiddleware = async (request, response, next) => {
    if (request.method !== 'POST') return next();
    const path = request.path.toLowerCase().replace(/\/+$/, '');
    if (!EXPENSIVE_PATHS.has(path) && !EXPENSIVE_PROFILE_PATH.test(path)) return next();
    try {
      const result = await consume(request, 'expensive', expensive, expensiveLimit);
      if (applyRateLimit(response, result, 'simulation and analysis operations')) return;
      if (activeExpensive >= maxConcurrentExpensive) {
        response.set('Retry-After', '1');
        response.status(429).json({ error: { code: 'COMPUTATION_BUSY', message: 'All bounded computation slots are in use; retry shortly' } });
        return;
      }
      activeExpensive += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        activeExpensive -= 1;
      };
      response.once('finish', release);
      response.once('close', release);
      next();
    } catch (error) { next(error); }
  };

  return Object.freeze({ generalMiddleware, expensiveMiddleware, readinessMiddleware });
}

export function createOriginGuard(allowedOrigins) {
  const allowlist = new Set(allowedOrigins);
  return (request, _response, next) => {
    const origin = request.get('Origin');
    if (origin && !allowlist.has(origin)) {
      next(new ApiError(403, 'ORIGIN_NOT_ALLOWED', 'This browser origin is not allowed'));
      return;
    }
    next();
  };
}
