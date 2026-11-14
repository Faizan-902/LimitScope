import { VirtualClock } from './clock.js';
import { createLimiter } from './limiters/index.js';

export const TRACE_LIMITS = Object.freeze({
  maxRequestCount: 10_000,
  maxDurationMs: 86_400_000,
  maxNoiseRate: 0.25,
});

const workloadTypes = new Set(['sequential', 'burst', 'steady', 'boundary', 'random']);

function requireObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

function requireOnlyKeys(value, allowed, name) {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new TypeError(`${name} contains unsupported field(s): ${extra.join(', ')}`);
}

function requireSeed(value, name = 'seed') {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(`${name} must be an integer from 0 through 4294967295`);
  }
}

function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function prepareNoise(noiseOption, workloadSeed) {
  const noise = noiseOption === undefined ? { enabled: false, rate: 0 } : noiseOption;
  requireObject(noise, 'noise');
  requireOnlyKeys(noise, ['enabled', 'rate', 'seed'], 'noise');
  if (typeof noise.enabled !== 'boolean') {
    throw new TypeError('noise.enabled must be a boolean');
  }
  if (!Number.isFinite(noise.rate) || noise.rate < 0 || noise.rate > TRACE_LIMITS.maxNoiseRate) {
    throw new RangeError(`noise.rate must be between 0 and ${TRACE_LIMITS.maxNoiseRate}`);
  }
  if (!noise.enabled && noise.rate !== 0) {
    throw new RangeError('noise.rate must be 0 when noise is disabled');
  }

  const effectiveSeed = noise.seed ?? (noise.enabled ? workloadSeed : undefined);
  if (noise.enabled) {
    if (effectiveSeed === undefined) {
      throw new TypeError('A seed is required when noise is enabled');
    }
    requireSeed(effectiveSeed, 'noise.seed');
  } else if (noise.seed !== undefined) {
    throw new RangeError('noise.seed must be omitted when noise is disabled');
  }

  return {
    enabled: noise.enabled,
    rate: noise.rate,
    seed: noise.enabled ? effectiveSeed : null,
    random: noise.enabled ? createRandom(effectiveSeed) : null,
  };
}

function validateTopLevel(options) {
  requireObject(options, 'options');
  requireOnlyKeys(options, ['model', 'parameters', 'requestCount', 'durationMs', 'seed', 'workload', 'noise'], 'options');
  const { model, parameters, requestCount, durationMs, seed } = options;
  if (!Number.isSafeInteger(requestCount) || requestCount < 0 || requestCount > TRACE_LIMITS.maxRequestCount) {
    throw new RangeError(`requestCount must be an integer from 0 through ${TRACE_LIMITS.maxRequestCount}`);
  }
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > TRACE_LIMITS.maxDurationMs) {
    throw new RangeError(`durationMs must be between 0 and ${TRACE_LIMITS.maxDurationMs} milliseconds`);
  }
  if (seed !== undefined) requireSeed(seed);

  createLimiter(model, parameters);
  return { model, parameters, requestCount, durationMs, seed };
}

function normalizeWorkload(workloadOption, requestCount, durationMs, seed, model, parameters) {
  requireObject(workloadOption, 'workload');
  const { type } = workloadOption;
  if (!workloadTypes.has(type)) {
    throw new RangeError(`Unknown workload type "${type}". Expected one of: ${[...workloadTypes].join(', ')}`);
  }
  const allowedWorkloadKeys = type === 'sequential'
    ? ['type', 'interArrivalMs']
    : type === 'boundary'
      ? ['type', 'epsilonMs']
      : ['type'];
  requireOnlyKeys(workloadOption, allowedWorkloadKeys, 'workload');

  let normalized = { type };
  let boundaryPeriodMs;
  let boundaryEpsilonMs;
  if (type === 'sequential') {
    const intervals = workloadOption.interArrivalMs ?? 1;
    if (Array.isArray(intervals)) {
      if (intervals.length !== Math.max(0, requestCount - 1)) {
        throw new RangeError('interArrivalMs array must contain one interval for each request after the first');
      }
      for (const interval of intervals) {
        if (!Number.isFinite(interval) || interval < 0) {
          throw new RangeError('Each inter-arrival time must be a finite, non-negative number');
        }
      }
      normalized = { type, interArrivalMs: [...intervals] };
    } else {
      if (!Number.isFinite(intervals) || intervals < 0) {
        throw new RangeError('interArrivalMs must be a finite, non-negative number or an exact-length array');
      }
      normalized = { type, interArrivalMs: intervals };
    }
  }

  if (type === 'boundary' && workloadOption.epsilonMs !== undefined) {
    if (!Number.isFinite(workloadOption.epsilonMs) || workloadOption.epsilonMs <= 0) {
      throw new RangeError('boundary epsilonMs must be a positive finite number');
    }
    normalized = { type, epsilonMs: workloadOption.epsilonMs };
  }

  if (type === 'boundary') {
    boundaryPeriodMs = boundaryPeriod(model, parameters);
    boundaryEpsilonMs = normalized.epsilonMs ?? Math.min(1, boundaryPeriodMs / 4);
    if (
      !Number.isFinite(boundaryEpsilonMs)
      || boundaryEpsilonMs <= 0
      || boundaryEpsilonMs > boundaryPeriodMs / 4
    ) {
      throw new RangeError('boundary epsilonMs must be positive and no greater than one quarter of the boundary interval');
    }
    normalized = { type, epsilonMs: boundaryEpsilonMs };
  }

  if (type === 'random' && seed === undefined && requestCount > 0) {
    throw new TypeError('A seed is required for random workloads');
  }

  const schedule = [];
  if (requestCount === 0) return { normalized, schedule };

  if (type === 'burst') {
    schedule.push(...Array(requestCount).fill(0));
  } else if (type === 'steady') {
    for (let index = 0; index < requestCount; index += 1) {
      schedule.push((index * durationMs) / requestCount);
    }
  } else if (type === 'random') {
    const random = createRandom(seed);
    for (let index = 0; index < requestCount; index += 1) {
      schedule.push(random() * durationMs);
    }
    schedule.sort((left, right) => left - right);
  } else if (type === 'boundary') {
    const offsets = [-boundaryEpsilonMs, 0, boundaryEpsilonMs];
    for (let index = 0; index < requestCount; index += 1) {
      const boundaryNumber = Math.floor(index / offsets.length) + 1;
      const timestampMs = (boundaryNumber * boundaryPeriodMs) + offsets[index % offsets.length];
      if (!Number.isFinite(timestampMs) || timestampMs > durationMs) {
        throw new RangeError('durationMs is too short to contain all requested boundary-near requests');
      }
      schedule.push(timestampMs);
    }
  } else {
    let timestampMs = 0;
    schedule.push(timestampMs);
    for (let index = 1; index < requestCount; index += 1) {
      const interval = Array.isArray(normalized.interArrivalMs)
        ? normalized.interArrivalMs[index - 1]
        : normalized.interArrivalMs;
      timestampMs += interval;
      if (!Number.isFinite(timestampMs) || timestampMs > durationMs) {
        throw new RangeError('Sequential workload exceeds durationMs');
      }
      schedule.push(timestampMs);
    }
  }

  if (schedule.length !== requestCount || schedule.some((time) => !Number.isFinite(time) || time < 0 || time > durationMs)) {
    throw new RangeError('Generated workload timestamps must be finite and within durationMs');
  }

  return { normalized, schedule };
}

function boundaryPeriod(model, parameters) {
  if (model === 'fixed-window' || model === 'sliding-log' || model === 'sliding-counter') {
    return parameters.windowMs;
  }
  if (model === 'token-bucket') return 1000 / parameters.refillRatePerSecond;
  if (model === 'leaky-bucket') return 1000 / parameters.leakRatePerSecond;
  throw new RangeError(`No boundary interval is defined for limiter model "${model}"`);
}

function prepare(options) {
  const validated = validateTopLevel(options);
  const workload = normalizeWorkload(
    options.workload,
    validated.requestCount,
    validated.durationMs,
    validated.seed,
    validated.model,
    validated.parameters,
  );
  const noise = prepareNoise(options.noise, validated.seed);
  return { ...validated, workload, noise };
}

function runGroundTruth({ model, parameters, workload, requestCount }) {
  const limiter = createLimiter(model, parameters);
  const clock = new VirtualClock();
  const decisions = [];

  for (let index = 0; index < requestCount; index += 1) {
    const timestampMs = clock.advanceTo(workload.schedule[index]);
    const decision = limiter.process(timestampMs);
    decisions.push({
      requestId: `request-${String(index + 1).padStart(6, '0')}`,
      timestampMs,
      accepted: decision.accepted,
    });
  }
  return decisions;
}

export function generateTrace(options) {
  const context = prepare(options);
  const truth = runGroundTruth(context);
  let alteredObservations = 0;
  const observations = truth.map((decision) => {
    let accepted = decision.accepted;
    if (context.noise.enabled && context.noise.random() < context.noise.rate) {
      accepted = !accepted;
      alteredObservations += 1;
    }
    return { ...decision, accepted };
  });

  return {
    schemaVersion: 1,
    metadata: {
      requestCount: context.requestCount,
      durationMs: context.durationMs,
      workload: context.workload.normalized,
      seed: context.seed ?? null,
      noise: {
        enabled: context.noise.enabled,
        rate: context.noise.rate,
        seed: context.noise.seed,
        alteredObservations,
      },
    },
    observations,
  };
}

export function generateGroundTruth(options) {
  const context = prepare({ ...options, noise: { enabled: false, rate: 0 } });
  return {
    model: context.model,
    parameters: { ...context.parameters },
    decisions: runGroundTruth(context),
  };
}

function requireKeys(value, keys, name) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError(`${name} must contain exactly these fields: ${keys.join(', ')}`);
  }
}

export function validateTrace(trace) {
  requireObject(trace, 'trace');
  requireKeys(trace, ['schemaVersion', 'metadata', 'observations'], 'trace');
  if (trace.schemaVersion !== 1) throw new RangeError('Unsupported trace schemaVersion');
  requireObject(trace.metadata, 'trace.metadata');
  requireKeys(trace.metadata, ['requestCount', 'durationMs', 'workload', 'seed', 'noise'], 'trace.metadata');

  const { requestCount, durationMs, workload, seed, noise } = trace.metadata;
  if (!Number.isSafeInteger(requestCount) || requestCount < 0 || requestCount > TRACE_LIMITS.maxRequestCount) {
    throw new RangeError('trace.metadata.requestCount is outside the supported range');
  }
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > TRACE_LIMITS.maxDurationMs) {
    throw new RangeError('trace.metadata.durationMs is outside the supported range');
  }
  if (seed !== null) requireSeed(seed, 'trace.metadata.seed');

  requireObject(workload, 'trace.metadata.workload');
  if (!workloadTypes.has(workload.type)) throw new RangeError('trace.metadata.workload.type is unknown');
  const workloadKeys = workload.type === 'sequential'
    ? ['type', 'interArrivalMs']
    : workload.type === 'boundary'
      ? ['type', 'epsilonMs']
      : ['type'];
  requireKeys(workload, workloadKeys, 'trace.metadata.workload');

  if (workload.type === 'sequential') {
    if (Array.isArray(workload.interArrivalMs)) {
      if (workload.interArrivalMs.length !== Math.max(0, requestCount - 1)) {
        throw new RangeError('Sequential trace intervals do not match requestCount');
      }
      for (const interval of workload.interArrivalMs) {
        if (!Number.isFinite(interval) || interval < 0) throw new RangeError('Sequential trace interval is invalid');
      }
    } else if (!Number.isFinite(workload.interArrivalMs) || workload.interArrivalMs < 0) {
      throw new RangeError('Sequential trace interval is invalid');
    }
  }
  if (workload.type === 'boundary' && (!Number.isFinite(workload.epsilonMs) || workload.epsilonMs <= 0)) {
    throw new RangeError('Boundary trace epsilonMs is invalid');
  }
  if (workload.type === 'random' && requestCount > 0 && seed === null) {
    throw new TypeError('A random trace must record its seed');
  }

  requireObject(noise, 'trace.metadata.noise');
  requireKeys(noise, ['enabled', 'rate', 'seed', 'alteredObservations'], 'trace.metadata.noise');
  if (typeof noise.enabled !== 'boolean') throw new TypeError('trace noise.enabled must be a boolean');
  if (!Number.isFinite(noise.rate) || noise.rate < 0 || noise.rate > TRACE_LIMITS.maxNoiseRate) {
    throw new RangeError('trace noise.rate is outside the supported range');
  }
  if (noise.seed !== null) requireSeed(noise.seed, 'trace.metadata.noise.seed');
  if (noise.enabled && noise.seed === null) throw new TypeError('An enabled noise trace must record its seed');
  if (!noise.enabled && (noise.rate !== 0 || noise.seed !== null || noise.alteredObservations !== 0)) {
    throw new RangeError('Disabled trace noise must have zero rate, no seed, and no altered observations');
  }
  if (!Number.isSafeInteger(noise.alteredObservations) || noise.alteredObservations < 0 || noise.alteredObservations > requestCount) {
    throw new RangeError('trace alteredObservations is outside the supported range');
  }
  if ((noise.rate === 0 || requestCount === 0) && noise.alteredObservations !== 0) {
    throw new RangeError('A zero-rate or empty trace cannot contain altered observations');
  }

  if (!Array.isArray(trace.observations) || trace.observations.length !== requestCount) {
    throw new RangeError('trace.observations length must equal requestCount');
  }
  let previousTimestamp = -1;
  for (let index = 0; index < trace.observations.length; index += 1) {
    const observation = trace.observations[index];
    requireObject(observation, `trace.observations[${index}]`);
    requireKeys(observation, ['requestId', 'timestampMs', 'accepted'], `trace.observations[${index}]`);
    const expectedId = `request-${String(index + 1).padStart(6, '0')}`;
    if (observation.requestId !== expectedId) throw new TypeError(`Expected requestId ${expectedId}`);
    if (!Number.isFinite(observation.timestampMs) || observation.timestampMs < previousTimestamp || observation.timestampMs > durationMs) {
      throw new RangeError(`trace.observations[${index}].timestampMs is invalid or out of order`);
    }
    if (typeof observation.accepted !== 'boolean') throw new TypeError(`trace.observations[${index}].accepted must be boolean`);
    previousTimestamp = observation.timestampMs;
  }

  if (workload.type === 'burst' && trace.observations.some(({ timestampMs }) => timestampMs !== 0)) {
    throw new RangeError('Burst trace timestamps must all be zero');
  }
  if (workload.type === 'steady') {
    trace.observations.forEach(({ timestampMs }, index) => {
      if (timestampMs !== (index * durationMs) / requestCount) {
        throw new RangeError('Steady trace timestamps do not match the recorded schedule');
      }
    });
  }
  if (workload.type === 'sequential' && requestCount > 0) {
    let expectedTimestamp = 0;
    for (let index = 0; index < requestCount; index += 1) {
      if (index > 0) {
        expectedTimestamp += Array.isArray(workload.interArrivalMs)
          ? workload.interArrivalMs[index - 1]
          : workload.interArrivalMs;
      }
      if (trace.observations[index].timestampMs !== expectedTimestamp) {
        throw new RangeError('Sequential trace timestamps do not match the recorded schedule');
      }
    }
  }
  if (workload.type === 'random' && requestCount > 0) {
    const random = createRandom(seed);
    const expectedTimes = Array.from({ length: requestCount }, () => random() * durationMs).sort((a, b) => a - b);
    if (trace.observations.some(({ timestampMs }, index) => timestampMs !== expectedTimes[index])) {
      throw new RangeError('Random trace timestamps do not match the recorded seed');
    }
  }

  return true;
}
