import { createHash } from 'node:crypto';
import type { Page } from '@playwright/test';
import { Timestamp } from 'firebase-admin/firestore';
import { expect, openSermons, session, test } from './fixture';
import { accounts, admin, sermons } from './seed';

const WEBP =
  'UklGRkoAAABXRUJQVlA4ID4AAADQAwCdASpAACQAPm02mEkkIqKhIqgAgA2JZwB2APwAAC//NPhCRYAA/ueL///maJjmP2r///ILlhdcRgAAAA==';
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><path fill="#3a6" d="M0 0h900v900H0z"/></svg>';
/** What an <img> really shows, once the browser has decoded it. */
const shownBy = (element?: Element | null) => {
  const { complete, naturalWidth, currentSrc } = (element ?? {}) as HTMLImageElement;
  if (!complete || !naturalWidth) return 'nothing';
  if (currentSrc.startsWith('data:')) return 'preview';
  return currentSrc.includes('image-variants') ? 'copy' : 'original';
};
const link = (path: string) =>
  `https://firebasestorage.googleapis.com/v0/b/urm-app-images/o/${encodeURIComponent(path)}?alt=media&token=synthetic`;
const privateLink = (name: string) => link(`durable-image-sources/uid/${name}/source`);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const image = (name: string, downloadLink: string) => ({
  id: hash(name),
  size: 'original',
  type: 'wide',
  width: 1920,
  height: 1080,
  name,
  dateAddedMillis: 1700000000000,
  downloadLink,
  ...(downloadLink.includes('durable') ? { cardPreview: true } : {}),
});
const covers = {
  copied: image('copied', link('speaker-images/copied.png')),
  missing: image('missing', link('speaker-images/missing.png')),
  previewed: image('previewed', privateLink('previewed')),
  stale: image('stale', privateLink('stale')),
  broken: image('broken', privateLink('broken')),
};
type Cover = keyof typeof covers;
const names = Object.keys(covers) as Cover[];
const db = () => admin().db;
const preview = (cover: { id: string }) => db().doc(`images/${cover.id}/previews/card`);
const series = (name: Cover) => db().doc(`series/artwork-${name}`);

/** Every image request the page makes to Google Storage, answered here. */
async function requests(page: Page) {
  const seen: string[] = [];
  await page.context().route('https://firebasestorage.googleapis.com/**', async (route) => {
    const url = decodeURIComponent(new URL(route.request().url()).pathname);
    seen.push(url);
    const copy = url.includes('image-variants/');
    if (copy && url.includes(covers.missing.id)) return route.fulfill({ status: 404, body: '{}' });
    return route.fulfill({ contentType: 'image/svg+xml', body: svg });
  });
  return seen;
}
const pictures = async (page: Page) => {
  const shown: Record<string, string> = {};
  for (const name of names) {
    const cover = page.locator('article', { hasText: `Artwork ${name}` }).locator('img');
    // Covers below the screen load when they are near it.
    await cover.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => undefined);
    shown[name] = await cover.evaluate(shownBy, undefined, { timeout: 1000 }).catch(() => 'nothing');
  }
  return shown;
};
const copiesOf = (seen: string[], name: Cover) => seen.filter((url) => url.includes(`/v1/${covers[name].id}/`));
const privateOriginals = (seen: string[]) => seen.filter((url) => url.includes('durable-image-sources'));

test.beforeAll(async () => {
  for (const [index, name] of names.entries()) {
    const cover = covers[name];
    await db().doc(`images/${cover.id}`).set(cover);
    await series(name).set({
      id: `artwork-${name}`,
      name: `Artwork ${name}`,
      images: [cover],
      itemCount: 1,
      status: 'draft',
      ownerId: accounts.admin.uid,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.fromMillis(Date.now() + 1000 - index),
    });
  }
  const webp = Buffer.from(WEBP, 'base64');
  await preview(covers.previewed).set({ fingerprint: hash(covers.previewed.downloadLink), webp });
  // Made from another file, so it is not this picture.
  await preview(covers.stale).set({ fingerprint: hash(privateLink('earlier')), webp });
  await preview(covers.broken).set({ fingerprint: hash(covers.broken.downloadLink), webp: Buffer.from('damaged') });
});
test.afterAll(async () => {
  for (const name of names) {
    await series(name).delete();
    await preview(covers[name]).delete();
    await db().doc(`images/${covers[name].id}`).delete();
  }
});

test('each cover shows its smallest right picture, and a missing copy is asked for once', async ({ page }) => {
  const seen = await requests(page);
  const expected = {
    copied: 'copy',
    missing: 'original',
    previewed: 'preview',
    stale: 'original',
    broken: 'original',
  };
  await page.goto('/admin/series');
  await expect.poll(() => pictures(page)).toMatchObject(expected);
  expect(copiesOf(seen, 'missing')).toHaveLength(1);
  expect(seen.filter((url) => url.includes('copied.png'))).toEqual([]);
  expect(seen.filter((url) => url.includes('/previewed/'))).toEqual([]);

  // Coming back and reloading use the original at once.
  await page.reload();
  await expect.poll(() => pictures(page)).toMatchObject(expected);
  await page.waitForTimeout(500);
  expect(copiesOf(seen, 'missing')).toHaveLength(1);
});

test('a private cover on an open page follows its picture and its reader', async ({ page }) => {
  // The publisher keeps this sermon after the account changes, so its card stays mounted or returns.
  const target = sermons[1];
  const record = db().doc(`sermons/${target.id}`);
  const before = (await record.get()).get('images');
  const seen = await requests(page);
  const shown = page.locator(`[data-sermon-id="${target.id}"] img`).first();
  const picture = () => shown.evaluate(shownBy, undefined, { timeout: 1000 }).catch(() => 'nothing');
  const saved = (await preview(covers.previewed).get()).data()!;
  await record.update({ images: [{ ...covers.previewed, type: 'square' }] });
  try {
    await openSermons(page);
    await expect.poll(picture).toBe('preview');
    expect(privateOriginals(seen)).toEqual([]);

    // Another picture never appears as the earlier one, not even for a frame.
    await page.evaluate((id) => {
      const seen = new Set<string>();
      Object.assign(window, { __covers: seen });
      const look = () => {
        const row = document.querySelector(`[data-sermon-id="${id}"]`);
        const src = row?.querySelector('img')?.src ?? '';
        if (row) seen.add(`${/Second picture/.test(row.textContent!)} ${src.startsWith('data:')}`);
        requestAnimationFrame(look);
      };
      look();
    }, target.id);
    await record.update({ title: 'Second picture', images: [{ ...covers.stale, type: 'square' }] });
    await expect.poll(picture).toBe('original');
    const combinations = await page.evaluate(() => [...(window as unknown as { __covers: Set<string> }).__covers]);
    expect(combinations).toContain('false true');
    expect(combinations).not.toContain('true true');
    await record.update({ title: target.title, images: [{ ...covers.previewed, type: 'square' }] });
    await expect.poll(picture).toBe('preview');

    // The next account reads for itself: this preview is gone, so it must not see the last reader's.
    await preview(covers.previewed).delete();
    const next = await session('publisher');
    await page.evaluate(({ name: key, value: newValue }) => {
      const oldValue = localStorage.getItem(key);
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage }));
    }, next);
    await expect(page.locator(`[data-sermon-id="${sermons[0].id}"]`)).toHaveCount(0);
    await expect.poll(picture).toBe('original');

    // Signing out asks for no private original.
    seen.length = 0;
    await page.evaluate((key) => {
      const oldValue = localStorage.getItem(key);
      localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: null, storageArea: localStorage }));
    }, next.name);
    await expect(page.locator('[data-sermon-id]')).toHaveCount(0);
    await page.waitForTimeout(1000);
    expect(privateOriginals(seen)).toEqual([]);
  } finally {
    await preview(covers.previewed).set(saved);
    await record.update({ title: target.title, images: before });
  }
});
