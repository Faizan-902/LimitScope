import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { isDisallowedIp, validateTargetUrl } from '../src/server/inspection/network-guard.js';
import { extractRateLimitHeaders } from '../src/server/inspection/inspector.js';
import { getDayWindowStart, getHourWindowStart, reserveOutboundBudget } from '../src/server/inspection/budget-guard.js';
import { getPrismaClient, disconnectPrisma } from '../src/db/prisma.js';
import { createRepositories } from '../src/db/repositories.js';
import { requireTestDatabase } from './support/test-database.js';

test('SSRF Protection: Rejects private, loopback, link-local, and cloud metadata IPs', () => {
  // IPv4 Loopback & Local
  assert.equal(isDisallowedIp('127.0.0.1'), true);
  assert.equal(isDisallowedIp('127.0.1.10'), true);
  assert.equal(isDisallowedIp('0.0.0.0'), true);

  // Cloud Metadata (AWS, GCP, Azure, DigitalOcean)
  assert.equal(isDisallowedIp('169.254.169.254'), true);
  assert.equal(isDisallowedIp('169.254.1.1'), true);

  // Private RFC 1918
  assert.equal(isDisallowedIp('10.0.0.1'), true);
  assert.equal(isDisallowedIp('10.254.0.1'), true);
  assert.equal(isDisallowedIp('172.16.0.1'), true);
  assert.equal(isDisallowedIp('172.31.255.255'), true);
  assert.equal(isDisallowedIp('192.168.1.1'), true);

  // Carrier-grade NAT
  assert.equal(isDisallowedIp('100.64.0.1'), true);

  // Multicast & Reserved
  assert.equal(isDisallowedIp('224.0.0.1'), true);
  assert.equal(isDisallowedIp('240.0.0.1'), true);

  // IPv6 Loopback, Link-Local, and Unique Local
  assert.equal(isDisallowedIp('::1'), true);
  assert.equal(isDisallowedIp('::'), true);
  assert.equal(isDisallowedIp('fe80::1'), true);
  assert.equal(isDisallowedIp('fc00::1'), true);
  assert.equal(isDisallowedIp('fd12:3456:789a:1::1'), true);
  assert.equal(isDisallowedIp('::ffff:127.0.0.1'), true);
  assert.equal(isDisallowedIp('::ffff:169.254.169.254'), true);

  // Public valid IPs must NOT be disallowed
  assert.equal(isDisallowedIp('8.8.8.8'), false);
  assert.equal(isDisallowedIp('1.1.1.1'), false);
  assert.equal(isDisallowedIp('93.184.216.34'), false);
});

test('SSRF Protection: Target URL syntax, protocol and port validation', () => {
  // HTTPS required
  assert.throws(() => validateTargetUrl('http://api.example.com/v1'), /must use https/);
  assert.throws(() => validateTargetUrl('ftp://api.example.com/v1'), /must use https/);

  // Disallowed ports
  assert.throws(() => validateTargetUrl('https://api.example.com:80/v1'), /port must be 443 or 8443/);
  assert.throws(() => validateTargetUrl('https://api.example.com:3000/v1'), /port must be 443 or 8443/);
  assert.throws(() => validateTargetUrl('https://api.example.com:22/v1'), /port must be 443 or 8443/);

  // Userinfo forbidden
  assert.throws(() => validateTargetUrl('https://admin:password@api.example.com/v1'), /embedded username or password/);

  // Localhost names blocked
  assert.throws(() => validateTargetUrl('https://localhost:443/v1'), (err) => err.code === 'SSRF_BLOCKED_HOST');
  assert.throws(() => validateTargetUrl('https://internal.local:443/v1'), (err) => err.code === 'SSRF_BLOCKED_HOST');

  // Valid HTTPS URL on port 443 and 8443 allowed
  const valid443 = validateTargetUrl('https://api.example.com/v1/users');
  assert.equal(valid443.hostname, 'api.example.com');
  assert.equal(valid443.port, 443);

  const valid8443 = validateTargetUrl('https://api.example.com:8443/v1/users');
  assert.equal(valid8443.hostname, 'api.example.com');
  assert.equal(valid8443.port, 8443);
});

test('Inspector: Rate-limit header extraction and normalization', () => {
  const rawHeaders = {
    'content-type': 'application/json',
    'x-powered-by': 'Express',
    'ratelimit-limit': '100',
    'ratelimit-remaining': '42',
    'ratelimit-reset': '15',
    'retry-after': '60',
    'ratelimit-policy': '100;w=60',
  };

  const { rateLimitHeaders, extractedLimits } = extractRateLimitHeaders(rawHeaders);
  assert.equal(rateLimitHeaders['ratelimit-limit'], '100');
  assert.equal(rateLimitHeaders['ratelimit-remaining'], '42');
  assert.equal(rateLimitHeaders['retry-after'], '60');
  // Non-allowlisted headers stripped
  assert.equal(rateLimitHeaders['x-powered-by'], undefined);

  assert.equal(extractedLimits.limit, 100);
  assert.equal(extractedLimits.remaining, 42);
  assert.equal(extractedLimits.resetSeconds, 15);
  assert.equal(extractedLimits.retryAfterSeconds, 60);
  assert.equal(extractedLimits.policy, '100;w=60');
});

test('Anti-DDoS: Persistent budget enforcement and quota exhaustion', async (t) => {
  if (!requireTestDatabase(t)) return;

  const prisma = getPrismaClient();
  const repository = createRepositories(prisma);
  const profileId = randomUUID();
  const host = `test-host-${randomUUID()}.example`;
  const testNow = new Date(1800000000000 + Math.floor(Math.random() * 1000000000));

  try {
    // 1. Reserve within limit succeeds
    const res1 = await reserveOutboundBudget(repository, { profileId, host, count: 5, now: testNow });
    assert.equal(res1.success, true);

    // 2. Further reservations succeed up to limit
    const res2 = await reserveOutboundBudget(repository, { profileId, host, count: 20, now: testNow });
    assert.equal(res2.success, true);

    // 3. Exceeding 30 per profile / host per hour fails closed
    await assert.rejects(
      reserveOutboundBudget(repository, { profileId, host, count: 10, now: testNow }),
      /Outbound request quota exhausted/,
    );
  } finally {
    const hourStart = getHourWindowStart(testNow);
    const dayStart = getDayWindowStart(testNow);
    await prisma.requestBudget.deleteMany({
      where: {
        OR: [
          { scopeType: 'profile', scopeKey: profileId },
          { scopeType: 'host', scopeKey: host },
          { scopeType: 'global', scopeKey: 'global', windowStart: { in: [hourStart, dayStart] } },
        ],
      },
    }).catch(() => {});
    await disconnectPrisma();
  }
});
