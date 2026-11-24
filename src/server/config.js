import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';

const DEFAULT_CLIENT_ORIGINS = Object.freeze([
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://[::1]:3000',
  'http://[::1]:5173',
]);

export const CLIENT_BUILD_DIRECTORY = fileURLToPath(new URL('../../dist/client/', import.meta.url));

function isLoopbackHost(host) {
  const value = host.toLowerCase().replace(/^\[|\]$/g, '');
  return value === 'localhost' || value === '::1' || (isIP(value) === 4 && value.startsWith('127.'));
}

export function readPort(value) {
  const port = Number(value ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT must be an integer from 1 through 65535');
  return port;
}

export function readAllowedOrigins(value, { accessMode = 'local-only' } = {}) {
  if (value === undefined || value === '') {
    return accessMode === 'hosted' ? [] : [...DEFAULT_CLIENT_ORIGINS];
  }
  const origins = value.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (origins.some((origin) => {
    try {
      const parsed = new URL(origin);
      if (accessMode === 'hosted') {
        return parsed.protocol !== 'https:'
          || parsed.origin !== origin
          || origin.includes('*');
      }
      return !['http:', 'https:'].includes(parsed.protocol)
        || parsed.origin !== origin
        || !isLoopbackHost(parsed.hostname);
    } catch {
      return true;
    }
  })) {
    throw new Error(accessMode === 'hosted'
      ? 'Hosted ALLOWED_ORIGINS must be a comma-separated list of exact HTTPS origins'
      : 'ALLOWED_ORIGINS must be a comma-separated list of exact loopback origins');
  }
  return [...new Set(origins)];
}

function readRequiredString(environment, name) {
  const value = environment[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${name} is required in hosted mode`);
  }
  return value.trim();
}

function readBoolean(environment, name) {
  const value = readRequiredString(environment, name);
  if (value !== 'true' && value !== 'false') {
    throw new Error(`${name} must be true or false`);
  }
  return value === 'true';
}

function previewOrigin(environment) {
  if (environment.VERCEL !== '1' || environment.VERCEL_ENV !== 'preview') return null;
  const hostname = environment.VERCEL_URL;
  if (typeof hostname !== 'string' || hostname.length > 253 || !hostname.endsWith('.vercel.app')) return null;
  const labels = hostname.split('.');
  if (labels.length < 3 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return `https://${hostname}`;
}

export function readEmailConfig(environment = process.env, { accessMode = 'local-only' } = {}) {
  const configuredHost = typeof environment.SMTP_HOST === 'string' ? environment.SMTP_HOST.trim() : '';
  if (!configuredHost && accessMode !== 'hosted') return null;

  const host = readRequiredString(environment, 'SMTP_HOST');
  const port = Number(readRequiredString(environment, 'SMTP_PORT'));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('SMTP_PORT must be an integer from 1 through 65535');
  }
  const secure = readBoolean(environment, 'SMTP_SECURE');
  if (port === 587 && secure) {
    throw new Error('SMTP_PORT 587 requires SMTP_SECURE=false and STARTTLS');
  }
  const user = readRequiredString(environment, 'SMTP_USER');
  const password = readRequiredString(environment, 'SMTP_PASSWORD');
  const from = readRequiredString(environment, 'EMAIL_FROM');

  return Object.freeze({
    host,
    port,
    secure,
    requireTLS: !secure && (accessMode === 'hosted' || port === 587),
    user,
    password,
    from,
  });
}

export function readRuntimeConfig(environment = process.env) {
  const host = environment.HOST ?? '127.0.0.1';
  const nodeEnv = environment.NODE_ENV ?? 'development';
  if (!['development', 'test', 'production'].includes(nodeEnv)) {
    throw new Error('NODE_ENV must be development, test, or production');
  }

  const accessMode = environment.LIMITSCOPE_ACCESS_MODE ?? 'local-only';
  if (!['local-only', 'hosted'].includes(accessMode)) {
    throw new Error('LIMITSCOPE_ACCESS_MODE must be local-only or hosted');
  }

  if (accessMode === 'local-only') {
    if (!isLoopbackHost(host)) throw new Error('HOST must be a loopback address; remote bindings are not supported');
    if (nodeEnv === 'production' && environment.LIMITSCOPE_ACCESS_MODE !== 'local-only') {
      throw new Error('Production startup requires LIMITSCOPE_ACCESS_MODE=local-only; remote access is not supported');
    }
    if (nodeEnv === 'production' && !existsSync(`${CLIENT_BUILD_DIRECTORY}/index.html`)) {
      throw new Error('Production startup requires a built frontend; run npm run build first');
    }
  }

  let appOrigin = null;
  const configuredAppOrigin = environment.APP_ORIGIN || (accessMode === 'hosted' ? previewOrigin(environment) : null);
  if (accessMode === 'hosted' && !configuredAppOrigin) {
    throw new Error('APP_ORIGIN is required in hosted mode');
  }
  if (configuredAppOrigin) {
    try {
      const parsedAppOrigin = new URL(configuredAppOrigin);
      if (parsedAppOrigin.origin !== configuredAppOrigin) {
        throw new Error('APP_ORIGIN must be an exact origin without trailing slash or path');
      }
      if (accessMode === 'hosted' && parsedAppOrigin.protocol !== 'https:') {
        throw new Error('Hosted APP_ORIGIN must use HTTPS');
      }
      appOrigin = configuredAppOrigin;
    } catch (error) {
      if (error?.message?.includes('APP_ORIGIN')) throw error;
      throw new Error('APP_ORIGIN must be a valid URL');
    }
  }

  const port = readPort(environment.PORT);
  const originHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const applicationOrigin = `http://${originHost}:${port}`;

  const configuredOrigins = readAllowedOrigins(environment.ALLOWED_ORIGINS, { accessMode });
  const allowedOrigins = accessMode === 'hosted'
    ? [...new Set([...configuredOrigins, ...(appOrigin ? [appOrigin] : [])])]
    : [...new Set([...configuredOrigins, applicationOrigin])];

  const serveClient = accessMode !== 'hosted' && (nodeEnv === 'production' || environment.SERVE_CLIENT === 'true');
  // Browser origin that OAuth callbacks return to. Explicit APP_ORIGIN wins;
  // Vercel previews use their validated deployment hostname when it is absent.
  const frontendOrigin = appOrigin ?? (accessMode === 'hosted' ? null : (serveClient ? applicationOrigin : 'http://127.0.0.1:5173'));
  const publicOrigin = appOrigin ?? frontendOrigin;
  if (accessMode === 'hosted' && (publicOrigin === null || !publicOrigin.startsWith('https://'))) {
    throw new Error('Hosted public URL origin must be an exact HTTPS APP_ORIGIN');
  }
  const email = readEmailConfig(environment, { accessMode });

  return Object.freeze({
    host,
    port,
    nodeEnv,
    accessMode,
    appOrigin,
    frontendOrigin,
    publicOrigin,
    allowedOrigins,
    serveClient,
    email,
  });
}
