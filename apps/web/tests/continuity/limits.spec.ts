import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Page, Request } from '@playwright/test';
import {
  expect,
  moveFirstRowDown,
  muteNetworkEvents,
  openSermons,
  seriesOrder,
  setHidden,
  test,
  titleOf,
} from './fixture';
import { emptyGaps, frames, restartFrames, rowChanges } from './frames';
import { type Account, accounts, admin, job, linkedSeriesId, PROJECT, seriesIds, seriesSermons, sermons } from './seed';

// What stays on screen must not outlive its meaning. One phone and one desktop engine are enough.
test.skip(
  ({ browserName, isMobile, colorScheme }) => browserName !== 'chromium' && !(isMobile && colorScheme === 'dark')
);

const deferred = () => {
  let release = () => {};
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { wait, release };
};
const isSearch = (request: Request) => /algolia/.test(request.url()) && request.method() === 'POST';
const finish = (id: string, kind: string, values: Record<string, unknown> = {}) =>
  admin()
    .db.doc('durableJobs/continuity-other-editor')
    .set(
      job('continuity-other-editor', {
        kind,
        entity: { type: 'series', id, label: 'Series' },
        requestedBy: accounts.publisher.uid,
        state: 'succeeded',
        createdAt: Date.now(),
        finishedAt: Date.now(),
        ...values,
      })
    );
/** What the server holds after another editor's change: `order` is shown top first. */
async function setSeries(id: string, order: string[]) {
  const { db } = admin();
  const items = db.collection(`series/${id}/seriesItems`);
  const batch = db.batch();
  for (const { id: old } of (await items.get()).docs) if (!order.includes(old)) batch.delete(items.doc(old));
  order.forEach((sermonId, index) =>
    batch.set(items.doc(sermonId), {
      position: order.length - index,
      addedAt: new Date(),
      publishedToSubsplash: id === linkedSeriesId,
      ...(id === linkedSeriesId ? { sermonSubsplashId: `media-${sermonId}` } : {}),
    })
  );
  await batch.commit();
}
const shownFirst = [...seriesSermons].reverse();

test.describe('an order that has not been saved', () => {
  const [a, b, c] = shownFirst;
  const added = sermons[6].id;
  for (const [name, id, latest, kept] of [
    ['reordered in Subsplash', linkedSeriesId, [c, a, b], [b, a, c]],
    ['given and losing rows', linkedSeriesId, [added, a, b], [added, b, a]],
    ['reordered without Subsplash', seriesIds[3], [c, a, b], [b, a, c]],
  ] as const)
    test(`cannot overwrite a series ${name} meanwhile`, async ({ page, remote }) => {
      try {
        await page.goto(`/admin/series/${id}`);
        await expect.poll(() => seriesOrder(page)).toEqual(shownFirst.map(titleOf));
        const save = page.getByRole('button', { name: 'Save Order' });
        await moveFirstRowDown(page);
        await expect.poll(() => seriesOrder(page)).toEqual([b, a, c].map(titleOf));
        await expect(save).toBeEnabled();

        await setSeries(id, [...latest]);
        remote.order = [...latest];
        await finish(id, 'series.reorder');
        await expect(page.getByText('This series changed while you were reordering it')).toBeVisible();
        expect(await seriesOrder(page), 'the draft disappeared').toEqual(kept.map(titleOf));
        await expect(save).toBeDisabled();

        await page.getByRole('button', { name: 'Load latest order' }).click();
        await expect.poll(() => seriesOrder(page)).toEqual(latest.map(titleOf));
        await expect(save).toHaveCount(0);

        // A new draft starts from the new order.
        await moveFirstRowDown(page);
        await save.click();
        await expect.poll(() => remote.submitted.length).toBe(1);
        const { input } = remote.submitted[0].payload;
        expect(input.expectedRemoteMembershipHash).toBe(id === linkedSeriesId ? remote.hash : undefined);
      } finally {
        await admin().db.doc('durableJobs/continuity-other-editor').delete();
        await setSeries(id, shownFirst);
      }
    });

  test('is saved against the order it was started from', async ({ page, remote }) => {
    await page.goto(`/admin/series/${linkedSeriesId}`);
    const started = remote.hash;
    await expect(page.getByRole('button', { name: 'Unpublish' }).first()).toBeEnabled();
    await moveFirstRowDown(page);
    remote.order = [c, b, a];
    await page.getByRole('button', { name: 'Save Order' }).click();
    await expect.poll(() => remote.submitted.length).toBe(1);
    expect(remote.submitted[0].payload.input.expectedRemoteMembershipHash).toBe(started);

    // Once confirmed it is no longer a draft, even if the server settled on another order.
    const own = admin().db.doc('durableJobs/continuity-own-order');
    try {
      await own.set(
        job('continuity-own-order', {
          kind: 'series.reorder',
          entity: { type: 'series', id: linkedSeriesId, label: 'Series' },
          requestedBy: accounts.admin.uid,
          state: 'succeeded',
          createdAt: Date.now(),
          finishedAt: Date.now(),
        })
      );
      await expect.poll(() => seriesOrder(page)).toEqual([c, b, a].map(titleOf));
      await expect(page.getByRole('button', { name: 'Save Order' })).toHaveCount(0);
      await expect(page.getByText('This series changed while')).toHaveCount(0);
    } finally {
      await own.delete();
    }
  });
});

test('rows keep their place but not their actions until Subsplash confirms them', async ({ page, remote }) => {
  const confirmation = deferred();
  const [first] = shownFirst;
  const recorded = admin().db.doc(`series/${linkedSeriesId}/seriesItems/${first}`);
  try {
    await page.goto(`/admin/series/${linkedSeriesId}`);
    const unpublish = page.getByRole('button', { name: 'Unpublish' }).first();
    await expect(unpublish).toBeEnabled();
    await finish(linkedSeriesId, 'series.publish', { state: 'running', finishedAt: null });
    await expect(unpublish).toBeDisabled();
    // Every frame, so a button that is only enabled for a moment still counts.
    await page.evaluate(() => {
      const enabled: string[] = [];
      Object.assign(window, { __enabled: enabled });
      const sample = () => {
        for (const button of document.querySelectorAll<HTMLButtonElement>('main button'))
          if (!button.disabled && /^(Unpublish|Publish)$/.test(button.textContent ?? ''))
            enabled.push(button.textContent!);
        requestAnimationFrame(sample);
      };
      sample();
    });
    remote.hold = confirmation.wait;
    await recorded.update({ publishedToSubsplash: false });
    await finish(linkedSeriesId, 'series.publish', { revision: 2 });
    // The recorded status is right at once, and the page says it is still checking.
    await expect(page.getByText('Not Published').locator('visible=true')).toHaveCount(1, { timeout: 1500 });
    await expect(page.getByText('Checking for changes…')).toBeVisible();
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => (window as unknown as { __enabled: string[] }).__enabled.length)).toBe(0);
    expect(await seriesOrder(page)).toEqual(shownFirst.map(titleOf));
    confirmation.release();
    await expect(unpublish).toBeEnabled();
    await expect(page.getByText('Checking for changes…')).toHaveCount(0);
  } finally {
    confirmation.release();
    await recorded.update({ publishedToSubsplash: true });
    await admin().db.doc('durableJobs/continuity-other-editor').delete();
  }
});

test.describe('a new search', () => {
  const rows = (page: Page) => page.locator('main [data-sermon-id]');
  const usable = (page: Page) => page.locator('main [data-sermon-id]:not([inert] *)');
  const changes: Array<[string, (page: Page) => Promise<unknown>]> = [
    ['query', (page) => page.getByRole('searchbox').first().fill('nothing yet')],
    ['page', (page) => page.getByRole('button', { name: 'Go to page 2' }).click()],
  ];
  for (const [name, change] of changes)
    test(`does not leave rows of the previous ${name}`, async ({ page, search }) => {
      const results = deferred();
      try {
        await openSermons(page);
        search.hold = results.wait;
        await change(page);
        await expect(usable(page), 'earlier rows kept their actions').toHaveCount(0, { timeout: 1000 });
        await expect(rows(page), 'earlier rows stayed').toHaveCount(0, { timeout: 2000 });
        results.release();
        await expect(usable(page).first()).toBeVisible();
      } finally {
        results.release();
      }
    });

  test('does not leave rows of the previous page when only Firestore cannot answer', async ({ page }) => {
    await openSermons(page);
    await page.context().route('**/google.firestore.v1.Firestore/**', (route) => route.abort());
    await page.getByRole('button', { name: 'Go to page 2' }).click();
    await expect(usable(page), 'earlier rows kept their actions').toHaveCount(0, { timeout: 1000 });
    await expect(rows(page), 'earlier rows stayed').toHaveCount(0, { timeout: 2000 });
    await page.context().unroute('**/google.firestore.v1.Firestore/**');
    await expect(usable(page).first()).toBeVisible({ timeout: 30_000 });
  });

  test('is not answered by the previous one while search cannot reconnect', async ({ page, search }) => {
    search.keyLifetime = 5000;
    await openSermons(page);
    search.unreachable = true;
    await page.waitForTimeout(6000);
    await page.mouse.click(5, 5);
    await expect(page.getByText('Search could not reconnect.')).toContainText('The sermons below still update.');
    await page.getByRole('searchbox').first().fill('something else');
    await expect(rows(page)).toHaveCount(0, { timeout: 3000 });
    await expect(page.getByText('Search could not reconnect.')).not.toContainText('still update');
  });

  const lost: Array<[string, Account, Record<string, unknown> | null]> = [
    ['deleted', 'admin', null],
    ['given to someone else', 'publisher', { uploaderId: accounts.admin.uid }],
    ['left without an owner', 'publisher', { uploaderId: null }],
  ];
  for (const [name, account, change] of lost)
    test.describe(`as ${account}`, () => {
      test.use({ account });
      test(`does not bring back a row that was ${name}`, async ({ page, search }) => {
        const results = deferred();
        const target = sermons[3]; // The publisher's own.
        const targetRef = admin().db.doc(`sermons/${target.id}`);
        const original = (await targetRef.get()).data()!;
        const row = page.locator(`main [data-sermon-id="${target.id}"]`);
        try {
          await page.clock.install();
          await page.goto('/admin/sermons');
          await expect(row).toBeVisible();
          await page.waitForTimeout(800);
          search.hold = results.wait;
          // The earlier rows stay for a second. A slow machine must not use it up before the row is gone.
          await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
          const asked = page.waitForRequest(isSearch);
          await page.getByRole('searchbox').first().fill('homily');
          await page.clock.runFor(300); // The box waits a moment for more typing.
          await asked;
          await expect(row).toBeVisible();
          // The answer has other rows, so their documents are read again.
          search.removed.add(target.id);
          await (change ? targetRef.update(change) : targetRef.delete());
          await expect(async () => {
            await page.clock.runFor(5);
            await expect(row).toHaveCount(0, { timeout: 1 });
          }).toPass({ intervals: [100], timeout: 15_000 });
          expect(await rows(page).count(), 'the other earlier rows were still shown').toBeGreaterThan(1);
          await page.clock.resume();
          results.release();
          await expect(page.getByText(/^\d+ results found$/), 'the new answer arrived').toBeVisible();
          await page.waitForTimeout(2500);
          // It was listed once, left once and never came back, and no frame painted after that shows it.
          const changed = await rowChanges(page, target.id);
          expect(changed.map(({ present }) => present)).toEqual([true, false]);
          const [, { at: gone }] = changed;
          const later = (await frames(page)).filter(({ at }) => at > gone);
          expect(later.length).toBeGreaterThan(0);
          expect(later.filter((frame) => frame.rows.some(({ id }) => id === target.id))).toEqual([]);
        } finally {
          results.release();
          await targetRef.set(original);
        }
      });
    });

  test('does not blink when its results arrive promptly', async ({ page }) => {
    await openSermons(page);
    await restartFrames(page);
    const asked = page.waitForRequest(isSearch);
    await page.getByRole('searchbox').first().fill('homily');
    await asked;
    await page.waitForTimeout(1500);
    const recorded = await frames(page);
    expect(recorded.filter(({ skeletons }) => skeletons.length)).toEqual([]);
    expect(await emptyGaps(page)).toEqual([]);
  });
});

test.describe('rows that cannot be confirmed', () => {
  const rows = (page: Page) => page.locator('main [data-sermon-id]');
  const offline = (page: Page) => page.getByRole('heading', { name: 'You’re offline', exact: true });

  // At most a minute of viewing after the server last answered. The browser announces some losses;
  // the others take up to half of that minute to notice.
  for (const [name, announced] of [
    ['the network goes away', true],
    ['only the connection dies', false],
  ] as const)
    test(`are cleared within a minute when ${name}, and return with it`, async ({ page }) => {
      if (!announced) await muteNetworkEvents(page);
      await page.clock.install();
      await openSermons(page);
      // From here only `runFor` moves the page's clock. Real time would add to it, more on a slow machine.
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      await page.context().setOffline(true);
      if (announced) await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      try {
        await page.waitForTimeout(500);
        // An ordinary interruption does not take the list away.
        await page.clock.runFor(25_000);
        await expect(rows(page).first()).toBeVisible();
        if (announced) await expect(page.getByText('You’re offline. These sermons may be out of date.')).toBeVisible();
        // The rest of the minute, and two seconds for timers that count whole ones.
        await page.clock.runFor(37_000);
        await expect(offline(page)).toBeVisible();
        await expect(rows(page)).toHaveCount(0);
      } finally {
        await page.context().setOffline(false);
      }
      // A test machine without a network does not announce this.
      if (announced) await page.evaluate(() => window.dispatchEvent(new Event('online')));
      // Otherwise Firestore tries again by itself, at most a minute and a half after its last attempt.
      // One jump would also run out its timeouts before the real server could answer.
      for (let second = 0; !announced && second < 90 && !(await rows(page).count()); second++) {
        await page.clock.runFor(1000);
        await page.waitForTimeout(100);
      }
      await page.clock.resume();
      await expect(rows(page).first()).toBeVisible();
      await expect(offline(page)).toHaveCount(0);
    });

  test('do not outlive an old key on a device that returns offline', async ({ page }) => {
    await page.clock.install();
    await openSermons(page);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await setHidden(page, true);
    await page.context().setOffline(true);
    try {
      await page.clock.runFor(20 * 60_000);
      await setHidden(page, false);
      await page.clock.runFor(20_000);
      await expect(rows(page).first()).toBeVisible();
      // Leaving and returning again does not start the count again: 45 seconds of viewing are too many.
      await setHidden(page, true);
      await page.clock.runFor(60_000);
      await expect(rows(page).first()).toBeVisible();
      await setHidden(page, false);
      await page.clock.runFor(25_000);
      await expect(offline(page)).toBeVisible();
      await expect(rows(page)).toHaveCount(0);
    } finally {
      await page.context().setOffline(false);
    }
  });

  test('are cleared when nobody renews the key, and resume on request', async ({ page, search }) => {
    search.keyLifetime = 5000;
    // Some test machines have no network at all.
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'onLine', { get: () => true }));
    await page.clock.install();
    await openSermons(page);
    await page.clock.runFor(4 * 60_000);
    await expect(page.getByText('Search paused')).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    search.keyLifetime = 300_000;
    await page.getByRole('button', { name: 'Resume search' }).click();
    await expect(rows(page).first()).toBeVisible();
  });
});

test('the Series list recovers after its listener was refused', async ({ page }) => {
  const rules = await readFile(resolve(__dirname, '../../../../firestore.rules'), 'utf8');
  const apply = async (content: string) => {
    const response = await fetch(
      `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}:securityRules`,
      { method: 'PUT', body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content }] } }) }
    );
    expect(response.ok).toBe(true);
  };
  try {
    await apply(rules.replaceAll('match /series/', 'match /refusedSeries/'));
    await page.goto('/admin/series');
    await expect(page.getByText(/^Error: /)).toBeVisible();
  } finally {
    await apply(rules);
  }
  await setHidden(page, true);
  await setHidden(page, false);
  await expect(page.locator('main article')).toHaveCount(seriesIds.length);
  await expect(page.getByText(/^Error: /)).toHaveCount(0);
});
