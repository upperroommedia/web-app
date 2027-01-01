import type { Page } from '@playwright/test';
import {
  askedAgain,
  expect,
  leaveAndReturn,
  loseAnswers,
  loseNext,
  loss,
  openSermons,
  passTime,
  setHidden,
  test,
} from './fixture';
import { type Frame, frames, listHistory, restartFrames, shown } from './frames';

// The server answered, but the answer to one live query got lost while the connection was replaced.
// The list needs every one of them, and nobody would ask again until a reload.
test.skip(
  ({ browserName, colorScheme }) => colorScheme !== (browserName === 'webkit' ? 'dark' : 'light'),
  'One phone and one desktop engine'
);
test.skip(({ isMobile, browserName }) => browserName === 'webkit' && !isMobile, 'One phone and one desktop engine');

const LOSE_ALL = 1000;
const rows = (page: Page) => page.locator('main [data-sermon-id]');
const counted = (page: Page) => page.getByText(/^\d+ results found$/);

for (const [name, field] of [
  ['pending uploads', 'searchPending'],
  ['all jobs', 'durableJobs'],
] as const)
  test(`asks again for ${name}, without touching the list`, async ({ page }) => {
    await loseAnswers(page, field);
    await openSermons(page);
    await page.evaluate(() => window.scrollTo(0, 300));
    await restartFrames(page);
    const top = await page.evaluate(() => window.scrollY);
    // Firestore can ask more than once while it reconnects.
    await loseNext(page, LOSE_ALL);
    await leaveAndReturn(page, { reconnect: 3000 });
    await expect.poll(async () => (await loss(page)).lost.length).toBeGreaterThan(0);
    await page.waitForTimeout(3000);
    await loseNext(page, 0);
    const reconnected = await loss(page);
    // Longer than rows may stay unconfirmed.
    await page.waitForTimeout(35_000);
    await expect(counted(page)).toBeVisible();
    // Only what was lost is asked again, and only once.
    expect(await loss(page)).toMatchObject(askedAgain(reconnected));

    const [before, ...after] = await frames(page);
    expect(before.rows.length).toBeGreaterThan(1);
    // A status that is not confirmed within ten seconds says so, until it is. Nothing else may change.
    const settled = (frame: Frame) => ({
      ...frame,
      rows: frame.rows.map((row, index) =>
        row.status === 'Checking publishing status…' ? { ...row, status: before.rows[index]?.status } : row
      ),
    });
    expect(shown(after.at(-1)!)).toEqual(shown(before));
    for (const frame of after) {
      expect(shown(settled(frame)), `rows changed at ${frame.at} ms`).toEqual(shown(before));
      expect(frame.skeletons, `placeholders appeared at ${frame.at} ms`).toEqual([]);
    }
    const { changes, emptyAfterFirstRow } = await listHistory(page);
    expect(emptyAfterFirstRow).toEqual([]);
    expect(changes.slice(changes.findIndex((change) => change.rows)).filter((change) => !change.rows)).toEqual([]);
    expect(await page.evaluate(() => window.scrollY)).toBe(top);
  });

test('asks again when the first answer got lost', async ({ page }) => {
  await loseAnswers(page, 'searchPending', 1);
  await page.goto('/admin/sermons');
  await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
  await expect(counted(page)).toBeVisible();
  expect(await loss(page)).toMatchObject({ times: 0, asked: { [(await loss(page)).lost[0]]: 2 } });
});

test('does so once, and then leaves it to the person', async ({ page }) => {
  await loseAnswers(page, 'searchPending');
  await page.clock.install();
  await openSermons(page);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await loseNext(page, LOSE_ALL);
  await page.context().setOffline(true);
  await passTime(page, 5);
  await page.context().setOffline(false);
  await expect
    .poll(async () => {
      await passTime(page, 1);
      return (await loss(page)).lost.length;
    })
    .toBeGreaterThan(0);
  const reconnected = await loss(page);
  await passTime(page, 90);
  await expect(rows(page)).toHaveCount(0);
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  const stuck = await loss(page);
  expect(stuck).toMatchObject(askedAgain(reconnected));

  await loseNext(page, 0);
  for (let press = 0; press < 5; press++) await retry.click();
  await passTime(page, 20, async () => (await rows(page).count()) > 0);
  await page.clock.resume();
  await expect(rows(page).first()).toBeVisible();
  await expect(counted(page)).toBeVisible();
  expect((await loss(page)).asked).toEqual(askedAgain(stuck).asked);
});

test('a device that wakes up, with all overdue timers at once', async ({ page, search }) => {
  // The key is dated in real time, which the page's clock will be well ahead of.
  search.keyLifetime = 24 * 3_600_000;
  await loseAnswers(page, 'searchPending');
  await page.clock.install();
  await openSermons(page);
  await setHidden(page, true);
  await page.context().setOffline(true);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.context().setOffline(false);
  await loseNext(page, LOSE_ALL);
  // Everything that was due in half an hour runs now, before the page hears that it is back.
  await page.clock.fastForward(30 * 60_000);
  await setHidden(page, false);
  await passTime(page, 8);
  expect((await loss(page)).lost.length).toBeGreaterThan(0);
  await loseNext(page, 0);
  // Firestore reports through timers, and a paused clock can run those out of order.
  await page.clock.resume();
  // Longer than rows may stay unconfirmed.
  await page.waitForTimeout(35_000);
  await expect(counted(page)).toBeVisible();
  await expect(rows(page).first()).toBeVisible();
});
