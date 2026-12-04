import { test, expect } from '@playwright/test';

const PROD_BASE = 'https://shadowflow.work';

test.describe('Production Read-Only Smoke Audit (https://shadowflow.work)', () => {
  for (const route of ['/', '/pricing', '/blog', '/terms', '/refund-policy']) {
    test(`production ${route} loads cleanly with 0 Paddle references and 0 runtime errors`, async ({ page }) => {
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const res = await page.goto(`${PROD_BASE}${route}`, { waitUntil: 'domcontentloaded' });
      expect(res?.status()).toBe(200);
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();

      const bodyText = (await page.locator('body').innerText()).toLowerCase();
      expect(bodyText).not.toContain('paddle');
      expect(pageErrors).toEqual([]);
    });
  }

  test('production API security and SEO contracts hold read-only', async ({ request }) => {
    const checkoutRes = await request.post(`${PROD_BASE}/api/kelviq/checkout`, {
      data: { planIdentifier: 'shadowflow-pro', chargePeriod: 'MONTHLY' },
    });
    expect(checkoutRes.status()).toBe(401);

    const portalRes = await request.post(`${PROD_BASE}/api/kelviq/portal`);
    expect(portalRes.status()).toBe(401);

    const webhookRes = await request.post(`${PROD_BASE}/api/kelviq/webhooks`, {
      data: { id: 'evt_readonly_probe', type: 'checkout.completed' },
    });
    expect(webhookRes.status()).toBe(403);

    const blogsRes = await request.get(`${PROD_BASE}/api/blogs`);
    expect(blogsRes.status()).toBe(200);
    expect((await blogsRes.text()).toLowerCase()).not.toContain('paddle');

    const llmsRes = await request.get(`${PROD_BASE}/llms.txt`);
    expect(llmsRes.status()).toBe(200);
    expect(await llmsRes.text()).toContain('Shadow');

    const sitemapRes = await request.get(`${PROD_BASE}/sitemap.xml`);
    expect(sitemapRes.status()).toBe(200);
    expect(await sitemapRes.text()).toContain('https://shadowflow.work');
  });
});
