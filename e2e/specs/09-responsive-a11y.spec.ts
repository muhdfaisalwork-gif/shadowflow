import { test, expect } from '@playwright/test';

const KEY_PAGES = ['/', '/pricing', '/login', '/blog'];

test.describe('Responsive Layout & Accessibility', () => {
  for (const width of [375, 768, 1440]) {
    test(`has zero horizontal overflow at ${width}px width across key pages`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      for (const route of KEY_PAGES) {
        await page.goto(route, { waitUntil: 'domcontentloaded' });
        await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth
        );
        expect(overflow, `Horizontal overflow of ${overflow}px on ${route} at ${width}px`).toBeLessThanOrEqual(2);
      }
    });
  }

  test('mobile menu toggles cleanly and keyboard Tab navigates /login form', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/');
    const menuBtn = page.getByRole('button', { name: /Open mobile menu/i });
    await expect(menuBtn).toBeVisible();
    await menuBtn.click();
    await expect(page.getByRole('link', { name: /Sign In/i }).last()).toBeVisible();

    // Keyboard navigation on /login
    await page.goto('/login');
    const emailInput = page.getByPlaceholder('you@example.com');
    await emailInput.focus();
    await expect(emailInput).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByPlaceholder('••••••••')).toBeFocused();
  });
});
