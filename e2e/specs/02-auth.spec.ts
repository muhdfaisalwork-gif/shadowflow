import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { LoginPage } from '../pages/LoginPage';
import { SignupPage } from '../pages/SignupPage';
import { DashboardPage } from '../pages/DashboardPage';
import { createTestUser } from '../fixtures/auth';

test.describe('Authentication & Session Flows', () => {
  test('redirects unauthenticated users from protected routes to /login', async ({ page }) => {
    for (const protectedPath of ['/dashboard', '/settings', '/workflow/new']) {
      await page.goto(protectedPath);
      await expect(page).toHaveURL(/\/login/);
    }
  });

  test('validates mismatched passwords on signup and prevents duplicate email', async ({ page, request }) => {
    const octet3 = Math.floor(Math.random() * 250) + 1;
    const octet4 = Math.floor(Math.random() * 250) + 1;
    await page.route('**/api/auth/**', async (route) => {
      const headers = {
        ...route.request().headers(),
        'cf-connecting-ip': `10.251.${octet3}.${octet4}`,
      };
      await route.continue({ headers });
    });

    const signup = new SignupPage(page);
    await signup.goto();
    await expect(signup.heading).toBeVisible();

    const unique = crypto.randomUUID().slice(0, 8);
    const email = `e2e_mismatch_${unique}@example.com`;
    await signup.signup('Mismatch User', email, 'StrongPass123!', 'DifferentPass123!');
    await expect(page.getByText('Passwords do not match', { exact: true }).first()).toBeVisible();

    const existing = await createTestUser(request, { emailPrefix: 'e2e_dup' });
    await signup.signup('Duplicate User', existing.email, 'StrongPass123!');
    await expect(page.getByText(/already|exists|failed/i).first()).toBeVisible();
  });

  test('full human signup -> reload persistence -> sign out -> wrong password -> valid login', async ({ page }) => {
    const unique = crypto.randomUUID().slice(0, 8);
    const email = `e2e_human_${unique}@example.com`;
    const password = 'HumanAuditPass123!';
    const octet3 = Math.floor(Math.random() * 250) + 1;
    const octet4 = Math.floor(Math.random() * 250) + 1;

    await page.route('**/api/auth/**', async (route) => {
      const headers = {
        ...route.request().headers(),
        'cf-connecting-ip': `10.252.${octet3}.${octet4}`,
      };
      await route.continue({ headers });
    });

    const signup = new SignupPage(page);
    await signup.goto();
    await signup.signup(`Human ${unique}`, email, password);

    const dashboard = new DashboardPage(page);
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(dashboard.heading).toBeVisible();

    // Session survives page reload
    await page.reload();
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(dashboard.heading).toBeVisible();

    // Sign out via user menu (Dashboard header displays email local-part)
    await page.getByRole('button', { name: email.split('@')[0], exact: true }).click();
    await page.getByRole('menuitem', { name: /Sign out/i }).click();
    await expect(page).toHaveURL(/\/$/);

    // Wrong password shows error
    const login = new LoginPage(page);
    await login.goto();
    await login.login(email, 'WrongPassword999!');
    await expect(page.getByText(/invalid|incorrect|failed/i).first()).toBeVisible();

    // Correct password signs back in
    await login.login(email, password);
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(dashboard.heading).toBeVisible();
  });
});
