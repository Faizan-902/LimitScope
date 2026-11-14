import nodemailer from 'nodemailer';
import { ApiError } from '../errors.js';
import { readEmailConfig } from '../config.js';

const DEFAULT_LOCAL_PUBLIC_ORIGIN = 'http://127.0.0.1:5173';
const SMTP_TIMEOUTS = Object.freeze({
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
});

function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export function createSmtpTransportOptions(emailConfig) {
  if (!emailConfig || typeof emailConfig !== 'object') {
    throw new Error('SMTP email configuration is required');
  }
  return Object.freeze({
    host: emailConfig.host,
    port: emailConfig.port,
    secure: emailConfig.secure === true,
    requireTLS: emailConfig.requireTLS === true,
    auth: {
      user: emailConfig.user,
      pass: emailConfig.password,
    },
    ...SMTP_TIMEOUTS,
  });
}

function buildAuthLink(publicOrigin, mode, token) {
  if (!['verify', 'reset'].includes(mode)) throw new Error('Unknown authentication email mode');
  let parsed;
  try {
    parsed = new URL(publicOrigin);
  } catch {
    throw new Error('A valid public application origin is required to build authentication links');
  }
  if (parsed.origin !== publicOrigin || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('The public application origin must be an exact origin');
  }
  const url = new URL(parsed.origin);
  url.pathname = '/';
  url.searchParams.set('page', 'auth');
  url.searchParams.set('mode', mode);
  url.searchParams.set('token', token);
  return url.toString();
}

function createMockTransport(sentMailLog) {
  return {
    async sendMail(mailOptions) {
      sentMailLog.push({
        to: mailOptions.to,
        subject: mailOptions.subject,
        text: mailOptions.text,
        html: mailOptions.html,
        timestamp: new Date(),
      });
      return { messageId: `mock-${Date.now()}` };
    },
  };
}

export function createEmailService({
  publicOrigin = process.env.APP_ORIGIN ?? DEFAULT_LOCAL_PUBLIC_ORIGIN,
  emailConfig = null,
  accessMode = 'local-only',
  transport = null,
  capture = null,
} = {}) {
  const parsedOrigin = new URL(publicOrigin);
  if (parsedOrigin.origin !== publicOrigin) {
    throw new Error('Email links require an exact public application origin');
  }
  if (accessMode === 'hosted' && parsedOrigin.protocol !== 'https:') {
    throw new Error('Hosted email links require an HTTPS public origin');
  }
  if (accessMode === 'hosted' && isLoopbackHost(parsedOrigin.hostname)) {
    throw new Error('Hosted email links cannot use a loopback origin');
  }

  if (accessMode === 'hosted' && !emailConfig && !transport) {
    throw new Error('Hosted email requires SMTP configuration or an explicit transport');
  }

  const sentMailLog = capture ?? [];
  const mailer = transport ?? (emailConfig
    ? nodemailer.createTransport(createSmtpTransportOptions(emailConfig))
    : createMockTransport(sentMailLog));

  async function deliver(mailOptions) {
    try {
      return await mailer.sendMail(mailOptions);
    } catch {
      // Deliberately do not log the recipient, token, SMTP host, or provider
      // response: all of those can disclose account or infrastructure detail.
      process.stderr.write('Authentication email delivery failed\n');
      throw new ApiError(503, 'EMAIL_SERVICE_UNAVAILABLE', 'Email delivery is temporarily unavailable');
    }
  }

  async function sendVerificationEmail({ to, token }) {
    const verifyUrl = buildAuthLink(publicOrigin, 'verify', token);
    return deliver({
      from: emailConfig?.from ?? process.env.EMAIL_FROM ?? 'no-reply@limitscope.local',
      to,
      subject: 'Verify your LimitScope account',
      text: `Welcome to LimitScope!\n\nPlease verify your email address by visiting the link below:\n${verifyUrl}\n\nThis link will expire in 24 hours.`,
      html: `<p>Welcome to LimitScope!</p><p>Please verify your email address by clicking the link below:</p><p><a href="${verifyUrl}">${verifyUrl}</a></p><p>This link will expire in 24 hours.</p>`,
    });
  }

  async function sendPasswordResetEmail({ to, token }) {
    const resetUrl = buildAuthLink(publicOrigin, 'reset', token);
    return deliver({
      from: emailConfig?.from ?? process.env.EMAIL_FROM ?? 'no-reply@limitscope.local',
      to,
      subject: 'Reset your LimitScope password',
      text: `You requested a password reset for your LimitScope account.\n\nPlease reset your password by visiting the link below:\n${resetUrl}\n\nThis link will expire in 1 hour. If you did not request this, you can safely ignore this email.`,
      html: `<p>You requested a password reset for your LimitScope account.</p><p>Please reset your password by clicking the link below:</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>This link will expire in 1 hour. If you did not request this, you can safely ignore this email.</p>`,
    });
  }

  return Object.freeze({
    sendVerificationEmail,
    sendPasswordResetEmail,
    getSentMailLog: () => [...sentMailLog],
    clearSentMailLog: () => { sentMailLog.length = 0; },
  });
}

let defaultService = null;

function getDefaultService() {
  defaultService ??= createEmailService({
    publicOrigin: process.env.APP_ORIGIN ?? DEFAULT_LOCAL_PUBLIC_ORIGIN,
    emailConfig: readEmailConfig(process.env, { accessMode: process.env.LIMITSCOPE_ACCESS_MODE ?? 'local-only' }),
    accessMode: process.env.LIMITSCOPE_ACCESS_MODE ?? 'local-only',
  });
  return defaultService;
}

export function getSentMailLog() {
  return getDefaultService().getSentMailLog();
}

export function clearSentMailLog() {
  getDefaultService().clearSentMailLog();
}

export async function sendVerificationEmail(options) {
  return getDefaultService().sendVerificationEmail(options);
}

export async function sendPasswordResetEmail(options) {
  return getDefaultService().sendPasswordResetEmail(options);
}
