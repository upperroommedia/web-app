import { type RefObject, useEffect, useRef, useState } from 'react';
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

const READY = 64;
const FURTHEST = 96;
/** The page follows more slowly the further it is pulled. */
export const pulled = (distance: number) => FURTHEST * (1 - Math.exp(-Math.max(0, distance) / (FURTHEST * 1.6)));

/** An installed app has no reload button, and browsers only offer this gesture for a page that
 * scrolls as a whole. This one scrolls inside `scroller`. */
export default function PullToRefresh({ scroller }: { scroller: RefObject<HTMLElement | null> }) {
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
      const style = indicator.current?.style;
      if (!style) return;
      style.transition = moving ? 'none' : 'transform 200ms, opacity 200ms';
      style.transform = `translateY(${offset}px) rotate(${offset * 3}deg)`;
      style.opacity = String(Math.min(1, offset / READY));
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
      distance = pulled(down);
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
    <Box sx={{ position: 'sticky', top: 0, height: 0, zIndex: 'appBar', pointerEvents: 'none' }}>
      <Box
        ref={indicator}
        data-testid="pull-indicator"
        role="status"
        aria-label={refreshing ? 'Refreshing' : undefined}
        sx={{
          position: 'absolute',
          top: -44,
          left: 'calc(50% - 20px)',
          width: 40,
          height: 40,
          display: 'grid',
          placeItems: 'center',
          borderRadius: '50%',
          bgcolor: 'background.paper',
          boxShadow: 3,
          opacity: 0,
        }}
      >
        <CircularProgress
          size={22}
          aria-hidden
          variant={refreshing ? 'indeterminate' : 'determinate'}
          value={refreshing ? undefined : 75}
        />
      </Box>
    </Box>
  );
}
