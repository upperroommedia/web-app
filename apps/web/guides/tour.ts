import { driver } from 'driver.js';
import 'driver.js/dist/driver.css';
import './tour.css';
import { artFor } from './art';
import type { Guide } from './catalog';

// Never navigate, open a menu or activate a control on the user's behalf.
// When a step belongs to a different screen, show it as an illustrated card.
function targetFor(target?: string) {
  if (!target || window.innerHeight < 490) return undefined;
  const el = document.querySelector<HTMLElement>('[data-guide="' + target + '"]');
  if (!el || el.closest('[aria-hidden="true"], [inert]') || !el.getClientRects().length) return undefined;
  const rect = el.getBoundingClientRect();
  if (rect.width < 1 || rect.height > window.innerHeight / 2 || rect.right <= 0 || rect.left >= window.innerWidth)
    return undefined;
  return el;
}

export function startTour(guide: Guide, preview: boolean, onClose: () => void) {
  const scroll = document.querySelector<HTMLElement>('[data-testid="main-content-scroll"]');
  const offset = scroll?.scrollTop ?? window.scrollY;
  const previousFocus = document.activeElement;
  const tour = driver({
    steps: guide.steps.map((step) => ({
      element: preview ? undefined : targetFor(step.target),
      popover: { title: step.title, description: step.text, side: 'bottom', align: 'center' },
    })),
    disableActiveInteraction: true,
    allowClose: true,
    allowKeyboardControl: true,
    focus: 'popover',
    overlayOpacity: 0.57,
    overlayColor: '#0b1831',
    animate: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    duration: 220,
    smoothScroll: false,
    scrollIntoView: { block: 'center', inline: 'nearest' },
    stageRadius: 12,
    stagePadding: 6,
    popoverOffset: 14,
    popoverClass: 'urm-tour',
    showProgress: true,
    progressText: '{{current}} of {{total}}',
    nextBtnText: 'Next',
    prevBtnText: 'Back',
    doneBtnText: 'Finish',
    closeBtnLabel: 'Dismiss walkthrough',
    onPopoverRender(popover, { index = 0 }) {
      const header = document.createElement('div');
      header.className = 'urm-tour-header';
      const picture = document.createElement('img');
      picture.alt = '';
      picture.src = artFor(guide.steps[index].picture);
      const label = document.createElement('span');
      label.textContent = preview ? 'Walkthrough preview' : guide.title;
      header.append(picture, label);
      const meter = document.createElement('div');
      meter.className = 'urm-tour-meter';
      meter.setAttribute('aria-hidden', 'true');
      guide.steps.forEach((_, i) => {
        const dot = document.createElement('span');
        if (i <= index) dot.className = 'reached';
        meter.append(dot);
      });
      popover.title.before(header);
      popover.footer.before(meter);
    },
    onDestroyed() {
      (scroll ?? window).scrollTo({ top: offset, behavior: 'instant' });
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
        previousFocus.focus({ preventScroll: true });
      onClose();
    },
  });
  tour.drive();
  return () => tour.destroy();
}
