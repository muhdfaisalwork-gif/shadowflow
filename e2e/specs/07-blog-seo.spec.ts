import { test, expect } from '@playwright/test';
import { BlogPage } from '../pages/BlogPage';

test.describe('Blog, SEO & AI Discovery Endpoints', () => {
  test('renders /blog, searches posts, and opens an article detail page', async ({ page }) => {
    const blog = new BlogPage(page);
    await blog.goto();
    await expect(blog.heading).toBeVisible();

    const firstArticleLink = page.locator('a[href^="/blog/"]').first();
    await expect(firstArticleLink).toBeVisible();
    const href = await firstArticleLink.getAttribute('href');
    expect(href).toBeTruthy();

    await firstArticleLink.click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  });

  test('serves robots.txt, sitemap.xml, llms.txt, llms-full.txt cleanly with shadowflow.work domain', async ({
    request,
  }) => {
    const robots = await request.get('/robots.txt');
    expect(robots.status()).toBe(200);
    const robotsText = await robots.text();
    expect(robotsText).toContain('shadowflow.work');
    expect(robotsText.toLowerCase()).not.toContain('shadowflow.dev');

    const sitemap = await request.get('/sitemap.xml');
    expect(sitemap.status()).toBe(200);
    const sitemapText = await sitemap.text();
    expect(sitemapText).toContain('https://shadowflow.work');
    expect(sitemapText.toLowerCase()).not.toContain('paddle');

    const llms = await request.get('/llms.txt');
    expect(llms.status()).toBe(200);
    const llmsText = await llms.text();
    expect(llmsText).toContain('Shadow');
    expect(llmsText.toLowerCase()).not.toContain('paddle');

    const llmsFull = await request.get('/llms-full.txt');
    expect(llmsFull.status()).toBe(200);
    const llmsFullText = await llmsFull.text();
    expect(llmsFullText.toLowerCase()).not.toContain('paddle');
  });

  test('renders /seo-agent Studio, switches all 5 tabs, generates brief & article with 0 runtime errors', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const unexpectedApiErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      const url = res.url();
      const status = res.status();
      // Background analytics beacon /api/track intentionally rate-limits high-burst local E2E runs (60/min)
      if (url.includes('/api/track') && status === 429) return;
      if (status >= 400 && !url.includes('favicon')) {
        unexpectedApiErrors.push(`${status} ${url}`);
      }
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('ERR_CONNECTION_REFUSED') && !text.includes('status of 429')) {
          consoleErrors.push(text);
        }
      }
    });

    await page.goto('/seo-agent', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    // Tab 1: AI Blog Writer - select quick topic & generate Content Brief + Full Article
    await page.getByRole('button', { name: /DeepSeek R1 Architecture/i }).click();
    await page.getByRole('button', { name: /Content Brief/i }).click();
    await expect(page.locator('textarea').first()).toContainText(/Content Brief:/i);

    await page.getByRole('button', { name: /Full Article/i }).click();
    await expect(page.locator('textarea').first()).toContainText(/DeepSeek R1/i, { timeout: 15_000 });

    // Tab 2: SEO Auditor
    await page.getByRole('tab', { name: /SEO Auditor/i }).click();
    await expect(page.getByText(/On-Page SEO & LLM Auditor/i)).toBeVisible();

    // Tab 3: Keyword Research
    await page.getByRole('tab', { name: /Keyword Research/i }).click();
    const kwSearch = page.getByPlaceholder(/Search keywords/i);
    await expect(kwSearch).toBeVisible();
    await kwSearch.fill('n8n');
    await expect(page.getByText(/curated high-intent search terms/i)).toBeVisible();

    // Tab 4: Backlink Engine
    await page.getByRole('tab', { name: /Backlink Engine/i }).click();
    await expect(page.getByText(/High-Authority Backlink Opportunities/i)).toBeVisible();

    // Tab 5: AI News Radar
    await page.getByRole('tab', { name: /AI News Radar/i }).click();
    await expect(page.getByText(/Breaking AI & Technology News Radar/i)).toBeVisible();

    // /llms.txt inspection modal
    await page.getByRole('button', { name: '/llms.txt' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();

    expect(pageErrors, 'Uncaught pageerrors on /seo-agent').toEqual([]);
    expect(consoleErrors, 'Console errors on /seo-agent').toEqual([]);
    expect(unexpectedApiErrors, 'Unexpected HTTP >= 400 responses on /seo-agent').toEqual([]);
  });
});
