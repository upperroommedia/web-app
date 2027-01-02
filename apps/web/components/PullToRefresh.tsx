import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';

type Refresh = () => unknown;
// The page that is open offers its refresh here. Pages with unsaved work do not.
const offered: Refresh[] = [];

/** Lets people pull this page down on a phone or tablet to refresh it. */
export function usePullRefresh(refresh: Refresh) {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  }, [refresh]);
  useEffect(() => {
    const run = () => latest.current();
    offered.push(run);
    return () => {
      offered.splice(offered.indexOf(run), 1);
    };
  }, []);
}
/** For pages that are always current: check the connection and load a newer version of the app. */
export const reloadPage = () =>
  new Promise<void>(() => {
    window.location.reload();
  });

// Far enough to refresh on release. The page rests here, below the spinner, until it is done.
const READY = 64;
/** The page follows the finger more slowly the further it is pulled, like a native list. */
export const pulled = (distance: number, height: number) =>
  height * (1 - 1 / ((Math.max(0, distance) * 0.55) / height + 1));

/** An installed app has no reload button, and browsers only offer this gesture for a page that
 * scrolls as a whole. This one scrolls inside `scroller`. The page itself moves down and uncovers
 * the spinner behind it. */
export default function PullToRefresh({
  scroller,
  children,
}: {
  scroller: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const page = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLDivElement>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    const area = scroller.current;
    if (!area) return;
    let start: { x: number; y: number } | undefined;
    let distance = 0;
    let pulling = false;
    let busy = false;
    let closed = false;
    const show = (offset: number, moving: boolean) => {
      if (!page.current || !indicator.current) return;
      const ease = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
      page.current.style.transition = moving ? 'none' : `transform 350ms ${ease}`;
      // No transform at rest: it would change how fixed and sticky parts of the page are placed.
      page.current.style.transform = offset ? `translateY(${offset}px)` : '';
      const style = indicator.current.style;
      style.transition = moving ? 'none' : `transform 350ms ${ease}, opacity 200ms`;
      // In the middle of the gap, turning with the pull. It appears once there is room for it.
      style.transform = `translateY(${offset / 2 - 14}px) rotate(${offset * 3}deg)`;
      style.opacity = String(Math.min(1, Math.max(0, (offset - 24) / (READY - 24))));
    };
    const settle = () => {
      start = undefined;
      pulling = false;
      distance = 0;
      if (!busy) show(0, false);
    };
    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return settle();
      if (busy || !offered.length || area.scrollTop > 0) return;
      // A control that is dragged itself, or a part of the page that scrolls on its own.
      const target = event.target as HTMLElement;
      if (target.closest('input, textarea, select, [role="slider"], [draggable="true"]')) return;
      for (let element: HTMLElement | null = target; element && element !== area; element = element.parentElement)
        if (element.scrollTop > 0) return;
      start = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    };
    const onMove = (event: TouchEvent) => {
      if (!start) return;
      const down = event.touches[0].clientY - start.y;
      if (!pulling) {
        const sideways = Math.abs(event.touches[0].clientX - start.x);
        if (Math.max(Math.abs(down), sideways) < 6) return;
        if (down <= sideways) return settle();
        pulling = true;
      }
      if (event.cancelable) event.preventDefault();
      distance = pulled(down, area.clientHeight);
      show(distance, true);
    };
    const onEnd = async () => {
      const refresh = offered.at(-1);
      if (!pulling || distance < READY || !refresh) return settle();
      busy = true;
      settle();
      show(READY, false);
      setRefreshing(true);
      // Long enough to see that something happened.
      await Promise.allSettled([Promise.resolve().then(refresh), new Promise((done) => setTimeout(done, 600))]);
      busy = false;
      if (closed) return;
      setRefreshing(false);
      show(0, false);
    };
    area.addEventListener('touchstart', onStart, { passive: true });
    area.addEventListener('touchmove', onMove, { passive: false });
    area.addEventListener('touchend', onEnd);
    area.addEventListener('touchcancel', settle);
    return () => {
      closed = true;
      area.removeEventListener('touchstart', onStart);
      area.removeEventListener('touchmove', onMove);
      area.removeEventListener('touchend', onEnd);
      area.removeEventListener('touchcancel', settle);
    };
  }, [scroller]);

  return (
    <>
      <Box sx={{ position: 'sticky', top: 0, height: 0, pointerEvents: 'none' }}>
        <Box
          ref={indicator}
          data-testid="pull-indicator"
          role="status"
          aria-label={refreshing ? 'Refreshing' : undefined}
          sx={{ position: 'absolute', top: 0, left: 'calc(50% - 14px)', width: 28, height: 28, opacity: 0 }}
        >
          <CircularProgress
            size={28}
            color="inherit"
            variant={refreshing ? 'indeterminate' : 'determinate'}
            value={80}
            aria-hidden
            sx={{ color: 'text.secondary' }}
          />
        </Box>
      </Box>
      <div ref={page} data-testid="pull-page">
        {children}
      </div>
    </>
  );
}
