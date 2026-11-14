export const MODELS = Object.freeze({
  'fixed-window': {
    label: 'Fixed window',
    description: 'Counts requests inside fixed clock-aligned intervals.',
    parameters: [
      { key: 'limit', label: 'Request limit', min: 1, step: 1, integer: true },
      { key: 'windowMs', label: 'Window length (ms)', min: 1, step: 1, integer: true },
    ],
    defaults: { limit: 3, windowMs: 1000 },
    grid: { limit: '2, 3', windowMs: '500, 1000' },
  },
  'sliding-log': {
    label: 'Sliding log',
    description: 'Counts accepted requests inside a rolling time window.',
    parameters: [
      { key: 'limit', label: 'Request limit', min: 1, step: 1, integer: true },
      { key: 'windowMs', label: 'Window length (ms)', min: 1, step: 1, integer: true },
    ],
    defaults: { limit: 3, windowMs: 1000 },
    grid: { limit: '2, 3', windowMs: '500, 1000' },
  },
  'sliding-counter': {
    label: 'Sliding counter',
    description: 'Weights the previous fixed interval against the current one.',
    parameters: [
      { key: 'limit', label: 'Request limit', min: 1, step: 1, integer: true },
      { key: 'windowMs', label: 'Window length (ms)', min: 1, step: 1, integer: true },
    ],
    defaults: { limit: 3, windowMs: 1000 },
    grid: { limit: '2, 3', windowMs: '500, 1000' },
  },
  'token-bucket': {
    label: 'Token bucket',
    description: 'Consumes tokens and refills the bucket at a configured rate.',
    parameters: [
      { key: 'capacity', label: 'Bucket capacity', min: 0.01, step: 'any' },
      { key: 'refillRatePerSecond', label: 'Refill rate (tokens/sec)', min: 0.01, step: 'any' },
    ],
    defaults: { capacity: 5, refillRatePerSecond: 2 },
    grid: { capacity: '2, 4', refillRatePerSecond: '1, 2' },
  },
  'leaky-bucket': {
    label: 'Leaky bucket',
    description: 'Queues accepted requests and drains them at a steady rate.',
    parameters: [
      { key: 'maxQueueSize', label: 'Maximum queue size', min: 1, step: 1, integer: true },
      { key: 'leakRatePerSecond', label: 'Leak rate (requests/sec)', min: 0.01, step: 'any' },
    ],
    defaults: { maxQueueSize: 5, leakRatePerSecond: 2 },
    grid: { maxQueueSize: '2, 4', leakRatePerSecond: '1, 2' },
  },
});

export const MODEL_KEYS = Object.keys(MODELS);

export const DEFAULT_SEARCH_GRID = Object.fromEntries(MODEL_KEYS.map((key) => [
  key,
  Object.fromEntries(Object.entries(MODELS[key].grid).map(([name, values]) => [
    name,
    values.split(',').map((value) => Number(value.trim())),
  ])),
]));

export function buildObservableTrace(trace) {
  if (!trace || typeof trace !== 'object') throw new Error('Choose or paste an observable trace first.');
  const { schemaVersion, metadata, observations } = trace;
  if (schemaVersion !== 1 || !metadata || !Array.isArray(observations)) {
    throw new Error('Trace must include schemaVersion 1, metadata, and observations.');
  }
  const workload = metadata.workload;
  const noise = metadata.noise;
  if (!workload || typeof workload.type !== 'string' || !noise || typeof noise.enabled !== 'boolean') {
    throw new Error('Trace metadata is incomplete. Use a generated trace or paste the full observable schema.');
  }
  const cleanWorkload = workload.type === 'sequential'
    ? { type: workload.type, interArrivalMs: workload.interArrivalMs }
    : workload.type === 'boundary'
      ? { type: workload.type, epsilonMs: workload.epsilonMs }
      : { type: workload.type };
  return {
    schemaVersion,
    metadata: {
      requestCount: metadata.requestCount,
      durationMs: metadata.durationMs,
      workload: cleanWorkload,
      seed: metadata.seed ?? null,
      noise: {
        enabled: noise.enabled,
        rate: noise.rate,
        seed: noise.seed ?? null,
        alteredObservations: noise.alteredObservations,
      },
    },
    observations: observations.map(({ requestId, timestampMs, accepted }) => ({ requestId, timestampMs, accepted })),
  };
}

export function parseGridValues(value, field) {
  const values = value.split(',').map((part) => part.trim()).filter(Boolean).map(Number);
  if (!values.length || values.some((number) => !Number.isFinite(number))) {
    throw new Error(`${field} needs one or more valid numbers, separated by commas.`);
  }
  if (new Set(values).size !== values.length) throw new Error(`${field} cannot contain duplicate values.`);
  return values;
}

export function formatPercent(value, digits = 1) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : 'Not available';
}

export function formatNumber(value, digits = 3) {
  return Number.isFinite(value) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(value) : '—';
}
