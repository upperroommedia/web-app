import { useEffect, useState } from 'react';

/** True once `running` has lasted for this many seconds of visible time. Ticks are
 * counted rather than clock time: a phone suspends the page for minutes, then needs
 * a moment after resuming to reconnect. Only `running` turning false resets it, so
 * leaving and returning cannot extend the limit. */
export function useVisibleTimeLimit(running: boolean, seconds: number) {
  const [reached, setReached] = useState(false);
  if (!running && reached) setReached(false);
  useEffect(() => {
    if (!running) return;
    let remaining = seconds;
    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden' || --remaining > 0) return;
      clearInterval(timer);
      setReached(true);
    }, 1000);
    return () => clearInterval(timer);
  }, [running, seconds]);
  return running && reached;
}
