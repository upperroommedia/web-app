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

export interface ListChange {
  at: number;
  rows: number;
  /** False while the rows are in the page but hidden. */
  shown: boolean;
  placeholders: number;
  added: string[];
  removed: string[];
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

  const list: ListChange[] = [];
  Object.assign(window, { __list: list });
  let ids: string[] = [];
  let state = '';
  new MutationObserver(() => {
    const rows = [...document.querySelectorAll('main [data-sermon-id]')];
    const next = rows.map((row) => row.getAttribute('data-sermon-id')!);
    const shown = rows.length > 0 && rows[0].checkVisibility();
    const placeholders = document.querySelectorAll('main .MuiCard-root .MuiSkeleton-root').length;
    const key = JSON.stringify([next, shown, placeholders > 0]);
    if (key === state) return;
    list.push({
      at: Math.round(performance.now()),
      rows: next.length,
      shown,
      placeholders,
      added: next.filter((id) => !ids.includes(id)),
      removed: ids.filter((id) => !next.includes(id)),
    });
    state = key;
    ids = next;
    // React hides rows with an inline style when something inside them is still loading.
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
}

/** Times at which a list that had placeholders or rows held neither. */
export const emptyGaps = (page: Page) =>
  page.evaluate(() => (window as unknown as { __gaps: number[] }).__gaps.slice());
export const recordFrames = (page: Page) => page.addInitScript(record);
export const frames = (page: Page) =>
  page.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames.slice());
/** Drops earlier frames and keeps the current one as the starting point. A busy machine can paint
 * long after the page changed, so wait until what is there now has been recorded. */
export const restartFrames = (page: Page) =>
  page.evaluate(async () => {
    for (let painted = 0; painted < 2; painted++) await new Promise((resolve) => requestAnimationFrame(resolve));
    const all = (window as unknown as { __frames: Frame[] }).__frames;
    all.splice(0, all.length - 1);
  });
/** Every change to the listed rows since the page loaded, painted or not. */
export const listChanges = (page: Page) =>
  page.evaluate(() => (window as unknown as { __list: ListChange[] }).__list.slice());
/** Each time this row entered or left the page. */
export const rowChanges = async (page: Page, id: string) =>
  (await listChanges(page)).flatMap(({ at, added, removed }) =>
    added.includes(id) || removed.includes(id) ? [{ at, present: added.includes(id) }] : []
  );
/** The rows of one frame without positions, for "nothing was replaced" comparisons. */
export const shown = ({ rows }: Frame) =>
  rows.map(({ id, node, image, height, status }) => ({ id, node, image, height, status }));
