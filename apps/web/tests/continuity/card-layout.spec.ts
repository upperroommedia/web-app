import type { Locator } from '@playwright/test';
import { expect, leaveAndReturn, test } from './fixture';
import { accounts, admin, job, seriesIds, sermons } from './seed';

/** The theme's tablet (600 to 899) and desktop sizes, including both sides of its 1300px step. */
const WIDTHS = [
  [600, 90],
  [700, 90],
  [900, 150],
  [1280, 150],
  [1840, 150],
] as const;
const long = (text: string, times: number) => Array(times).fill(text).join(' ');
const contents = {
  long: {
    title: long('A Synthetic Homily With an Unusually Long Title', 6),
    description: long('Placeholder text that always needs more than three lines.', 30),
    speakers: Array.from({ length: 12 }, (_, index) => ({
      id: `speaker-${index}`,
      name: `Placeholder Speaker ${index + 1}`,
      images: [],
    })),
    seriesId: seriesIds[0],
    seriesName: long('Placeholder Series Name', 8),
  },
  bare: { title: 'Short', description: '', speakers: [], seriesId: null, seriesName: null },
};
const steps = (...ids: string[]) => ids.map((id) => ({ id, label: id, state: 'running' }));
type State = [label: string, job: Record<string, unknown> | null, audioStatus?: string];
const shared: State[] = [
  ['', null],
  ['', { kind: 'audio.process', state: 'succeeded' }],
  // Nothing else on the card says that an edit reached its destinations.
  ['Completed', { kind: 'sermon.update', state: 'succeeded' }],
  ['Failed', { kind: 'sermon.update', state: 'failed' }],
  ['Cancelled', { kind: 'sermon.update', state: 'cancelled' }],
  ['Needs attention', { kind: 'sermon.update', state: 'needs_attention' }],
  ['Cancellation requested', { kind: 'sermon.update', state: 'cancel_requested' }],
  [
    'Stopped',
    {
      kind: 'sermon.update',
      state: 'succeeded',
      result: { mode: 'partial_stop', contentPreserved: true, providerEffects: 'partial' },
    },
  ],
  ['Deleting sermon…', { kind: 'sermon.delete', state: 'running' }],
  ['Deletion needs review', { kind: 'sermon.delete', state: 'needs_attention' }],
  ['Pending processing', null, 'PENDING'],
  ['Normalizing volume', { kind: 'audio.process', state: 'running', steps: steps('Normalizing volume') }, 'PROCESSING'],
];
const providers = {
  steps: steps('subsplash-media', 'soundcloud-track'),
  destinations: ['subsplash', 'soundcloud'].map((destination) => ({ destination, state: 'running' })),
};
const publishing: State[] = [
  ['', { state: 'succeeded' }],
  ['Publishing to Subsplash and SoundCloud…', { state: 'running', ...providers }],
  ['Unpublishing from Subsplash and SoundCloud…', { kind: 'sermon.unpublish', state: 'running', ...providers }],
  ['Waiting for a shared list…', { state: 'retrying', error: { code: 'PUBLISHING_LIST_RESOURCE_BUSY' } }],
  ['List publishing needs review', { state: 'needs_attention', steps: [{ id: 'lists', state: 'waiting' }] }],
  ['Needs attention · Publishing', { state: 'failed' }],
];

/** What is cut off, and where the parts that should stay put are. */
const inspect = (row: Locator, label: string) =>
  row.evaluate((card, status) => {
    const problems: string[] = [];
    const shownArea = (element: Element) => {
      const area = { top: -Infinity, bottom: Infinity, left: -Infinity, right: Infinity };
      for (let box: Element | null = element; box; box = box === card ? null : box.parentElement) {
        if (getComputedStyle(box).overflowY === 'visible') continue;
        const { top, left } = box.getBoundingClientRect();
        area.top = Math.max(area.top, top + box.clientTop);
        area.bottom = Math.min(area.bottom, top + box.clientTop + box.clientHeight);
        area.left = Math.max(area.left, left + box.clientLeft);
        area.right = Math.min(area.right, left + box.clientLeft + box.clientWidth);
      }
      return area;
    };
    const text = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    while (text.nextNode()) {
      const element = text.currentNode.parentElement!;
      const style = getComputedStyle(element);
      const area = shownArea(element);
      const range = document.createRange();
      range.selectNodeContents(text.currentNode);
      const lines = new Map<number, { top: number; bottom: number; right: number }>();
      for (const { top, bottom, right, width } of range.getClientRects()) {
        if (!width) continue;
        const middle = (top + bottom) / 2;
        const half = (parseFloat(style.lineHeight) || bottom - top) / 2;
        lines.set(Math.round(middle), { top: middle - half, bottom: middle + half, right });
      }
      const name = element.textContent!.slice(0, 40);
      const visible = [...lines.values()].filter(({ top, bottom }) => top < area.bottom - 1 && bottom > area.top + 1);
      for (const { top, bottom } of visible) {
        const lost = Math.max(area.top - top, bottom - area.bottom);
        if (lost > 1) problems.push(`"${name}" loses ${lost.toFixed(1)}px of a line`);
      }
      // Lines may only be left out where the last one shown ends in an ellipsis.
      if (visible.length < lines.size && visible.length !== Number(style.webkitLineClamp))
        problems.push(`"${name}" shows ${visible.length} of ${lines.size} lines`);
      if (style.textOverflow !== 'ellipsis' && [...lines.values()].some(({ right }) => right > area.right + 1))
        problems.push(`"${name}" is cut off at the side`);
      if (status && name.startsWith(status) && element.scrollWidth > element.clientWidth)
        problems.push(`"${name}" is shortened`);
    }
    for (const element of card.querySelectorAll('.MuiAvatar-root, .MuiChip-root, .MuiLinearProgress-root, button')) {
      const { top, bottom, left, right } = element.getBoundingClientRect();
      const area = shownArea(element.parentElement!);
      const lost = Math.max(area.top - top, bottom - area.bottom, area.left - left, right - area.right);
      if (lost > 1)
        problems.push(`${element.getAttribute('aria-label') ?? element.textContent} loses ${lost.toFixed(1)}px`);
    }
    const start = card.getBoundingClientRect().top;
    const middleOf = (element?: Element | null) => {
      if (!element) return null;
      const { top, bottom } = element.getBoundingClientRect();
      return Math.round((top + bottom) / 2 - start);
    };
    const paragraphs = [...card.querySelectorAll('.MuiTypography-root')];
    return {
      problems,
      height: card.getBoundingClientRect().height,
      places: {
        title: middleOf(paragraphs[0]),
        speaker: middleOf(paragraphs.find((item) => item.textContent?.startsWith('Placeholder Speaker'))),
        date: middleOf(paragraphs.find((item) => /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(item.textContent ?? ''))),
      },
    };
  }, label);

test.describe('tablet and desktop cards show whole lines in one fixed height', () => {
  test.skip(({ isMobile }) => isMobile, 'Phones have their own layout and checks');
  test.setTimeout(120_000);
  const cases = [
    { account: 'publisher', sermon: sermons[5], states: [...shared, ...publishing] },
    { account: 'uploader', sermon: sermons[29], states: [...shared, ['', { state: 'running' }] as State] },
  ] as const;

  for (const { account, sermon, states } of cases)
    test.describe(account, () => {
      test.use({ account });
      for (const [size, content] of Object.entries(contents))
        test(`with ${size} content`, async ({ page }) => {
          const { db } = admin();
          const target = db.doc(`sermons/${sermon.id}`);
          const live = db.doc('durableJobs/continuity-status');
          const original = (await target.get()).data()!;
          const row = page.locator(`[data-sermon-id="${sermon.id}"]`);
          const problems: string[] = [];
          const places = new Map<number, unknown>();
          const check = async (label: string, values: State[1]) => {
            const state = label || (values ? `${values.kind ?? 'sermon.publish'} ${values.state}` : 'no job');
            for (const [width, height] of WIDTHS) {
              await page.setViewportSize({ width, height: 800 });
              await expect(row.locator('img').first()).toHaveJSProperty('clientHeight', height);
              // A card off screen is not laid out, and the theme eases one into its new size.
              await row.scrollIntoViewIfNeeded();
              await row.evaluate((card) => Promise.allSettled(card.getAnimations().map(({ finished }) => finished)));
              const found = await inspect(row, label);
              const at = `${state} at ${width}px: `;
              problems.push(...found.problems.map((problem) => at + problem));
              if (found.height !== height) problems.push(`${at}${found.height}px high`);
              if (!places.has(width)) places.set(width, found.places);
              else if (JSON.stringify(found.places) !== JSON.stringify(places.get(width)))
                problems.push(`${at}moved ${JSON.stringify(places.get(width))} to ${JSON.stringify(found.places)}`);
            }
          };
          try {
            await target.update({
              ...content,
              numberOfListsUploadedTo: 4,
              status: { ...original.status, soundCloud: 'UPLOADED' },
            });
            await page.goto('/admin/sermons');
            await expect(row).toContainText(content.title);
            if (content.seriesName) await expect(row).toContainText(content.seriesName);
            for (const [index, [label, values, audioStatus = 'PROCESSED']] of states.entries()) {
              await target.update({ 'status.audioStatus': audioStatus });
              if (values)
                await live.set(
                  job('continuity-status', {
                    kind: 'sermon.publish',
                    entity: { type: 'sermon', id: sermon.id, label: sermon.title },
                    requestedBy: accounts[account].uid,
                    createdAt: Date.now(),
                    revision: index + 1,
                    ...values,
                  })
                );
              else await live.delete();
              await expect(row.getByRole('button', { name: 'Play sermon' })).toHaveCount(
                audioStatus === 'PROCESSED' ? 1 : 0
              );
              if (label) await expect(row).toContainText(label);
              else {
                await expect(row.getByRole('status')).toHaveCount(0);
                // Give the previous state's chip time to go and a new one time to appear.
                await page.waitForTimeout(300);
                if (await row.getByText('Completed').count()) problems.push(`"Completed" shown for ${values?.kind}`);
              }
              await check(label, values);
            }
            // A finished job is not confirmed either while the connection is down.
            await live.set(
              job('continuity-status', {
                kind: 'sermon.update',
                entity: { type: 'sermon', id: sermon.id, label: sermon.title },
                requestedBy: accounts[account].uid,
                createdAt: Date.now(),
                revision: 100,
                state: 'succeeded',
              })
            );
            await target.update({ 'status.audioStatus': 'PROCESSED' });
            await page.waitForTimeout(500);
            await leaveAndReturn(page, { reconnect: 0 });
            await page.context().setOffline(true);
            await expect(row).toContainText('Reconnecting', { timeout: 20_000 });
            await check('Reconnecting', { state: 'succeeded' });
          } finally {
            await page.context().setOffline(false);
            await live.delete();
            await target.set(original);
          }
          expect(problems).toEqual([]);
        });
    });
});
