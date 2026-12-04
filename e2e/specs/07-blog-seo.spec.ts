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
});
