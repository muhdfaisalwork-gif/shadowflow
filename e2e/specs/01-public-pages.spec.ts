import { test, expect } from '@playwright/test';

const PUBLIC_ROUTES = [
  '/',
  '/pricing',
  '/features',
  '/integrations',
  '/changelog',
  '/roadmap',
  '/seo-agent',
  '/blog',
  '/docs',
  '/api-reference',
  '/community',
  '/tutorials',
  '/about',
  '/careers',
  '/contact',
  '/partners',
  '/privacy',
  '/terms',
  '/refund-policy',
  '/refund',
  '/cookies',
  '/license',
  '/compare',
  '/compare/shadowflow-vs-zapier-vs-n8n',
  '/use-cases',
  '/use-cases/autonomous-social-media-agents',
  '/use-cases/ai-sales-and-lead-automation',
  '/login',
  '/signup',
  '/verify-email',
  '/reset-password',
];

test.describe('Public Pages & Navigation', () => {
  for (const route of PUBLIC_ROUTES) {
    test(`loads ${route} cleanly with valid title, h1, and zero runtime errors`, async ({ page }) => {
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          const text = msg.text();
          // Ignore network-level analytics / optional asset probe errors in local offline/dev proxy
          if (!text.includes('ERR_CONNECTION_REFUSED') && !text.includes('status of 404')) {
            consoleErrors.push(text);
          }
        }
      });

      const res = await page.goto(route, { waitUntil: 'domcontentloaded' });
      expect(res?.status()).toBeLessThan(400);

      const h1 = page.getByRole('heading', { level: 1 }).first();
      await expect(h1).toBeVisible();
      await expect(page).toHaveTitle(/.+/);

      expect(pageErrors, `Uncaught pageerrors on ${route}`).toEqual([]);
      expect(consoleErrors, `Console errors on ${route}`).toEqual([]);
    });
  }

  test('renders NotFound page for unknown route', async ({ page }) => {
    await page.goto('/non-existent-audit-route-404');
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/404|not found/i);
  });

  test('primary navigation links on landing page resolve without 404s', async ({ page }) => {
    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    const links = nav.getByRole('link');
    const count = await links.count();
    expect(count).toBeGreaterThan(2);

    const hrefs = new Set<string>();
    for (let i = 0; i < count; i++) {
      const href = await links.nth(i).getAttribute('href');
      if (href && href.startsWith('/') && !href.startsWith('/#')) {
        hrefs.add(href);
      }
    }

    for (const href of hrefs) {
      const res = await page.request.get(href);
      expect(res.status(), `Broken nav link ${href}`).toBeLessThan(400);
    }
  });
});
