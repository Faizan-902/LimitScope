import { useEffect, useRef } from 'react';

// Keep the page heading focused when returning to a previously saved result.
export function useResultFocus(id) {
  const previous = useRef(id);
  const region = useRef(null);
  useEffect(() => {
    if (id && previous.current !== id) {
      region.current?.focus({ preventScroll: true });
      region.current?.scrollIntoView?.({ block: 'start' });
    }
    previous.current = id;
  }, [id]);
  return region;
}
