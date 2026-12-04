import { test, expect } from '@playwright/test';
import { createTestUser, authenticatePage } from '../fixtures/auth';

test.describe('Security & Negative Controls', () => {
  test('enforces 401/403 contracts and no-store caching on Kelviq and Blog APIs', async ({ request }) => {
    const checkoutUnauth = await request.post('/api/kelviq/checkout', {
      data: { planIdentifier: 'shadowflow-pro', chargePeriod: 'MONTHLY' },
    });
    expect(checkoutUnauth.status()).toBe(401);
    expect(checkoutUnauth.headers()['cache-control'] || '').toContain('no-store');

    const portalUnauth = await request.post('/api/kelviq/portal');
    expect(portalUnauth.status()).toBe(401);
    expect(portalUnauth.headers()['cache-control'] || '').toContain('no-store');

    const webhookUnsigned = await request.post('/api/kelviq/webhooks', {
      data: { id: 'evt_unauth', type: 'checkout.completed' },
    });
    expect(webhookUnsigned.status()).toBe(403);

    const blogUnauth = await request.post('/api/blogs', {
      data: { slug: 'hacked', title: 'Hacked' },
    });
    expect(blogUnauth.status()).toBe(401);
  });

  test('blocks non-admin user from /api/admin/stats/summary and renders XSS display names inert', async ({
    page,
    request,
  }) => {
    const normalUser = await createTestUser(request, {
      emailPrefix: 'e2e_nonadmin',
      displayName: '<img src=x onerror="window.__profileXss=true">Audit',
    });

    const statsRes = await request.get('/api/admin/stats/summary', {
      headers: { Authorization: `Bearer ${normalUser.token}` },
    });
    expect(statsRes.status()).toBe(403);

    await authenticatePage(page, normalUser);
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { level: 1, name: /My Workflows/i })).toBeVisible();

    const executed = await page.evaluate(() =>
      Boolean((window as unknown as { __profileXss?: boolean }).__profileXss)
    );
    expect(executed).toBe(false);
  });
});
