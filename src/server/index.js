import { getPrismaClient } from '../db/prisma.js';
import { createRepositories } from '../db/repositories.js';
import { createApp } from './app.js';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readRuntimeConfig } from './config.js';

const PROJECT_ENV_FILE = fileURLToPath(new URL('../../.env', import.meta.url));

// Loads the project-root .env regardless of the caller's working directory.
// process.loadEnvFile never overrides variables already present in the
// environment, so explicit shell/Vercel configuration still wins.
export function loadProjectEnvFile(envFile = PROJECT_ENV_FILE) {
  if (!existsSync(envFile)) return false;
  try {
    process.loadEnvFile(envFile);
    return true;
  } catch {
    process.stderr.write('Could not load .env from the project root\n');
    return false;
  }
}

export async function startServer(environment = process.env, { emailService } = {}) {
  const config = readRuntimeConfig(environment);
  const prisma = getPrismaClient({ connectionString: environment.DATABASE_URL, nodeEnv: config.nodeEnv, accessMode: config.accessMode });
  const repository = createRepositories(prisma);
  try {
    await repository.checkReady();
  } catch {
    await prisma.$disconnect().catch(() => {});
    throw new Error('PostgreSQL is unavailable or migrations have not been applied');
  }
  const pendingAuthEmails = new Set();
  function scheduleAuthEmail(task) {
    pendingAuthEmails.add(task);
    const remove = () => pendingAuthEmails.delete(task);
    void task.then(remove, remove);
  }
  const app = createApp({
    repository,
    allowedOrigins: config.allowedOrigins,
    frontendOrigin: config.frontendOrigin,
    publicOrigin: config.publicOrigin,
    emailConfig: config.email,
    emailService,
    scheduleAuthEmail,
    serveClient: config.serveClient,
    trustProxy: config.trustProxy,
    accessMode: config.accessMode,
  });
  const server = createServer(app);
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.timeout = 30_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  }).catch(async (error) => {
    await prisma.$disconnect().catch(() => {});
    throw new Error(error.code === 'EADDRINUSE' ? `PORT ${config.port} is already in use` : 'HTTP server could not start');
  });
  process.stdout.write(`LimitScope listening in ${config.nodeEnv} ${config.accessMode} mode on ${config.host}:${server.address().port}\n`);

  let shutdownPromise;
  function shutdown(signal) {
    shutdownPromise ??= (async () => {
      process.stdout.write(`Received ${signal}; shutting down\n`);
      const forcedExit = setTimeout(() => process.exit(1), 10_000);
      forcedExit.unref();
      let exitCode = 0;
      try {
        await new Promise((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          server.closeIdleConnections?.();
        });
      } catch {
        process.stderr.write('HTTP server shutdown failed\n');
        exitCode = 1;
      }
      try {
        // After the listener drains, no request can register another job.
        await Promise.allSettled(pendingAuthEmails);
        await prisma.$disconnect();
      } catch {
        process.stderr.write('Database pool shutdown failed\n');
        exitCode = 1;
      } finally {
        process.off('SIGINT', onInterrupt);
        process.off('SIGTERM', onTerminate);
        clearTimeout(forcedExit);
        process.exitCode = exitCode;
      }
    })();
    return shutdownPromise;
  }
  const onInterrupt = () => void shutdown('SIGINT');
  const onTerminate = () => void shutdown('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  return Object.freeze({ server, prisma, shutdown });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadProjectEnvFile();
  startServer().catch((error) => {
    process.stderr.write(`LimitScope startup failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
