import { generateTrace } from '../../../src/simulation/index.js';

export const VALID_USERS = Object.freeze({
  alice: {
    email: 'alice@example.test',
    password: 'Password123!',
  },
  bob: {
    email: 'bob@example.test',
    password: 'BobSecurePassword456!',
  },
  charlie: {
    email: 'charlie@example.test',
    password: 'CharliePassword789!',
  },
});

export const SAMPLE_TRACES = {
  get tokenBucket() {
    return generateTrace({
      model: 'token-bucket',
      parameters: { capacity: 10, refillRatePerSecond: 2 },
      workload: { type: 'burst' },
      requestCount: 15,
      durationMs: 5000,
    });
  },
  get leakyBucket() {
    return generateTrace({
      model: 'leaky-bucket',
      parameters: { maxQueueSize: 5, leakRatePerSecond: 2 },
      workload: { type: 'burst' },
      requestCount: 10,
      durationMs: 5000,
    });
  },
  get fixedWindow() {
    return generateTrace({
      model: 'fixed-window',
      parameters: { limit: 5, windowMs: 1000 },
      workload: { type: 'burst' },
      requestCount: 10,
      durationMs: 2000,
    });
  },
  get empty() {
    return {
      schemaVersion: 1,
      metadata: {
        requestCount: 0,
        durationMs: 0,
        seed: null,
        workload: { type: 'sequential', interArrivalMs: [] },
        noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
      },
      observations: [],
    };
  },
  get ambiguous() {
    // 3 accepted requests well within 1000ms window: fits both fixed-window and sliding-log identically
    return {
      schemaVersion: 1,
      metadata: {
        requestCount: 3,
        durationMs: 200,
        seed: 42,
        workload: { type: 'sequential', interArrivalMs: [100, 100] },
        noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 },
      },
      observations: [
        { requestId: 'request-000001', timestampMs: 0, accepted: true },
        { requestId: 'request-000002', timestampMs: 100, accepted: true },
        { requestId: 'request-000003', timestampMs: 200, accepted: true },
      ],
    };
  },
};

export const SAMPLE_SEARCH_SPACES = Object.freeze({
  minimal: {
    'fixed-window': { limit: [5, 10], windowMs: [1000] },
    'token-bucket': { capacity: [5, 10], refillRatePerSecond: [2, 5] },
    'leaky-bucket': { maxQueueSize: [5, 10], leakRatePerSecond: [2, 5] },
  },
  ambiguous: {
    'fixed-window': { limit: [5], windowMs: [1000] },
    'sliding-log': { limit: [5], windowMs: [1000] },
  },
});

export const CSV_PAYLOADS = Object.freeze({
  utf8Bom: '\uFEFFtimestamp,status,duration_ms\n2026-01-01T00:00:00Z,200,10\n2026-01-01T00:00:01Z,429,12\n',
  numericTimestamps: 'timestamp,status\n1704067200000,200\n1704067201000,200\n1704067202000,429\n',
  isoTimestamps: 'timestamp,status\n2026-01-01T12:00:00.000Z,200\n2026-01-01T12:00:01.000Z,200\n',
  customStatusMapping: 'timestamp,status\n1704067200000,200\n1704067201000,503\n',
  exceeding24h: 'timestamp,status\n1704067200000,200\n1704153600001,200\n',
  credentialInHeaders: 'timestamp,status,authorization,requestId\n1704067200000,200,Bearer super-secret-token,req-001\n',
});

export const SSRF_TARGETS = Object.freeze({
  loopbackIpv4: 'https://127.0.0.1:443',
  loopbackIpv6: 'https://[::1]:443',
  ipv4MappedIpv6: 'https://[::ffff:127.0.0.1]:443',
  cloudMetadata: 'https://169.254.169.254:443',
  privateNetwork: 'https://10.0.0.1:443',
  insecureHttp: 'http://example.com',
  invalidPort: 'https://example.com:8080',
});
