import { driver, type DriveStep } from 'driver.js';
import 'driver.js/dist/driver.css';
import './tour.css';
import { artFor } from './art';
import type { Guide, Step } from './catalog';

interface Stop extends Step {
  screen?: string;
  menu?: boolean;
  detail?: boolean;
}
function targetFor(name?: string) {
  if (!name) return;
  return Array.from(document.querySelectorAll<HTMLElement>('[data-guide="' + name + '"]')).find(
    (el) =>
      !el.closest('[aria-hidden="true"], [inert]') &&
      el.getClientRects().length &&
      getComputedStyle(el).visibility !== 'hidden' &&
      el.getBoundingClientRect().right > 0
  );
}

function itinerary(guide: Guide, preview: boolean) {
  const steps: Stop[] = [];
  const mobile = !!document.querySelector('[data-guide="menu"]');
  let screen = preview && guide.steps[0].target === 'role' ? 'access' : undefined;
  function go(path: string, target: string, name: string, picture: Step['picture']) {
    if ((screen ?? location.pathname) === path) return;
    if (mobile)
      steps.push({
        screen,
        target: 'menu',
        title: 'Open the menu',
        text: 'Use this button to find ' + name + '. Tap Next to open the menu.',
        picture,
      });
    steps.push({
      screen,
      menu: mobile,
      target,
      title: 'Choose ' + name,
      text: 'This is where you open ' + name + '. Next will show you the page.',
      picture,
    });
    screen = path;
  }
  for (const step of guide.steps) {
    if (['details', 'lists', 'automatic', 'audio', 'upload'].includes(step.target ?? ''))
      go('/', 'upload-link', 'Upload Sermon', 'details');
    if (step.target === 'sermons' || step.target === 'destinations' || step.target === 'publish') {
      go('/admin/sermons', 'sermons', 'Sermons', 'sermons');
      if (!steps.some((s) => s.target === 'search'))
        steps.push({
          screen,
          target: 'search',
          picture: 'sermons',
          title: 'Find your sermon',
          text: 'Search by title here. Open a result to listen or check its progress.',
        });
      if (step.target === 'sermons') continue;
      if (!steps.some((s) => s.detail))
        steps.push({
          screen,
          target: 'ready-sermon',
          picture: 'sermons',
          title: 'Open a processed sermon',
          text: 'Tap a sermon like this one to see its publishing controls. Next opens it for review without publishing.',
        });
    }
    if (step.target === 'people') {
      go('/admin/users', 'people', 'Users', 'people');
      steps.push({ ...step, screen, target: 'requests-tab' });
      continue;
    }
    steps.push({ ...step, screen, detail: ['destinations', 'publish', 'progress'].includes(step.target ?? '') });
  }
  return steps;
}

export function startTour(
  guide: Guide,
  preview: boolean,
  onClose: () => void,
  show: (stage: { screen?: string; showMenu?: boolean }) => void
) {
  const scroll = document.querySelector<HTMLElement>('[data-testid="main-content-scroll"]');
  const offset = scroll?.scrollTop ?? window.scrollY;
  const previousFocus = document.activeElement;
  const steps = itinerary(guide, preview);
  const slides: DriveStep[] = steps.map((step) => ({
    popover: { title: step.title, description: step.text, side: 'bottom', align: 'center' },
  }));
  let stopped = false;
  let moving = false;
  let current = -1;
  let sermonId: string | undefined;
  const tour = driver({
    steps: slides,
    onNextClick: () => void move(current + 1),
    onPrevClick: () => void move(current - 1),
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
      picture.src = artFor(steps[index].picture);
      const label = document.createElement('span');
      label.textContent = preview ? 'Walkthrough preview' : guide.title;
      header.append(picture, label);
      const meter = document.createElement('div');
      meter.className = 'urm-tour-meter';
      meter.setAttribute('aria-hidden', 'true');
      steps.forEach((_, i) => {
        const dot = document.createElement('span');
        if (i <= index) dot.className = 'reached';
        meter.append(dot);
      });
      popover.title.before(header);
      popover.footer.before(meter);
    },
    onDestroyed() {
      stopped = true;
      show({});
      requestAnimationFrame(() => (scroll ?? window).scrollTo({ top: offset, behavior: 'instant' }));
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
        previousFocus.focus({ preventScroll: true });
      onClose();
    },
  });
  async function move(index: number): Promise<void> {
    if (stopped || moving || index < 0) return;
    if (index >= steps.length) {
      tour.destroy();
      return;
    }
    moving = true;
    const step = steps[index];
    if (step.detail && !sermonId) {
      moving = false;
      return move(index + (index > current ? 1 : -1));
    }
    const screen = step.detail && sermonId ? '/admin/sermons/' + encodeURIComponent(sermonId) : step.screen;
    show({ screen, showMenu: step.menu });
    const slide = slides[index];

    const deadline = performance.now() + (step.target === 'ready-sermon' ? 3500 : 5000);
    let el: HTMLElement | undefined;
    do {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (stopped) return;
      if (!step.target) break;
      el = targetFor(step.target);
      if (el && (!step.menu || el.getBoundingClientRect().left >= 0)) break;
      if (step.target === 'publish' && targetFor('destinations')) break;
    } while (performance.now() < deadline);
    if (step.menu && el) {
      const drawer = el.closest('nav');
      await Promise.allSettled((drawer?.getAnimations() ?? []).map((animation) => animation.finished));
      if (stopped) return;
    }
    if (step.target === 'ready-sermon') sermonId = el?.dataset.sermonId;
    if (!el && (step.target === 'ready-sermon' || step.target === 'search')) {
      el = targetFor('search') ?? targetFor('new-sermon');
      slide.popover = {
        ...slide.popover,
        title: 'Find a processed sermon',
        description:
          'No processed sermon is visible here yet. After processing finishes, open the sermon from this page to see publishing options.',
      };
    } else if (!el && step.detail) {
      el = targetFor('destinations') ?? targetFor('progress');
      slide.popover = {
        ...slide.popover,
        title: 'Review publishing status',
        description:
          'Publish appears when there are destinations ready to receive this sermon. You can review each destination here.',
      };
    } else {
      slide.popover = { ...slide.popover, title: step.title, description: step.text };
    }
    slide.element = el;
    if (el) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    current = index;
    if (tour.isActive()) tour.moveTo(index);
    else tour.drive(index);
    moving = false;
  }
  void move(0);
  return () => {
    stopped = true;
    tour.destroy();
  };
}
