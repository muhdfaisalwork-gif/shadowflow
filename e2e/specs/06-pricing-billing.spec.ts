import { test, expect } from '@playwright/test';
import { PricingPage } from '../pages/PricingPage';
import { SettingsPage } from '../pages/SettingsPage';
import { createTestUser, authenticatePage } from '../fixtures/auth';

test.describe('Pricing & Kelviq Billing Flows (Safe — Never Completes Live Payment)', () => {
  test('toggles monthly vs annual pricing and removes all Paddle wording', async ({ page }) => {
    const pricing = new PricingPage(page);
    await pricing.goto();

    await expect(page.getByText('$15', { exact: true })).toBeVisible();
    await expect(page.getByText('$39', { exact: true })).toBeVisible();

    await pricing.monthlyButton.click();
    await expect(page.getByText('$19', { exact: true })).toBeVisible();
    await expect(page.getByText('$49', { exact: true })).toBeVisible();

    for (const legalPath of ['/pricing', '/terms', '/refund-policy']) {
      await page.goto(legalPath);
      const bodyText = (await page.locator('body').innerText()).toLowerCase();
      expect(bodyText, `Unexpected Paddle reference on ${legalPath}`).not.toContain('paddle');
    }
  });

  test('unauthenticated upgrade click routes to /login', async ({ page }) => {
    const pricing = new PricingPage(page);
    await pricing.goto();

    await pricing.subscribeProButton.click();
    await expect(page).toHaveURL(/\/login/);
  });

  test('authenticated upgrade click sends shadowflow-pro to /api/kelviq/checkout and stops before payment', async ({
    page,
    request,
  }) => {
    const user = await createTestUser(request, { emailPrefix: 'e2e_billing' });
    await authenticatePage(page, user);

    let capturedPayload: Record<string, unknown> | null = null;
    await page.route('**/api/kelviq/checkout', async (route) => {
      capturedPayload = JSON.parse(route.request().postData() || '{}') as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          checkoutSessionId: 'cs_e2e_mocked',
          checkoutUrl: 'https://www.kelviq.com/checkout/cs_e2e_mocked/',
        }),
      });
    });

    // Block leaving localhost so we assert the exact checkout redirect URL without hitting external checkout
    await page.route('https://www.kelviq.com/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Kelviq Checkout Reached</h1>' });
    });

    const pricing = new PricingPage(page);
    await pricing.goto();
    await pricing.subscribeProButton.click();

    await expect(page).toHaveURL(/https:\/\/www\.kelviq\.com\/checkout\/cs_e2e_mocked\//);
    expect(capturedPayload?.planIdentifier).toBe('shadowflow-pro');
    expect(capturedPayload?.chargePeriod).toBe('YEARLY');
  });

  test('Settings Manage Billing handles missing Kelviq customer cleanly (no 500)', async ({ page, request }) => {
    const user = await createTestUser(request, { emailPrefix: 'e2e_portal' });
    await authenticatePage(page, user);

    await page.route('**/api/kelviq/portal', async (route) => {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'No Kelviq billing profile with an email exists for your account yet.',
        }),
      });
    });

    const settings = new SettingsPage(page);
    await settings.goto();
    await expect(settings.heading).toBeVisible();
    await settings.manageBillingButton.click();
    await expect(page.getByText(/Billing Portal Unavailable/i)).toBeVisible();
  });
});
