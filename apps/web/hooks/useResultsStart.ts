import { useRef } from 'react';

// Only explicit pagination moves focus. Live updates, typing and refreshes
// should never move someone away from the row or field they are using.
export function useResultsStart() {
  const ref = useRef<HTMLDivElement>(null);
  const returnToStart = () => {
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView({ block: 'start' });
  };
  // Leave the title and toolbar below the sticky app bar, including the
  // safe area on phones. The MUI toolbar is at most 64px at these widths.
  const anchor = {
    ref,
    tabIndex: -1,
    role: 'region',
    style: { scrollMarginTop: 'calc(72px + env(safe-area-inset-top, 0px))' },
  };
  return { anchor, returnToStart };
}
