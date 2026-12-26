// The example is deliberately independent of the policy's pacing recommendations.
export const POLICY_EXAMPLE = Object.freeze({
  model: 'fixed-window',
  parameters: Object.freeze({ limit: 10, windowMs: 1000 }),
  workload: Object.freeze({ count: 30 }),
});
