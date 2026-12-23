import { FixedWindowLimiter } from './fixed-window.js';
import { LeakyBucketLimiter } from './leaky-bucket.js';
import { SlidingCounterLimiter } from './sliding-counter.js';
import { SlidingLogLimiter } from './sliding-log.js';
import { TokenBucketLimiter } from './token-bucket.js';

export { FixedWindowLimiter } from './fixed-window.js';
export { LeakyBucketLimiter } from './leaky-bucket.js';
export { SlidingCounterLimiter } from './sliding-counter.js';
export { SlidingLogLimiter } from './sliding-log.js';
export { TokenBucketLimiter } from './token-bucket.js';

const constructors = Object.freeze({
  'fixed-window': FixedWindowLimiter,
  'sliding-log': SlidingLogLimiter,
  'sliding-counter': SlidingCounterLimiter,
  'token-bucket': TokenBucketLimiter,
  'leaky-bucket': LeakyBucketLimiter,
});

export const limiterNames = Object.freeze(Object.keys(constructors));

export function createLimiter(model, parameters) {
  if (typeof model !== 'string' || !Object.hasOwn(constructors, model)) {
    throw new RangeError(`Unknown limiter model "${model}". Expected one of: ${limiterNames.join(', ')}`);
  }

  const Limiter = constructors[model];
  return new Limiter(parameters);
}
