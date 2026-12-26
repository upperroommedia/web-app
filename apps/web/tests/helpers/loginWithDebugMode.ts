import { expect, type Page } from '@playwright/test';

/** Use the real preference for tests that exercise operator-only tools. */
export async function loginWithDebugMode(page: Page, target: string) {
  await page.goto('/login?callbackurl=%2Fadmin%2Fadvanced');
  await page.getByRole('button', { name: /Dev Login/i }).click();
  const toggle = page.getByRole('switch', { name: 'Debug mode' });
  await expect(toggle).toBeEnabled();
  if (!(await toggle.isChecked())) await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  await page.goto(target);
}
