import { expect, leaveAndReturn, openSermons, session, test } from './fixture';
import { emptyGaps, type Frame, frames, restartFrames, shown } from './frames';
import { accounts, admin, job, seriesIds, sermons } from './seed';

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
    await restartFrames(page);
    await leaveAndReturn(page);
    await page.waitForTimeout(2500);
    expectUntouched(await frames(page));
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

  test('stops showing an old status as current when the connection stays down', async ({ page }) => {
    await openSermons(page);
    await leaveAndReturn(page, { reconnect: 0 });
    await page.context().setOffline(true);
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
  // Each row renders its title for both layouts.
  const order = async () => [
    ...new Set(
      await page
        .locator('main')
        .getByText(/^Continuity Homily \d+$/)
        .allTextContents()
    ),
  ];
  await expect.poll(order).toEqual([sermons[2].title, sermons[1].title]);
  const handle = page.locator('main [aria-roledescription="sortable"]:visible').first();
  await handle.focus();
  for (const key of ['Space', 'ArrowDown', 'Space']) {
    await page.keyboard.press(key);
    await page.waitForTimeout(300);
  }
  await expect.poll(order).toEqual([sermons[1].title, sermons[2].title]);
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
    expect(await order()).toEqual([sermons[1].title, sermons[2].title]);
    await expect(page.getByRole('button', { name: 'Save Order' })).toBeVisible();
  } finally {
    await finished.delete();
  }
});

test.describe('losing access clears the list at once', () => {
  const privateIds = sermons
    .filter(({ uploaderId }) => uploaderId !== accounts.publisher.uid)
    .map(({ id }) => id as string);

  test('signing out', async ({ page }) => {
    await openSermons(page);
    const stored = await session('admin');
    await restartFrames(page);
    // As when the account signs out in another tab.
    await page.evaluate((key) => {
      const oldValue = localStorage.getItem(key);
      localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: null, storageArea: localStorage }));
    }, stored.name);
    await expect(page.locator('[data-sermon-id]')).toHaveCount(0);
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
