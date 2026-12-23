import assert from 'node:assert/strict';
import test from 'node:test';
import { readEmailConfig, readRuntimeConfig } from '../src/server/config.js';
import { createEmailService, createSmtpTransportOptions } from '../src/server/auth/email.js';
import { ApiError } from '../src/server/errors.js';

const HOSTED_EMAIL = Object.freeze({
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: '587',
  SMTP_SECURE: 'false',
  SMTP_USER: 'mailer',
  SMTP_PASSWORD: 'placeholder-password',
  EMAIL_FROM: 'LimitScope <no-reply@example.test>',
});

function hosted(overrides = {}) {
  return readRuntimeConfig({
    LIMITSCOPE_ACCESS_MODE: 'hosted',
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.test',
    ...HOSTED_EMAIL,
    ...overrides,
  });
}

test('hosted runtime config requires an exact HTTPS APP_ORIGIN and complete SMTP settings', () => {
  const config = hosted();
  assert.equal(config.publicOrigin, 'https://app.example.test');
  assert.equal(config.email.port, 587);
  assert.equal(config.email.secure, false);
  assert.equal(config.email.requireTLS, true);
  assert.equal(config.email.from, HOSTED_EMAIL.EMAIL_FROM);

  assert.throws(
    () => readRuntimeConfig({ LIMITSCOPE_ACCESS_MODE: 'hosted', NODE_ENV: 'production', ...HOSTED_EMAIL }),
    /APP_ORIGIN is required in hosted mode/,
  );
  assert.throws(() => hosted({ APP_ORIGIN: 'http://app.example.test' }), /Hosted APP_ORIGIN must use HTTPS/);
  assert.throws(() => hosted({ APP_ORIGIN: 'https://app.example.test/' }), /exact origin/);
  assert.throws(() => hosted({ SMTP_HOST: '' }), /SMTP_HOST is required/);
  assert.throws(() => hosted({ SMTP_PORT: 'abc' }), /SMTP_PORT/);
  assert.throws(() => hosted({ SMTP_SECURE: 'yes' }), /SMTP_SECURE must be true or false/);
  assert.throws(() => hosted({ SMTP_SECURE: 'true' }), /STARTTLS/);
  assert.throws(() => hosted({ EMAIL_FROM: '' }), /EMAIL_FROM is required/);
});

test('runtime rejects origins outside its access mode and multiline email senders', () => {
  for (const appOrigin of ['https://localhost.', 'https://127.0.0.2', 'https://[::1]', 'https://[::ffff:7f00:1]']) {
    assert.throws(() => hosted({ APP_ORIGIN: appOrigin }), /Hosted APP_ORIGIN must not use a loopback/);
  }
  assert.throws(() => readRuntimeConfig({ LIMITSCOPE_ACCESS_MODE: 'local-only', APP_ORIGIN: 'https://app.example.test' }), /Local APP_ORIGIN must use a loopback/);
  assert.throws(() => hosted({ EMAIL_FROM: 'sender@example.test\r\n' }), /EMAIL_FROM.*line breaks/);
  assert.equal(readRuntimeConfig({ LIMITSCOPE_ACCESS_MODE: 'local-only', APP_ORIGIN: 'http://[::1]:5173' }).appOrigin, 'http://[::1]:5173');
});

test('local runtime config keeps the development email fallback but rejects partial SMTP settings', () => {
  const local = readRuntimeConfig({ NODE_ENV: 'test', HOST: '127.0.0.1' });
  assert.equal(local.email, null);
  assert.equal(local.publicOrigin, 'http://127.0.0.1:5173');
  const template = readRuntimeConfig({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    SMTP_PORT: '587',
    SMTP_SECURE: 'false',
    EMAIL_FROM: 'LimitScope <no-reply@example.test>',
  });
  assert.equal(template.email, null, 'an empty SMTP_HOST keeps local mock delivery');
  assert.throws(
    () => readRuntimeConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', SMTP_HOST: 'smtp.example.test' }),
    /SMTP_PORT is required/,
  );
});

test('SMTP transport options include connection, greeting, and socket timeouts plus STARTTLS', () => {
  const options = createSmtpTransportOptions(readEmailConfig({
    ...HOSTED_EMAIL,
    LIMITSCOPE_ACCESS_MODE: 'hosted',
  }, { accessMode: 'hosted' }));
  assert.deepEqual(options, {
    host: 'smtp.example.test',
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: 'mailer', pass: 'placeholder-password' },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
});

test('hosted SMTP requires encrypted transport on nonstandard ports', () => {
  const starttls = hosted({ SMTP_PORT: '2525', SMTP_SECURE: 'false' }).email;
  assert.equal(starttls.requireTLS, true);
  assert.equal(createSmtpTransportOptions(starttls).requireTLS, true);
  const implicit = hosted({ SMTP_PORT: '465', SMTP_SECURE: 'true' }).email;
  assert.equal(implicit.secure, true);
  assert.equal(createSmtpTransportOptions(implicit).secure, true);
});

test('authentication emails use the configured public origin and never fall back to localhost in hosted mode', async () => {
  const sent = [];
  const service = createEmailService({
    publicOrigin: 'https://app.example.test',
    accessMode: 'hosted',
    transport: { async sendMail(mailOptions) { sent.push(mailOptions); return { messageId: 'test' }; } },
  });
  await service.sendVerificationEmail({ to: 'person@example.test', token: 'verification-token' });
  await service.sendPasswordResetEmail({ to: 'person@example.test', token: 'reset-token' });

  const mail = sent;
  assert.equal(mail.length, 2);
  assert.match(mail[0].text, /https:\/\/app\.example\.test\/\?page=auth&mode=verify&token=verification-token/);
  assert.match(mail[1].text, /https:\/\/app\.example\.test\/\?page=auth&mode=reset&token=reset-token/);
  assert.doesNotMatch(mail.map((item) => item.text).join('\n'), /localhost|127\.0\.0\.1/);

  assert.throws(
    () => createEmailService({ publicOrigin: 'http://app.example.test', accessMode: 'hosted' }),
    /HTTPS public origin/,
  );
  assert.throws(
    () => createEmailService({ publicOrigin: 'https://127.0.0.1', accessMode: 'hosted' }),
    /cannot use a loopback origin/,
  );
  assert.throws(
    () => createEmailService({ publicOrigin: 'https://app.example.test', accessMode: 'hosted' }),
    /Hosted email requires SMTP configuration/,
  );
});

test('delivery failures are generic and do not put recipients or tokens in logs', async () => {
  const service = createEmailService({
    publicOrigin: 'https://app.example.test',
    accessMode: 'hosted',
    transport: {
      async sendMail() {
        throw new Error('provider response contains private details');
      },
    },
  });
  const originalWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk) => { stderr += chunk; return true; };
  try {
    await assert.rejects(
      service.sendVerificationEmail({ to: 'person@example.test', token: 'secret-token' }),
      (error) => error instanceof ApiError
        && error.status === 503
        && error.code === 'EMAIL_SERVICE_UNAVAILABLE'
        && !error.message.includes('private details'),
    );
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(stderr, 'Authentication email delivery failed\n');
  assert.doesNotMatch(stderr, /person@example\.test|secret-token|provider response/);
});
