import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { isDisallowedIp, validateTargetUrl, secureFetch } from '../src/server/inspection/network-guard.js';
import { extractRateLimitHeaders, performControlledObservationRun, performOneShotInspection } from '../src/server/inspection/inspector.js';
import { acquireOutboundSlot, getDayWindowStart, getHourWindowStart, reserveOutboundBudget, getOutboundConcurrencyState } from '../src/server/inspection/budget-guard.js';
import { getPrismaClient, disconnectPrisma } from '../src/db/prisma.js';
import { createRepositories } from '../src/db/repositories.js';
import { requireTestDatabase } from './support/test-database.js';
import { ApiError } from '../src/server/errors.js';

test('controlled observations exclude indeterminate HTTP responses and never persist empty traces', async () => {
  const previous = process.env.ENABLE_OUTBOUND_INSPECTION;
  const previousMode = process.env.LIMITSCOPE_ACCESS_MODE;
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  process.env.LIMITSCOPE_ACCESS_MODE = 'local';
  let releases = 0;
  const saved = [];
  const repository = { async createObservationImport(value) { saved.push(value); return { id: value.id, created_at: 'now' }; } };
  const options = { profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.com', authAck: true, requestCount: 2 };
  const dependencies = {
    reserveBudget: async () => {}, acquireSlot: async () => async () => { releases += 1; }, wait: async () => {},
  };
  try {
    for (const status of [302, 401, 403, 500]) {
      const result = await performControlledObservationRun(repository, options, { ...dependencies, fetchTarget: async () => ({ statusCode: status, headers: {} }) });
      assert.equal(result.observationCount, 0);
      assert.equal(result.trace, null);
      assert.match(result.stopReason, new RegExp(`HTTP ${status}`));
    }
    const failure = await performControlledObservationRun(repository, options, { ...dependencies, fetchTarget: async () => { throw new Error('connection failed'); } });
    assert.equal(failure.trace, null);
    assert.equal(failure.stopReason, 'Outbound inspection request failed; observation run stopped');
    await assert.rejects(performControlledObservationRun(repository, options, {
      ...dependencies,
      fetchTarget: async () => { throw new ApiError(403, 'SSRF_BLOCKED_IP', 'Destination blocked'); },
    }), { status: 403, code: 'SSRF_BLOCKED_IP' });
    assert.equal(saved.length, 0);

    let index = 0;
    const mixed = await performControlledObservationRun(repository, options, { ...dependencies, fetchTarget: async () => ({ statusCode: [200, 500][index++], headers: {} }) });
    assert.deepEqual(mixed.trace.observations.map((observation) => observation.accepted), [true]);
    assert.equal(saved.length, 1);

    const limited = await performControlledObservationRun(repository, options, { ...dependencies, fetchTarget: async () => ({ statusCode: 429, headers: {} }) });
    assert.equal(limited.trace.observations[0].accepted, false);
    assert.equal(releases, 8);
  } finally {
    if (previous === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION; else process.env.ENABLE_OUTBOUND_INSPECTION = previous;
    if (previousMode === undefined) delete process.env.LIMITSCOPE_ACCESS_MODE; else process.env.LIMITSCOPE_ACCESS_MODE = previousMode;
  }
});

test('observation run saves partial evidence and sends no further request after lease loss', async () => {
  const previous = process.env.ENABLE_OUTBOUND_INSPECTION;
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  let checks = 0;
  let fetches = 0;
  let releases = 0;
  const saved = [];
  const release = async () => { releases += 1; };
  release.assertValid = async () => {
    checks += 1;
    if (checks === 2) throw new Error('lease renewal failed');
  };
  const repository = { async createObservationImport(value) { saved.push(value); return { id: value.id, created_at: 'now' }; } };
  try {
    const result = await performControlledObservationRun(repository, {
      profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.test/', authAck: true, requestCount: 2,
    }, {
      reserveBudget: async () => {}, acquireSlot: async () => release, wait: async () => {},
      fetchTarget: async () => { fetches += 1; return { statusCode: 200, headers: {} }; },
    });
    assert.equal(result.observationCount, 1);
    assert.match(result.stopReason, /lease/i);
    assert.equal(saved.length, 1);
    assert.equal(fetches, 1);
    assert.equal(releases, 1);
  } finally {
    if (previous === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
    else process.env.ENABLE_OUTBOUND_INSPECTION = previous;
  }
});

test('lease loss before the first observation returns an error without saving an empty trace', async () => {
  const previous = process.env.ENABLE_OUTBOUND_INSPECTION;
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  let fetches = 0;
  let saves = 0;
  let releases = 0;
  const release = async () => { releases += 1; };
  release.assertValid = async () => { throw new Error('lease renewal failed'); };
  try {
    await assert.rejects(performControlledObservationRun({
      async createObservationImport() { saves += 1; },
    }, {
      profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.test/', authAck: true, requestCount: 2,
    }, {
      reserveBudget: async () => {}, acquireSlot: async () => release, wait: async () => {},
      fetchTarget: async () => { fetches += 1; return { statusCode: 200, headers: {} }; },
    }), /lease renewal failed/);
    assert.equal(fetches, 0);
    assert.equal(saves, 0);
    assert.equal(releases, 1);
  } finally {
    if (previous === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
    else process.env.ENABLE_OUTBOUND_INSPECTION = previous;
  }
});

test('observation timestamps measure actual request starts after lease checks', async () => {
  const previous = process.env.ENABLE_OUTBOUND_INSPECTION;
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  let clock = 1000;
  let checks = 0;
  const release = async () => {};
  release.assertValid = async () => { clock += checks++ === 0 ? 500 : 700; };
  const repository = { async createObservationImport(value) { return { id: value.id, created_at: 'now' }; } };
  try {
    const result = await performControlledObservationRun(repository, {
      profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.test/', authAck: true, requestCount: 2,
    }, {
      reserveBudget: async () => {}, acquireSlot: async () => release,
      wait: async (ms) => { clock += ms; }, now: () => clock,
      fetchTarget: async () => ({ statusCode: 200, headers: {} }),
    });
    assert.deepEqual(result.trace.observations.map(({ timestampMs }) => timestampMs), [0, 2700]);
  } finally {
    if (previous === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
    else process.env.ENABLE_OUTBOUND_INSPECTION = previous;
  }
});

test('observation run rejects unsafe scheduling before reserving or fetching', async () => {
  const previous = process.env.ENABLE_OUTBOUND_INSPECTION;
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  let called = 0;
  const dependencies = { reserveBudget: async () => { called++; }, acquireSlot: async () => { called++; return async () => {}; }, fetchTarget: async () => { called++; } };
  const base = { profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.com', authAck: true };
  try {
    for (const requestCount of [NaN, Infinity, 1, 26, 2.5, '5']) {
      await assert.rejects(performControlledObservationRun({}, { ...base, requestCount }, dependencies), { code: 'INVALID_OBSERVATION_COUNT' });
    }
    for (const interArrivalMs of [NaN, Infinity, 0, 1999, 2_147_483_648, 60001, 2000.5, '2000']) {
      await assert.rejects(performControlledObservationRun({}, { ...base, interArrivalMs }, dependencies), { code: 'INVALID_OBSERVATION_INTERVAL' });
    }
    await assert.rejects(performControlledObservationRun({}, { ...base, authAck: 1 }, dependencies), { code: 'AUTHORIZATION_ACK_REQUIRED' });
    assert.equal(called, 0);
  } finally {
    if (previous === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION;
    else process.env.ENABLE_OUTBOUND_INSPECTION = previous;
  }
});

test('denied outbound slots do not consume inspection quota', async () => {
  const previous = { enabled: process.env.ENABLE_OUTBOUND_INSPECTION, mode: process.env.LIMITSCOPE_ACCESS_MODE };
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  process.env.LIMITSCOPE_ACCESS_MODE = 'local-only';
  let reservations = 0;
  let requests = 0;
  const repository = {
    async checkAndReserveBudgetBatch() { reservations += 1; return { allowed: true }; },
    async acquireConcurrencyLease() { return { allowed: false }; },
  };
  const options = { profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.test/', authAck: true };
  try {
    await assert.rejects(performOneShotInspection(repository, options), { code: 'CONCURRENCY_LIMIT_EXCEEDED' });
    await assert.rejects(performControlledObservationRun(repository, { ...options, requestCount: 2 }, {
      reserveBudget: async () => { reservations += 1; },
      acquireSlot: async () => { throw new Error('slot denied'); },
      fetchTarget: async () => { requests += 1; },
    }), /slot denied/);
    assert.equal(reservations, 0);
    assert.equal(requests, 0);
    assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 0);
  } finally {
    if (previous.enabled === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION; else process.env.ENABLE_OUTBOUND_INSPECTION = previous.enabled;
    if (previous.mode === undefined) delete process.env.LIMITSCOPE_ACCESS_MODE; else process.env.LIMITSCOPE_ACCESS_MODE = previous.mode;
  }
});

test('quota rejection releases acquired outbound slots', async () => {
  const previous = { enabled: process.env.ENABLE_OUTBOUND_INSPECTION, mode: process.env.LIMITSCOPE_ACCESS_MODE };
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  process.env.LIMITSCOPE_ACCESS_MODE = 'local-only';
  let released = 0;
  const repository = {
    async acquireConcurrencyLease() { return { allowed: true, ownerToken: 'test-owner' }; },
    async releaseConcurrencyLease() { released += 1; },
    async checkAndReserveBudgetBatch() {
      return { allowed: false, failedCheck: { scopeType: 'global', scopeKey: 'global', windowType: 'hour', limit: 60 }, current: 60 };
    },
  };
  const options = { profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.test/', authAck: true };
  try {
    await assert.rejects(performOneShotInspection(repository, options), { code: 'OUTBOUND_BUDGET_EXHAUSTED' });
    assert.equal(released, 1);
    assert.equal(getOutboundConcurrencyState().activeOutboundJobs, 0);
    let localReleased = 0;
    await assert.rejects(performControlledObservationRun(repository, { ...options, requestCount: 2 }, {
      acquireSlot: async () => async () => { localReleased += 1; },
      reserveBudget: async () => { throw new Error('quota unavailable'); },
    }), /quota unavailable/);
    assert.equal(localReleased, 1);
  } finally {
    if (previous.enabled === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION; else process.env.ENABLE_OUTBOUND_INSPECTION = previous.enabled;
    if (previous.mode === undefined) delete process.env.LIMITSCOPE_ACCESS_MODE; else process.env.LIMITSCOPE_ACCESS_MODE = previous.mode;
  }
});

test('budget reservation delay is excluded from observation timestamps', async () => {
  const previous = process.env.ENABLE_OUTBOUND_INSPECTION;
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  let time = 0;
  const repository = { async createObservationImport(value) { return { id: value.id, created_at: 'now' }; } };
  try {
    const result = await performControlledObservationRun(repository, {
      profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.test/', authAck: true,
      requestCount: 2, interArrivalMs: 2000,
    }, {
      now: () => time,
      acquireSlot: async () => async () => {},
      reserveBudget: async () => { time += 1500; },
      wait: async (ms) => { time += ms; },
      fetchTarget: async () => ({ statusCode: 200, headers: {} }),
    });
    assert.deepEqual(result.trace.observations.map((item) => item.timestampMs), [0, 2000]);
  } finally {
    if (previous === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION; else process.env.ENABLE_OUTBOUND_INSPECTION = previous;
  }
});

test('Vercel observation schedules fit the configured execution budget and stop before its deadline', async () => {
  const previous = {
    enabled: process.env.ENABLE_OUTBOUND_INSPECTION,
    hosted: process.env.ENABLE_HOSTED_ACTIVE_INSPECTION,
    mode: process.env.LIMITSCOPE_ACCESS_MODE,
    vercel: process.env.VERCEL,
  };
  Object.assign(process.env, {
    ENABLE_OUTBOUND_INSPECTION: 'true', ENABLE_HOSTED_ACTIVE_INSPECTION: 'true',
    LIMITSCOPE_ACCESS_MODE: 'hosted', VERCEL: '1',
  });
  let calls = 0;
  let time = 0;
  const repository = { async createObservationImport(value) { return { id: value.id, created_at: 'now' }; } };
  const options = { profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.com', authAck: true };
  const dependencies = {
    now: () => time,
    reserveBudget: async () => {},
    acquireSlot: async () => async () => {},
    wait: async (ms) => { time += ms; },
    fetchTarget: async () => { calls += 1; return { statusCode: 200, headers: {} }; },
  };
  try {
    const vercelConfig = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
    assert.equal(vercelConfig.functions['api/index.js'].maxDuration, 300);
    delete process.env.VERCEL;
    await assert.rejects(performControlledObservationRun(repository, { ...options, requestCount: 25, interArrivalMs: 10_000 }, dependencies), { code: 'OBSERVATION_SCHEDULE_TOO_LONG' });
    process.env.VERCEL = '1';
    await assert.rejects(performControlledObservationRun(repository, { ...options, requestCount: 25, interArrivalMs: 10_000 }, dependencies), { code: 'OBSERVATION_SCHEDULE_TOO_LONG' });
    assert.equal(calls, 0);
    const result = await performControlledObservationRun(repository, { ...options, requestCount: 25, interArrivalMs: 2_000 }, dependencies);
    assert.equal(result.observationCount, 25);

    calls = 0;
    time = 0;
    const late = await performControlledObservationRun(repository, { ...options, requestCount: 2 }, {
      ...dependencies,
      fetchTarget: async () => { calls += 1; time += 236_000; return { statusCode: 200, headers: {} }; },
    });
    assert.equal(calls, 1);
    assert.equal(late.observationCount, 1);
    assert.match(late.stopReason, /deadline approaching/);
  } finally {
    for (const [key, value] of Object.entries({
      ENABLE_OUTBOUND_INSPECTION: previous.enabled,
      ENABLE_HOSTED_ACTIVE_INSPECTION: previous.hosted,
      LIMITSCOPE_ACCESS_MODE: previous.mode,
      VERCEL: previous.vercel,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('cancelled observation releases its slot without another request or a saved import', async () => {
  const previous = process.env.ENABLE_OUTBOUND_INSPECTION;
  process.env.ENABLE_OUTBOUND_INSPECTION = 'true';
  const controller = new AbortController();
  let calls = 0;
  let releases = 0;
  try {
    await assert.rejects(performControlledObservationRun({
      async createObservationImport() { assert.fail('cancelled run should not save'); },
    }, { profileId: 'profile', userId: 'test-user', targetUrl: 'https://api.example.test/', authAck: true, requestCount: 2, signal: controller.signal }, {
      reserveBudget: async () => {},
      acquireSlot: async () => async () => { releases += 1; },
      fetchTarget: async () => { calls += 1; return { statusCode: 200, headers: {} }; },
      wait: async () => controller.abort(),
    }), { name: 'AbortError' });
    assert.equal(calls, 1);
    assert.equal(releases, 1);
  } finally {
    if (previous === undefined) delete process.env.ENABLE_OUTBOUND_INSPECTION; else process.env.ENABLE_OUTBOUND_INSPECTION = previous;
  }
});

test('cancellation destroys an in-flight inspection request', async () => {
  const controller = new AbortController();
  let destroyed = false;
  await assert.rejects(secureFetch('https://api.example.test/', { signal: controller.signal, timeoutMs: 30 }, {
    resolveHost: async () => ['1.1.1.1'],
    requestImpl() {
      const request = new EventEmitter();
      request.end = () => controller.abort();
      request.destroy = () => { destroyed = true; };
      return request;
    },
  }), { name: 'AbortError' });
  assert.equal(destroyed, true);
});

test('cancellation clears a queued inspection before it can take a slot', async () => {
  const release = await acquireOutboundSlot();
  const controller = new AbortController();
  try {
    const queued = acquireOutboundSlot({ signal: controller.signal, timeoutMs: 100 });
    const cancelled = assert.rejects(queued, { name: 'AbortError' });
    controller.abort();
    await cancelled;
    const next = acquireOutboundSlot();
    await release();
    await (await next)();
  } finally {
    await release();
  }
});

test('cancelled DNS lookup cannot start inspection transport after resolving', async () => {
  const controller = new AbortController();
  let finishDns;
  const dnsResult = new Promise((resolve) => { finishDns = resolve; });
  let requests = 0;
  const pending = secureFetch('https://api.example.test/', { signal: controller.signal }, {
    resolveHost: () => dnsResult,
    requestImpl: () => { requests += 1; throw new Error('request must not start'); },
  });
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  finishDns(['1.1.1.1']);
  await Promise.resolve();
  assert.equal(requests, 0);
});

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
  assert.equal(isDisallowedIp('192.0.0.1'), true);
  assert.equal(isDisallowedIp('192.0.2.1'), true);
  assert.equal(isDisallowedIp('192.88.99.1'), true);
  assert.equal(isDisallowedIp('198.18.0.1'), true);
  assert.equal(isDisallowedIp('198.19.255.254'), true);
  assert.equal(isDisallowedIp('198.51.100.1'), true);
  assert.equal(isDisallowedIp('203.0.113.1'), true);

  // IPv6 Loopback, Link-Local, and Unique Local
  assert.equal(isDisallowedIp('::1'), true);
  assert.equal(isDisallowedIp('::'), true);
  assert.equal(isDisallowedIp('fe80::1'), true);
  assert.equal(isDisallowedIp('fe80::1%eth0'), true);
  assert.equal(isDisallowedIp('2001:20::1'), true);
  assert.equal(isDisallowedIp('fc00::1'), true);
  assert.equal(isDisallowedIp('fd12:3456:789a:1::1'), true);
  assert.equal(isDisallowedIp('::ffff:127.0.0.1'), true);
  assert.equal(isDisallowedIp('::ffff:169.254.169.254'), true);
  assert.equal(isDisallowedIp('::ffff:10.0.0.1'), true);
  assert.equal(isDisallowedIp('::ffff:172.16.0.1'), true);
  assert.equal(isDisallowedIp('::ffff:192.168.1.1'), true);
  assert.equal(isDisallowedIp('::ffff:7f00:1'), true);
  assert.equal(isDisallowedIp('0:0:0:0:0:ffff:7f00:1'), true);
  assert.equal(isDisallowedIp('::ffff:a9fe:a9fe'), true);
  assert.equal(isDisallowedIp('::ffff:0a00:0001'), true);
  assert.equal(isDisallowedIp('::ffff:c0a8:0101'), true);
  assert.equal(isDisallowedIp('::ffff:ac10:0001'), true);
  assert.equal(isDisallowedIp('::ffff:6440:0001'), true);
  assert.equal(isDisallowedIp('::ffff:808:808'), false);
  assert.equal(isDisallowedIp('::ffff:c612:1'), true);
  assert.equal(isDisallowedIp('2001:db8::1'), true);
  assert.equal(isDisallowedIp('2002:c000:201::1'), true);
  assert.equal(isDisallowedIp('3fff::1'), true);
  assert.equal(isDisallowedIp('4000::1'), true);

  // Public valid IPs must NOT be disallowed
  assert.equal(isDisallowedIp('8.8.8.8'), false);
  assert.equal(isDisallowedIp('1.1.1.1'), false);
  assert.equal(isDisallowedIp('93.184.216.34'), false);
  assert.equal(isDisallowedIp('2606:4700:4700::1111'), false);
});

test('outbound request timeout settles even when transport emits no error', async (t) => {
  // Keep the full timeout for the transport even if CI pauses during mock DNS.
  // The real setTimeout still fires. DNS expiry is tested separately below.
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  let request;
  const requestImpl = () => {
    request = new EventEmitter();
    request.end = () => {};
    request.destroy = () => {};
    return request;
  };
  const result = secureFetch('https://api.example.test/', { timeoutMs: 5 }, {
    resolveHost: async () => ['8.8.8.8'], requestImpl,
  });
  await assert.rejects(result, { code: 'GATEWAY_TIMEOUT', status: 504 });
  request.emit('error', new Error('late transport error'));
});

test('outbound timeout also bounds DNS resolution and prevents a late connection', async () => {
  let finishDns;
  let requests = 0;
  const dnsResult = new Promise((resolve) => { finishDns = resolve; });
  const result = secureFetch('https://api.example.test/', { timeoutMs: 5 }, {
    resolveHost: () => dnsResult,
    requestImpl: () => { requests += 1; throw new Error('request must not start'); },
  });
  const outcome = await Promise.race([
    result.then(() => 'resolved', (error) => error.code),
    new Promise((resolve) => setTimeout(() => resolve('stalled'), 40)),
  ]);
  assert.equal(outcome, 'GATEWAY_TIMEOUT');
  finishDns(['8.8.8.8']);
  await Promise.resolve();
  assert.equal(requests, 0);
});

test('outbound request includes an allowed non-default port in the Host header', async () => {
  let options;
  const requestImpl = (requestOptions, onResponse) => {
    options = requestOptions;
    const request = new EventEmitter();
    request.end = () => {
      const response = new EventEmitter();
      response.headers = {};
      response.statusCode = 200;
      onResponse(response);
      response.emit('end');
    };
    return request;
  };
  await secureFetch('https://api.example.test:8443/v1/limits?scope=read&limit=2#section', {}, {
    resolveHost: async () => ['8.8.8.8'], requestImpl,
  });
  assert.equal(options.host, '8.8.8.8');
  assert.equal(options.servername, 'api.example.test');
  assert.equal(options.agent.options.keepAlive, false);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.headers.Host, 'api.example.test:8443');
  assert.equal(options.path, '/v1/limits?scope=read&limit=2');
  await secureFetch('https://[2606:4700:4700::1111]/v1', {}, {
    resolveHost: async () => ['2606:4700:4700::1111'], requestImpl,
  });
  assert.equal(options.headers.Host, '[2606:4700:4700::1111]');
  assert.equal(Object.hasOwn(options, 'servername'), false);
  await secureFetch('https://[2606:4700:4700::1111]:8443/v1', {}, {
    resolveHost: async () => ['2606:4700:4700::1111'], requestImpl,
  });
  assert.equal(options.headers.Host, '[2606:4700:4700::1111]:8443');
});

test('inspection tries the next validated address after a connection could not be opened', async () => {
  const addresses = ['2606:4700:4700::1111', '1.1.1.1'];
  const attempted = [];
  const result = await secureFetch('https://api.example.test/', {}, {
    resolveHost: async () => addresses,
    requestImpl(options, respond) {
      attempted.push(options.host);
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        if (options.host === addresses[0]) {
          req.emit('error', Object.assign(new Error('transport detail'), { code: 'ENETUNREACH' }));
          return;
        }
        const res = Object.assign(new EventEmitter(), { headers: {}, statusCode: 200 });
        respond(res);
        res.emit('end');
      };
      return req;
    },
  });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(attempted, addresses);
});

test('inspection transport does not expose low-level resolver errors', async () => {
  await assert.rejects(secureFetch('https://api.example.test/', {}, {
    async resolveHost() { throw new Error('internal resolver detail'); },
    requestImpl() { assert.fail('transport should not run'); },
  }), { code: 'DNS_RESOLUTION_FAILED', message: 'Target hostname could not be resolved' });
});

test('inspection never retries or reveals certificate errors', async () => {
  let attempts = 0;
  await assert.rejects(secureFetch('https://api.example.test/', {}, {
    resolveHost: async () => ['1.1.1.1', '8.8.8.8'],
    requestImpl() {
      attempts += 1;
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => req.emit('error', Object.assign(new Error('internal certificate detail'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }));
      return req;
    },
  }), { code: 'REQUEST_FAILED', message: 'Outbound inspection request failed' });
  assert.equal(attempts, 1);
});

test('outbound response abort settles and preserves the response size error', async () => {
  for (const event of ['aborted', 'close', 'oversized']) {
    let response;
    let destroyed = false;
    const requestImpl = (_options, onResponse) => {
      const request = new EventEmitter();
      request.end = () => {
        response = new EventEmitter();
        response.headers = {};
        response.statusCode = 200;
        onResponse(response);
        if (event !== 'oversized') response.emit(event);
        else response.emit('data', Buffer.alloc(8));
      };
      request.destroy = () => { destroyed = true; };
      return request;
    };
    const result = secureFetch('https://api.example.test/', { maxBytes: 4 }, {
      resolveHost: async () => ['8.8.8.8'], requestImpl,
    });
    const codes = { aborted: 'RESPONSE_ABORTED', close: 'RESPONSE_CLOSED', oversized: 'RESPONSE_TOO_LARGE' };
    await assert.rejects(result, { code: codes[event] });
    assert.equal(destroyed, true);
    response.emit('close');
  }
});

test('oversized response settles even when destroy emits no transport error', async () => {
  const requestImpl = (_options, onResponse) => {
    const request = new EventEmitter();
    request.end = () => {
      const response = new EventEmitter();
      response.headers = {};
      response.statusCode = 200;
      onResponse(response);
      response.emit('data', Buffer.alloc(8));
    };
    request.destroy = () => {};
    return request;
  };
  await assert.rejects(secureFetch('https://api.example.test/', { maxBytes: 4, timeoutMs: 25 }, {
    resolveHost: async () => ['8.8.8.8'], requestImpl,
  }), { code: 'RESPONSE_TOO_LARGE', status: 413 });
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
  assert.equal(validateTargetUrl('https://api.example.test./').hostname, 'api.example.test');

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

test('inspection ignores invalid rate-limit hints and reads valid reset delays', () => {
  for (const value of ['', '-5', '1e307']) {
    const { extractedLimits } = extractRateLimitHeaders({ 'retry-after': value, 'ratelimit-limit': value, 'ratelimit-remaining': value });
    assert.equal(extractedLimits.retryAfterSeconds, null, value);
    assert.equal(extractedLimits.limit, null, value);
    assert.equal(extractedLimits.remaining, null, value);
  }
  assert.equal(extractRateLimitHeaders({ 'ratelimit-reset': '1200000' }).extractedLimits.resetSeconds, 1_200_000);
  assert.equal(extractRateLimitHeaders({ 'ratelimit-reset': '-5' }).extractedLimits.resetSeconds, null);
  const future = new Date(Date.now() + 10_000).toUTCString();
  const parsed = extractRateLimitHeaders({ 'retry-after': future }).extractedLimits.retryAfterSeconds;
  assert.ok(parsed >= 8 && parsed <= 10, `HTTP-date Retry-After should be approximately 10 seconds, got ${parsed}`);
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
    const res1 = await reserveOutboundBudget(repository, { profileId, userId: profileId, host, count: 5, now: testNow });
    assert.equal(res1.success, true);

    // 2. Further reservations succeed up to limit
    const res2 = await reserveOutboundBudget(repository, { profileId, userId: profileId, host, count: 20, now: testNow });
    assert.equal(res2.success, true);

    // 3. Exceeding 30 per profile / host per hour fails closed
    await assert.rejects(
      reserveOutboundBudget(repository, { profileId, userId: profileId, host, count: 10, now: testNow }),
      /Outbound request quota exhausted/,
    );
  } finally {
    const hourStart = getHourWindowStart(testNow);
    const dayStart = getDayWindowStart(testNow);
    await prisma.requestBudget.deleteMany({
      where: {
        OR: [
          { scopeType: 'profile', scopeKey: profileId },
          { scopeType: 'user', scopeKey: profileId },
          { scopeType: 'host', scopeKey: host },
          { scopeType: 'global', scopeKey: 'global', windowStart: { in: [hourStart, dayStart] } },
        ],
      },
    }).catch(() => {});
    await disconnectPrisma();
  }
});

test('inspection evidence omits unsafe or long values and keeps safe invalid hints', () => {
  const { rateLimitHeaders, extractedLimits } = extractRateLimitHeaders({
    'retry-after': 'Bearer synthetic',
    'ratelimit-limit': 'password=synthetic',
    'ratelimit-policy': ['60', 'secret: marker'],
    'x-ratelimit-reset': 'x'.repeat(129),
    'ratelimit-remaining': '1\r\n',
    'ratelimit-reset': 'unknown',
  });
  assert.deepEqual(rateLimitHeaders, { 'ratelimit-reset': 'unknown' });
  assert.ok(Object.values(extractedLimits).every(value => value === null));
});
