import { ReferenceFixedWindow } from './fixed-window.js';
import { ReferenceLeakyBucket } from './leaky-bucket.js';
import { ReferenceSlidingCounter } from './sliding-counter.js';
import { ReferenceSlidingLog } from './sliding-log.js';
import { ReferenceTokenBucket } from './token-bucket.js';

export {
  ReferenceFixedWindow,
  ReferenceLeakyBucket,
  ReferenceSlidingCounter,
  ReferenceSlidingLog,
  ReferenceTokenBucket,
};

const referenceConstructors = Object.freeze({
  'fixed-window': ReferenceFixedWindow,
  'sliding-log': ReferenceSlidingLog,
  'sliding-counter': ReferenceSlidingCounter,
  'token-bucket': ReferenceTokenBucket,
  'leaky-bucket': ReferenceLeakyBucket,
});

export const referenceModelNames = Object.freeze(Object.keys(referenceConstructors));

export function createReferenceModel(model, parameters) {
  const Constructor = referenceConstructors[model];
  if (!Constructor) {
    throw new RangeError(`Unknown reference model "${model}". Expected one of: ${referenceModelNames.join(', ')}`);
  }
  return new Constructor(parameters);
}
