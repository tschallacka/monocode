import { useCallback, useEffect, useRef, useState } from "react";

/** Long enough to aim and click, short enough not to leave a list stale under
 * a pointer that was only left there. */
const HOLD_MS = 1_500;

/**
 * Keeps a value as it was while the pointer moves over what it draws, so a
 * list that sorts itself does not swap rows under a click.
 */
export function useHeldWhilePointing<T>(value: T) {
  const [pointing, setPointing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const held = useRef(value);
  if (!pointing) held.current = value;

  const release = useCallback(() => {
    clearTimeout(timer.current);
    setPointing(false);
  }, []);
  const hold = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(release, HOLD_MS);
    setPointing(true);
  }, [release]);
  useEffect(() => () => clearTimeout(timer.current), []);

  return {
    value: held.current,
    handlers: { onPointerMove: hold, onPointerLeave: release },
  };
}
