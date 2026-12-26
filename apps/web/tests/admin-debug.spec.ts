import { createMediaTest, expect } from './helpers/mediaTest';
import { seedPlayableSermon } from './helpers/seedPlayableSermon';

const test = createMediaTest<string>(async (_page, usePrepared) => {
  const sermon = await seedPlayableSermon();
  try {
    await usePrepared({ callbackPath: '/', data: sermon.id });
  } finally {
    await sermon.cleanup();
  }
});

test('admin debug tools require opt-in, survive reload and disappear on opt-out', async ({
  authenticatedMedia: { page, data: sermonId },
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const toggle = page.getByRole('switch', { name: 'Debug mode' });
  const activity = page.getByRole('link', { name: 'Activity', exact: true });
  const diagnostic = page.getByRole('link', { name: 'Check YouTube processing' });
  const history = page.getByRole('button', { name: 'Advanced activity', exact: true });
  await page.goto('/admin/sermons/' + sermonId);
  await expect(page.getByRole('link', { name: 'Advanced', exact: true })).toBeVisible();
  await expect(history).toHaveCount(0);
  await page.goto('/admin/advanced');
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await expect(activity).toHaveCount(0);
  await expect(diagnostic).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Users', exact: true })).toBeVisible();
  try {
    await toggle.click();
    await expect(activity).toBeVisible();
    await expect(diagnostic).toBeVisible();
    await page.reload();
    await expect(toggle).toBeChecked();
    await page.goto('/admin/sermons/' + sermonId);
    await expect(history).toBeVisible();
    await activity.click();
    await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toBeVisible();
    await page.goto('/admin/advanced');
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(activity).toHaveCount(0);
    await expect(diagnostic).toHaveCount(0);
    await page.goto('/admin/activity');
    await expect(page.getByText(/turn on debug mode/i)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toHaveCount(0);
  } finally {
    await page.goto('/admin/advanced');
    await expect(toggle).toBeEnabled();
    if (await toggle.isChecked()) await toggle.click();
    await expect(toggle).not.toBeChecked();
  }
});
