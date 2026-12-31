import type { Page } from '@playwright/test';

export interface Row {
  id: string;
  /** Changes when React replaces the element instead of keeping it. */
  node: number;
  image: number | null;
  top: number;
  height: number;
  /** Visible status text; empty while its reserved line is still blank. */
  status: string;
}
export interface Frame {
  at: number;
  path: string;
  startup: boolean;
  account: string;
  heading: string;
  search: [top: number, height: number] | null;
  skeletons: Array<[top: number, height: number]>;
  rows: Row[];
  spinner: boolean;
  background: string;
}

/** Runs in the page. Records the visible list once per animation frame, when it changed. */
function record() {
  const frames: Frame[] = [];
  Object.assign(window, { __frames: frames });
  const nodes = new WeakMap<Element, number>();
  let next = 1;
  const identity = (element: Element) => {
    if (!nodes.has(element)) nodes.set(element, next++);
    return nodes.get(element)!;
  };
  const box = (element: Element): [number, number] => {
    const { top, height } = element.getBoundingClientRect();
    return [Math.round(top * 2) / 2, Math.round(height * 2) / 2];
  };
  const visible = (element: Element) => {
    const { top, bottom, width } = element.getBoundingClientRect();
    return width > 0 && bottom > 0 && top < innerHeight;
  };
  const cards = (selector: string) => [...document.querySelectorAll(selector)].filter(visible);
  let previous = '';
  const sample = () => {
    const search = document.querySelector('main input[type=search]')?.closest('.MuiInputBase-root');
    const frame = {
      path: location.pathname,
      startup: Boolean(document.querySelector('.app-loading')),
      account: [...document.querySelectorAll('.MuiAvatar-root')]
        .filter((avatar) => !avatar.closest('main'))
        .map((avatar) => avatar.textContent)
        .join(''),
      heading: document.querySelector('main .MuiTypography-subtitle1')?.textContent ?? '',
      search: search ? box(search) : null,
      skeletons: cards('main .MuiCard-root')
        .filter((card) => card.querySelector('.MuiSkeleton-root') && !card.closest('[data-sermon-id], article'))
        .map(box),
      rows: cards('main [data-sermon-id], main article').map((row): Row => {
        const card = row.matches('article') ? row : row.querySelector('.MuiCard-root') ?? row;
        const image = row.querySelector('img');
        const status = row.querySelector('[role=status] > *');
        const [top, height] = box(card);
        return {
          id: row.getAttribute('data-sermon-id') ?? row.querySelector('h2')?.textContent ?? '',
          node: identity(row),
          image: image && identity(image),
          top,
          height,
          status: status && getComputedStyle(status).opacity !== '0' ? status.textContent ?? '' : '',
        };
      }),
      spinner: Boolean(document.querySelector('main .MuiCircularProgress-root')),
      background: getComputedStyle(document.body ?? document.documentElement).backgroundColor,
    };
    const key = JSON.stringify(frame);
    if (key !== previous) frames.push({ at: Math.round(performance.now()), ...frame });
    previous = key;
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);

  // Whether an empty list is painted depends on the device: a fast one can fill
  // it before the next frame. Look after every DOM change, so it never hides.
  const gaps: number[] = [];
  Object.assign(window, { __gaps: gaps });
  let listed = false;
  new MutationObserver(() => {
    const content = document.querySelector('main [data-sermon-id], main article, main .MuiCard-root .MuiSkeleton-root');
    if (content) listed = true;
    else if (listed) gaps.push(Math.round(performance.now()));
  }).observe(document, { childList: true, subtree: true });
}

/** Times at which a list that had placeholders or rows held neither. */
export const emptyGaps = (page: Page) =>
  page.evaluate(() => (window as unknown as { __gaps: number[] }).__gaps.slice());
export const recordFrames = (page: Page) => page.addInitScript(record);
export const frames = (page: Page) =>
  page.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames.slice());
/** Drops earlier frames and keeps the current one as the starting point. */
export const restartFrames = (page: Page) =>
  page.evaluate(() => {
    const all = (window as unknown as { __frames: Frame[] }).__frames;
    all.splice(0, all.length - 1);
  });
/** The rows of one frame without positions, for "nothing was replaced" comparisons. */
export const shown = ({ rows }: Frame) =>
  rows.map(({ id, node, image, height, status }) => ({ id, node, image, height, status }));
