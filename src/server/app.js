import { MAX_IMPORT_BODY_BYTES } from '../shared/import-limits.js';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { basename } from 'node:path';
import { CLIENT_BUILD_DIRECTORY } from './config.js';
import { DatabaseCapacityError, DatabaseOperationError } from '../db/errors.js';
import { API_LIMITS } from './validation.js';
import { ApiError } from './errors.js';
import { createV1Router } from './routes/v1.js';
import { createOriginGuard, createRequestGuards } from './security.js';
import { createAuthMiddleware } from './auth/middleware.js';
import { createEmailService } from './auth/email.js';
import { createMemoryRateLimitStore, createSharedRateLimitStore } from './auth/rate-limit-store.js';

export const HEALTH_PATHS = Object.freeze(['/health', '/api/health', '/api/v1/health']);
export const READY_PATHS = Object.freeze(['/ready', '/api/ready', '/api/v1/ready']);

function defaultLogEvent(event) {
  process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), entryPoint: 'http', ...event })}\n`);
}

function routeName(request) {
  const path = request.route?.path;
  if (typeof path !== 'string') return 'unmatched';
  if (path.startsWith('/api/v1/')) return path;
  const base = request.baseUrl || (request.originalUrl?.startsWith('/api/v1/') ? '/api/v1' : '');
  return `${base}${path}`;
}

export function createApp({
  repository,
  benchmarkRunner,
  allowedOrigins = ['http://127.0.0.1:3000', 'http://127.0.0.1:5173', 'http://localhost:3000', 'http://localhost:5173', 'http://[::1]:3000', 'http://[::1]:5173'],
  frontendOrigin = null,
  publicOrigin = null,
  emailConfig = null,
  emailService = null,
  scheduleAuthEmail = null,
  requestGuardOptions,
  serveClient = false,
  clientBuildDirectory = CLIENT_BUILD_DIRECTORY,
  trustProxy = false,
  accessMode = 'local-only',
  logEvent = defaultLogEvent,
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) {
    app.set('trust proxy', typeof trustProxy === 'boolean' ? 1 : trustProxy);
  } else {
    app.disable('trust proxy');
  }
  app.use((request, response, next) => {
    const requestId = randomUUID();
    const started = performance.now();
    request.id = requestId;
    response.setHeader('X-Request-Id', requestId);
    let logged = false;
    const record = (aborted) => {
      if (logged) return;
      logged = true;
      logEvent({
        event: 'http_request', requestId, method: request.method,
        route: routeName(request), status: aborted ? 499 : response.statusCode,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
      });
    };
    response.on('finish', () => record(false));
    response.on('close', () => record(!response.writableFinished));
    next();
  });
  app.use(helmet(accessMode === 'local-only' ? {
    strictTransportSecurity: false,
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } },
  } : {}));
  app.use(cookieParser());
  app.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });
  const guards = createRequestGuards({
    ...requestGuardOptions,
    ...(accessMode === 'hosted' ? { rateLimitStore: createSharedRateLimitStore({ repository, scopeType: 'api_rate_limit' }) } : {}),
  });
  const resolvedEmailService = emailService ?? createEmailService({
    publicOrigin: publicOrigin ?? frontendOrigin ?? 'http://127.0.0.1:5173',
    emailConfig,
    accessMode,
  });
  const authMiddleware = repository
    ? createAuthMiddleware(repository, {
      rateLimitStore: accessMode === 'hosted'
        ? createSharedRateLimitStore({ repository })
        : createMemoryRateLimitStore(),
    })
    : null;

  const handleHealth = (_request, response) => response.json({ status: 'ok' });
  const handleReady = async (request, response) => {
    const versioned = request.route.path === '/api/v1/ready';
    try {
      if (repository) {
        if (!await repository.checkReady()) throw new DatabaseOperationError();
      } else if (versioned) {
        throw new DatabaseOperationError();
      }
      response.json({ status: 'ready' });
    } catch {
      logEvent({ event: 'readiness_failure', requestId: request.id, code: 'DATABASE_UNAVAILABLE' });
      response.status(503).json(versioned
        ? { error: { code: 'DATABASE_UNAVAILABLE', message: 'The database is unavailable or not ready to serve this request' } }
        : { status: 'unavailable' });
    }
  };

  app.use('/api/v1', createOriginGuard(allowedOrigins));
  for (const path of HEALTH_PATHS) app.get(path, handleHealth);
  for (const path of READY_PATHS) app.get(path, guards.readinessMiddleware, handleReady);
  app.use('/api/v1', guards.generalMiddleware);
  const jsonParser = express.json({ limit: API_LIMITS.maxJsonBodyBytes, strict: true, inflate: false });
  const importParser = express.json({ limit: MAX_IMPORT_BODY_BYTES, strict: true, inflate: false });
  const boundedRawParser = express.raw({ limit: API_LIMITS.maxJsonBodyBytes, inflate: false, type: () => true });
  app.use('/api/v1', (request, response, next) => {
    const hasBody = Number(request.headers['content-length'] ?? 0) > 0 || request.headers['transfer-encoding'] !== undefined;
    if (!hasBody) return next();
    // Defer the larger envelope until authentication, CSRF and computation guards pass.
    if (authMiddleware && request.method === 'POST' && request.is('application/json')
      && /^\/api-profiles\/[^/]+\/(imports|import-preview)\/?$/i.test(request.path)) {
      response.locals.importBody = true;
      return next();
    }
    return (request.is('application/json') ? jsonParser : boundedRawParser)(request, response, next);
  });
  if (authMiddleware) {
    app.use('/api/v1', authMiddleware.authenticate);
    // Must run after authenticate: the check only applies to requests that
    // present a session cookie, and OAuth callbacks are GET requests.
    app.use('/api/v1', authMiddleware.verifyCsrf);
  }
  app.use('/api/v1', guards.expensiveMiddleware);
  app.use('/api/v1', (request, response, next) => {
    if (!response.locals.importBody) return next();
    return authMiddleware.requireAuth(request, response, error => {
      if (error) return next(error);
      return importParser(request, response, next);
    });
  });
  app.use('/api/v1', (request, _response, next) => {
    if (request.method !== 'POST') return next();
    const hasBody = Number(request.headers['content-length'] ?? 0) > 0 || request.headers['transfer-encoding'] !== undefined;
    // Body-less POSTs (sign-out, benchmarks) are valid and carry no content
    // type. Only a supplied body must be JSON.
    if (hasBody && !request.is('application/json')) {
      return next(new ApiError(415, 'UNSUPPORTED_MEDIA', 'POST requests with a body must use application/json'));
    }
    return next();
  });
  app.use('/api/v1', createV1Router({
    repository,
    accessMode,
    ...(benchmarkRunner ? { benchmarkRunner } : {}),
    authMiddleware,
    allowedOrigins,
    frontendOrigin,
    publicOrigin,
    emailService: resolvedEmailService,
    scheduleAuthEmail,
  }));
  if (serveClient) {
    app.use(express.static(clientBuildDirectory, {
      dotfiles: 'deny',
      fallthrough: true,
      index: false,
      maxAge: '1h',
      setHeaders(response, filePath) {
        if (basename(filePath) === 'index.html') response.setHeader('Cache-Control', 'no-cache');
        else response.removeHeader('Cache-Control');
      },
    }));
    app.use((request, response, next) => {
      if (request.method !== 'GET' || /^\/api(?:\/|$)/.test(request.path) || !request.accepts('html')) {
        next();
        return;
      }
      response.sendFile('index.html', { root: clientBuildDirectory, headers: { 'Cache-Control': 'no-cache' } }, (error) => {
        if (error) next(error);
      });
    });
  }
  app.use((_request, _response, next) => next(new ApiError(404, 'NOT_FOUND', 'Route not found')));
  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    if (error instanceof ApiError) {
      return response.status(error.status).json({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof DatabaseOperationError) {
      logEvent({ event: 'request_failure', requestId: request.id, route: routeName(request), code: 'DATABASE_UNAVAILABLE' });
      return response.status(503).json({ error: { code: 'DATABASE_UNAVAILABLE', message: 'The database is unavailable or not ready to serve this request' } });
    }
    if (error instanceof DatabaseCapacityError) {
      return response.status(503).json({ error: { code: 'STORAGE_CAPACITY_REACHED', message: 'The local record capacity is full; operator maintenance is required' } });
    }
    if (error?.type === 'entity.too.large') {
      return response.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: `JSON body exceeds ${response.locals.importBody ? MAX_IMPORT_BODY_BYTES : API_LIMITS.maxJsonBodyBytes} bytes` } });
    }
    if (error?.type === 'entity.parse.failed' || error instanceof SyntaxError) {
      return response.status(400).json({ error: { code: 'MALFORMED_JSON', message: 'Request body must be valid JSON' } });
    }
    if (error?.type === 'encoding.unsupported' || error?.type === 'charset.unsupported') {
      return response.status(415).json({ error: { code: 'UNSUPPORTED_MEDIA', message: 'Unsupported request encoding or character set' } });
    }
    logEvent({ event: 'request_failure', requestId: request.id, route: routeName(request), code: 'INTERNAL_ERROR', errorType: error instanceof Error ? error.constructor.name : typeof error });
    return response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } });
  });
  return app;
}
