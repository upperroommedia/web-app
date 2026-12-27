import { useRef } from 'react';

// Only explicit pagination moves focus. Live updates, typing and refreshes
// should never move someone away from the row or field they are using.
export function useResultsStart() {
  const ref = useRef<HTMLDivElement>(null);
  const returnToStart = () => {
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView({ block: 'start' });
  };
  return { ref, returnToStart };
}
