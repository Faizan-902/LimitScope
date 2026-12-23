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
    observations: observations.map((observation, index) => {
      if (!observation || typeof observation !== 'object' || Array.isArray(observation)) {
        throw new TypeError(`Observation ${index + 1} must be an object`);
      }
      const { requestId, timestampMs, accepted } = observation;
      return { requestId, timestampMs, accepted };
    }),
  };
}

