import { waitUntil } from '@vercel/functions';
import { getPrismaClient } from '../src/db/prisma.js';
import { createRepositories } from '../src/db/repositories.js';
import { createApp, HEALTH_PATHS, READY_PATHS } from '../src/server/app.js';
import { readRuntimeConfig } from '../src/server/config.js';
import { createRetentionHandler, RETENTION_PATH } from '../src/server/retention-handler.js';

let appInstance = null;
let repositoryInstance = null;
let readinessPromise = null;
const probePaths = new Set([...HEALTH_PATHS, ...READY_PATHS]);
const retentionHandler = createRetentionHandler();

// A deployed Vercel function must never run the local-only profile: that would
// silently fall back to per-instance rate limits, disable `__Host-` cookies,
// and disable proxy trust. Fail loudly instead.
export function assertDeployedAccessMode(config, env = process.env) {
  const deployed = env.VERCEL === '1' && ['production', 'preview'].includes(env.VERCEL_ENV);
  if (deployed && config.accessMode !== 'hosted') {
    throw new Error('LIMITSCOPE_ACCESS_MODE=hosted is required in deployed Vercel environments');
  }
}

export function getApp() {
  if (!appInstance) {
    // Check the deployment mode before full config validation so a missing or
    // local-only mode reports the actionable error, not a downstream one.
    assertDeployedAccessMode(
      { accessMode: process.env.LIMITSCOPE_ACCESS_MODE ?? 'local-only' },
      process.env,
    );
    const config = readRuntimeConfig(process.env);
    const prisma = getPrismaClient({
      connectionString: process.env.DATABASE_URL,
      nodeEnv: config.nodeEnv,
      accessMode: config.accessMode,
    });
    const repository = createRepositories(prisma);
    repositoryInstance = repository;
    appInstance = createApp({
      repository,
      allowedOrigins: config.allowedOrigins,
      frontendOrigin: config.frontendOrigin,
      publicOrigin: config.publicOrigin,
      emailConfig: config.email,
      scheduleAuthEmail: process.env.VERCEL === '1' ? waitUntil : null,
      serveClient: false, // Vercel serves static assets directly via Edge CDN
      // Hosted Vercel requests enter through its managed edge, which replaces X-Forwarded-For.
      trustProxy: process.env.VERCEL === '1' && config.accessMode === 'hosted' ? 1 : config.trustProxy,
      accessMode: config.accessMode,
    });
  }
  return appInstance;
}

export default async function handler(req, res) {
  const path = (req.url ?? '').split('?')[0].toLowerCase().replace(/\/+$/, '');
  if (path === RETENTION_PATH) return retentionHandler(req, res);
  let app;
  try {
    app = getApp();
  } catch {
    // Configuration failures happen before Express installs its error handler.
    // Keep provider credentials and initialization traces out of HTTP responses.
    process.stderr.write('LimitScope runtime initialization failed\n');
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '30');
    res.end(JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'The service is temporarily unavailable. Please try again shortly.' } }));
    return;
  }
  const bypassReadiness = (req.method === 'GET' || req.method === 'HEAD') && probePaths.has(path);
  if (!bypassReadiness) {
    try {
      readinessPromise ??= repositoryInstance.checkReady();
      await readinessPromise;
    } catch {
      readinessPromise = null;
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', '30');
      res.end(JSON.stringify({ status: 'unavailable' }));
      return;
    }
  }
  return app(req, res);
}
