import { createMediaTest, expect } from './helpers/mediaTest';
import { installMediaProviderStatusFixture } from './helpers/providerStatusFixture';
import { getAdminDb, seedPlayableSermon, type SeededPlayableSermon } from './helpers/seedPlayableSermon';

const title = "God's Grace and the Miracle of Zechariah: A Reflection on Prayer, Patience and Thanksgiving";
const dialogTest = createMediaTest<SeededPlayableSermon>(async (page, usePrepared) => {
  await installMediaProviderStatusFixture(page, 'live');
  const seeded = await seedPlayableSermon();
  try {
    await getAdminDb().collection('sermons').doc(seeded.id).update({ title, numberOfLists: 1 });
    await usePrepared({ callbackPath: '/admin/sermons', data: seeded });
  } finally {
    await seeded.cleanup();
  }
});

dialogTest(
  'the publishing dialog can always be closed on a phone, however long the title',
  async ({ authenticatedMedia: { page } }) => {
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 640 });
      for (const textSize of ['100%', '200%']) {
        await page.evaluate((size) => (document.documentElement.style.fontSize = size), textSize);
        await page.getByRole('button', { name: /^Published to .*lists?$/ }).click();
        const dialog = page.getByRole('dialog', { name: `Publish Sermon ${title}`, exact: true });
        await expect(dialog).toBeVisible();
        const close = dialog.getByRole('button', { name: 'Close', exact: true });
        await expect(close).toBeInViewport({ ratio: 1 });
        const [paper, button, text] = await Promise.all(
          [dialog, close, dialog.getByText(title, { exact: true })].map(async (part) => (await part.boundingBox())!)
        );
        expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(44);
        expect(button.x + button.width).toBeLessThanOrEqual(paper.x + paper.width);
        // The title wraps inside the dialog and leaves room for the publishing options.
        expect(text.x + text.width).toBeLessThanOrEqual(paper.x + paper.width);
        expect(text.width).toBeGreaterThanOrEqual(paper.width * 0.6);
        expect(text.height).toBeLessThanOrEqual(paper.height / 2);
        await close.click();
        await expect(dialog).toBeHidden();
      }
    }
  }
);
