import {
  expect,
  leaveAndReturn,
  moveFirstRowDown,
  muteNetworkEvents,
  openSermons,
  reportList,
  seriesOrder,
  session,
  test,
  titleOf,
} from './fixture';
import { emptyGaps, type Frame, frames, listHistory, restartFrames, shown } from './frames';
import { accounts, admin, job, seriesIds, seriesSermons, sermons } from './seed';

const CHECKING = 'Checking publishing status';
/** Same rows, same elements, same images, same status text, in every frame. */
function expectUntouched(recorded: Frame[]) {
  const [before, ...after] = recorded;
  expect(before.rows.length).toBeGreaterThan(1);
  expect(before.rows.every(({ image }) => image !== null)).toBe(true);
  for (const frame of after) {
    expect(shown(frame), `rows changed at ${frame.at} ms`).toEqual(shown(before));
    expect(frame.heading, `heading changed at ${frame.at} ms`).toBe(before.heading);
    expect(frame.skeletons, `placeholders appeared at ${frame.at} ms`).toEqual([]);
    expect(frame.spinner, `spinner appeared at ${frame.at} ms`).toBe(false);
  }
}
/** One placeholder phase, handing over to rows in the same place. */
function expectOneLoadingState(recorded: Frame[]) {
  const loading = recorded.slice(recorded.findIndex(({ skeletons }) => skeletons.length));
  const firstRows = loading.findIndex(({ rows }) => rows.length);
  expect(firstRows).toBeGreaterThan(0);
  const [first] = loading;
  loading.forEach((frame, index) => {
    const label = `at ${frame.at} ms`;
    if (index < firstRows) expect(frame.skeletons, `placeholders moved ${label}`).toEqual(first.skeletons);
    else expect(frame.skeletons, `placeholders returned ${label}`).toEqual([]);
    expect(frame.search, `search box moved ${label}`).toEqual(first.search);
    if (index >= firstRows)
      expect(
        frame.rows.map(({ top, height }) => [top, height]),
        `rows are not where their placeholders were ${label}`
      ).toEqual(first.skeletons);
  });
}

test.describe('returning to the app', () => {
  test('keeps the Sermons list, images and statuses while it reconnects', async ({ page }) => {
    await openSermons(page);
    const painted = (await frames(page)).at(-1)?.rows.length;
    await restartFrames(page);
    await leaveAndReturn(page);
    await page.waitForTimeout(2500);
    // A list that was in the page but not painted yet is not a flash. Keep the evidence either way.
    if (!painted) await reportList(page);
    expectUntouched(await frames(page));
    const { changes, emptyAfterFirstRow } = await listHistory(page);
    expect(emptyAfterFirstRow, 'an empty list was painted after its rows had arrived').toEqual([]);
    const listed = changes.slice(changes.findIndex(({ rows }) => rows));
    expect(
      listed.filter(({ rows, shown }) => !rows || !shown),
      'the list was cleared or hidden, painted or not'
    ).toEqual([]);
  });

  test('still applies newer data after reconnecting', async ({ page }) => {
    const { db } = admin();
    const target = db.doc(`sermons/${sermons[2].id}`);
    await openSermons(page);
    await restartFrames(page);
    const returning = leaveAndReturn(page);
    try {
      await target.update({ title: 'Renamed while away' });
      await returning;
      await expect(page.getByText('Renamed while away')).toBeVisible();
      const recorded = await frames(page);
      expect(recorded.at(-1)!.rows.map(({ node }) => node)).toEqual(recorded[0].rows.map(({ node }) => node));
    } finally {
      await returning;
      await target.update({ title: sermons[2].title });
    }
  });

  test('keeps the Sermons list when the search key expired', async ({ page, search }) => {
    search.keyLifetime = 7000;
    await openSermons(page);
    await restartFrames(page);
    search.keyLifetime = 300_000;
    await leaveAndReturn(page, { away: 7500, dropConnection: false });
    await page.waitForTimeout(2000);
    expectUntouched(await frames(page));
  });

  // The browser usually says that the network went away, but not always, and it says nothing when
  // only the connection died. The status may not depend on being told.
  for (const announced of [true, false])
    test(`stops showing an old status as current when the connection stays down (announced: ${announced})`, async ({
      page,
    }) => {
      if (!announced) await muteNetworkEvents(page);
      await openSermons(page);
      await leaveAndReturn(page, { reconnect: 0 });
      await page.context().setOffline(true);
      if (announced) await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      try {
        await expect(page.getByText(CHECKING).first()).toBeVisible({ timeout: 20_000 });
        expect((await frames(page)).at(-1)!.rows.length).toBeGreaterThan(1);
      } finally {
        await page.context().setOffline(false);
      }
      await expect(page.getByText(CHECKING)).toHaveCount(0);
    });

  for (const dropConnection of [false, true])
    test(`keeps the Series list (connection dropped: ${dropConnection})`, async ({ page }) => {
      await page.goto('/admin/series');
      await expect(page.locator('article img').first()).toBeVisible();
      await page.waitForTimeout(800);
      await restartFrames(page);
      await leaveAndReturn(page, { dropConnection });
      await page.waitForTimeout(2000);
      expectUntouched(await frames(page));
    });
});

test.describe('loading', () => {
  test('Sermons has one placeholder state in the same place as its rows', async ({ page }) => {
    await openSermons(page);
    await page.reload();
    await expect(page.getByText('List publishing needs review').first()).toBeVisible();
    await page.waitForTimeout(800);
    // Soft, so a failure here does not hide a layout shift below.
    expect.soft(await emptyGaps(page), 'the list was empty while loading').toEqual([]);
    const recorded = await frames(page);
    expectOneLoadingState(recorded);
    // The status line is filled once: no placeholder text first, no resizing after.
    expect(recorded.flatMap(({ rows }) => rows).filter(({ status }) => status.startsWith(CHECKING))).toEqual([]);
  });

  test('Series has one placeholder state in the same place as its rows', async ({ page }) => {
    await page.goto('/admin/series');
    await expect(page.locator('article img').first()).toBeVisible();
    await page.waitForTimeout(800);
    expect.soft(await emptyGaps(page), 'the list was empty while loading').toEqual([]);
    expectOneLoadingState(await frames(page));
  });

  test('the page uses one background from the first frame', async ({ page }) => {
    await openSermons(page);
    await page.reload();
    await expect(page.locator('[data-sermon-id] img').first()).toBeVisible();
    expect(new Set((await frames(page)).map(({ background }) => background)).size).toBe(1);
  });
});

test.describe('phone rows stay compact through every status', () => {
  test.skip(
    ({ isMobile, colorScheme }) => !isMobile || colorScheme !== 'dark',
    'Only phones reserve a status line, and the theme does not change sizes'
  );
  const running = (...ids: string[]) => ids.map((id) => ({ id, label: id, state: 'running' }));
  const destinations = ['subsplash', 'soundcloud'].map((destination) => ({ destination, state: 'running' }));
  const providers = running('subsplash-media', 'soundcloud-track');
  const shared: Array<[text: string, job: Record<string, unknown>]> = [
    ['Normalizing volume', { kind: 'audio.process', state: 'running', steps: running('Normalizing volume') }],
    ['Deleting sermon…', { kind: 'sermon.delete', state: 'running' }],
    ['Deletion needs review', { kind: 'sermon.delete', state: 'needs_attention' }],
  ];
  const publishing: typeof shared = [
    ['Publishing queued', { state: 'queued' }],
    ['Publishing to Subsplash and SoundCloud…', { state: 'running', steps: providers, destinations }],
    ['Publishing to lists…', { state: 'running', steps: running('lists') }],
    ['Waiting for a shared list…', { state: 'retrying', error: { code: 'PUBLISHING_LIST_RESOURCE_BUSY' } }],
    ['List publishing needs review', { state: 'needs_attention', steps: [{ id: 'lists', state: 'waiting' }] }],
    [
      'Unpublishing from Subsplash and SoundCloud…',
      { kind: 'sermon.unpublish', state: 'running', steps: providers, destinations },
    ],
  ];
  const cases = [
    { account: 'admin', sermon: sermons[2], height: 82, states: [...publishing, ...shared] },
    { account: 'publisher', sermon: sermons[5], height: 82, states: [...publishing, ...shared] },
    { account: 'uploader', sermon: sermons[29], height: 72, states: shared },
  ] as const;

  for (const { account, sermon, height, states } of cases)
    test.describe(account, () => {
      test.use({ account });
      for (const [width, text] of [
        [393, 16],
        [320, 16],
        [390, 32],
        [320, 32],
      ])
        test(`at ${width}px with ${text}px text`, async ({ page }) => {
          const { db } = admin();
          const target = db.doc(`sermons/${sermon.id}`);
          const live = db.doc('durableJobs/continuity-status');
          await page.setViewportSize({ width, height: 700 });
          await page.goto('/admin/sermons');
          await page.evaluate((size) => (document.documentElement.style.fontSize = `${size}px`), text);
          const row = page.locator(`[data-sermon-id="${sermon.id}"]`);
          await expect(row.getByRole('button', { name: 'Play sermon' })).toBeVisible();
          await expect(row.getByRole('status')).toHaveCount(0);
          await restartFrames(page);
          const cutOff = () =>
            row.evaluate((card, normal) => {
              const box = card.getBoundingClientRect();
              // "SC" and the list count are repeated nowhere else on a row without a status. At
              // normal text sizes the narrowest phones may shorten the longer labels; large text
              // shows every one in full. A series name can be read on its page.
              const label = (element: Element) => {
                const chip = element.closest('.MuiChip-root');
                if (!chip || chip.querySelector('.MuiChip-avatar')) return false;
                return !normal || /^(SC|\d+\/\d+)$/.test(element.textContent ?? '');
              };
              return [...card.querySelectorAll('*')]
                .filter((element) => !element.children.length && element.textContent)
                .filter((element) => {
                  const { top, bottom, left, right } = element.getBoundingClientRect();
                  return (
                    top < box.top ||
                    bottom > box.bottom ||
                    left < box.left ||
                    right > box.right ||
                    // Shortened with an ellipsis.
                    (Boolean(element.closest('[role=status]') || label(element)) &&
                      element.scrollWidth > element.clientWidth)
                  );
                })
                .map(({ textContent }) => textContent);
            }, text === 16);
          // The artwork is a whole square that fills its row, or is centered in one that grew.
          const artwork = () =>
            row.evaluate((card, rowHeight) => {
              const outer = card.getBoundingClientRect();
              const cover = card.querySelector('img')!.getBoundingClientRect();
              const above = cover.top - outer.top - 1;
              const below = outer.bottom - 1 - cover.bottom;
              return {
                square: Math.abs(cover.width - cover.height) < 0.5,
                centered: Math.abs(above - below) < 1,
                gap: outer.height > rowHeight + 0.5 ? 0 : Math.round(above + below),
              };
            }, height);
          const whole = { square: true, centered: true, gap: 0 };
          // A card off screen is not laid out.
          await row.scrollIntoViewIfNeeded();
          expect(await artwork(), 'artwork without a status').toEqual(whole);
          // No status line repeats the labels here.
          expect(await cutOff(), 'cut off without a status').toEqual([]);
          try {
            for (const [index, [label, values]] of states.entries()) {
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
              // The series tag comes and goes too.
              await target.update({
                seriesId: index % 2 ? null : seriesIds[0],
                seriesName: index % 2 ? null : 'Continuity Series 1',
              });
              await expect(row).toContainText(label);
              // An uploader's row shows a deletion in place of the speaker and the tag.
              const replaced = account === 'uploader' && values.kind === 'sermon.delete';
              await expect(row.getByText('Continuity Series 1')).toHaveCount(index % 2 || replaced ? 0 : 1);
              expect(await cutOff(), `cut off while "${label}"`).toEqual([]);
              expect(await artwork(), `artwork while "${label}"`).toEqual(whole);
            }
          } finally {
            await live.delete();
            await target.update({ seriesId: null, seriesName: null });
          }
          await expect(row.getByRole('status')).toHaveCount(0);
          const heights = (await frames(page))
            .flatMap(({ rows }) => rows)
            .filter(({ id }) => id === sermon.id)
            .map((shownRow) => shownRow.height);
          // Ordinary text at an ordinary size takes one height. Where a status needs a second
          // line its own row grows, and nothing else about the row changes.
          if (width === 393 && text === 16) expect([...new Set(heights)]).toEqual([height]);
          else if (text === 16) {
            expect(Math.min(...heights)).toBe(height);
            expect(Math.max(...heights)).toBeLessThanOrEqual(height + 16);
          }
        });
    });
});

test('a finished publishing job refreshes the open series in place', async ({ page }) => {
  const [id] = seriesIds;
  const live = admin().db.doc('durableJobs/continuity-live');
  await live.set(
    job('continuity-live', {
      kind: 'series.publish',
      entity: { type: 'series', id, label: 'Series' },
      state: 'running',
      createdAt: Date.now(),
    })
  );
  try {
    await page.goto(`/admin/series/${id}`);
    await expect(page.locator('[data-sermon-id], main li').first()).toBeVisible();
    await page.waitForTimeout(1500);
    await restartFrames(page);
    await live.update({ state: 'succeeded', revision: 2, finishedAt: Date.now() });
    await page.waitForTimeout(2500);
    const recorded = await frames(page);
    expect(recorded.filter(({ spinner, skeletons }) => spinner || skeletons.length)).toEqual([]);
  } finally {
    await live.delete();
  }
});

test('a finished job keeps an order that has not been saved', async ({ page }) => {
  const [, id] = seriesIds;
  const finished = admin().db.doc('durableJobs/continuity-reorder');
  await page.goto(`/admin/series/${id}`);
  const [first, second, third] = [...seriesSermons].reverse().map(titleOf);
  await expect.poll(() => seriesOrder(page)).toEqual([first, second, third]);
  await moveFirstRowDown(page);
  await expect.poll(() => seriesOrder(page)).toEqual([second, first, third]);
  await finished.set(
    job('continuity-reorder', {
      kind: 'series.publish',
      entity: { type: 'series', id, label: 'Series' },
      state: 'succeeded',
      createdAt: Date.now(),
      finishedAt: Date.now(),
    })
  );
  try {
    await page.waitForTimeout(2000);
    expect(await seriesOrder(page)).toEqual([second, first, third]);
    await expect(page.getByRole('button', { name: 'Save Order' })).toBeVisible();
  } finally {
    await finished.delete();
  }
});

test.describe('losing access clears the list at once', () => {
  const privateIds = sermons
    .filter(({ uploaderId }) => uploaderId !== accounts.publisher.uid)
    .map(({ id }) => id as string);

  for (const offline of [false, true])
    test(`signing out${offline ? ' while offline' : ''}`, async ({ page }) => {
      await openSermons(page);
      const stored = await session('admin');
      if (offline) await page.context().setOffline(true);
      await restartFrames(page);
      // As when the account signs out in another tab.
      await page.evaluate((key) => {
        const oldValue = localStorage.getItem(key);
        localStorage.removeItem(key);
        window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: null, storageArea: localStorage }));
      }, stored.name);
      await expect(page.locator('[data-sermon-id]')).toHaveCount(0, { timeout: 5000 });
      await page.waitForTimeout(1000);
      const recorded = await frames(page);
      const cleared = recorded.findIndex(({ rows }) => !rows.length);
      expect(recorded.slice(cleared).flatMap(({ rows }) => rows)).toEqual([]);
      expect(recorded.filter(({ path, rows }) => path !== '/admin/sermons' && rows.length)).toEqual([]);
    });

  test('switching to a different account', async ({ page }) => {
    await openSermons(page);
    const next = await session('publisher');
    await restartFrames(page);
    await page.evaluate(({ name: key, value: newValue }) => {
      const oldValue = localStorage.getItem(key);
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage }));
    }, next);
    await expect(page.locator(`[data-sermon-id="${sermons[0].id}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-sermon-id="${sermons[1].id}"]`)).toBeVisible();
    const recorded = await frames(page);
    const [{ account }] = recorded;
    expect(account).toMatch(/^(AA)+$/);
    const after = recorded.filter((frame) => frame.account !== account);
    expect(after.length).toBeGreaterThan(0);
    expect(after.flatMap(({ rows }) => rows).filter(({ id }) => privateIds.includes(id))).toEqual([]);
  });

  test('losing the role', async ({ page }) => {
    const { auth } = admin();
    const { uid, role } = accounts.admin;
    await openSermons(page);
    await auth.setCustomUserClaims(uid, { role: 'user' });
    try {
      await leaveAndReturn(page, { dropConnection: false });
      await expect(page.locator('[data-sermon-id]')).toHaveCount(0);
    } finally {
      await auth.setCustomUserClaims(uid, { role });
    }
  });

  test('search access refused', async ({ page, search }) => {
    search.keyLifetime = 7000;
    await openSermons(page);
    search.denied = true;
    await leaveAndReturn(page, { away: 7500, dropConnection: false });
    await expect(page.locator('[data-sermon-id]')).toHaveCount(0);
    await expect(page.getByText('Search unavailable')).toBeVisible();
  });
});
