import { type Locator, type Page } from '@playwright/test';

export class BlogPage {
  readonly page: Page;
  readonly heading: Locator;
  readonly searchInput: Locator;

  constructor(page: Page) {
    this.page = page;
    this.heading = page.getByRole('heading', { level: 1 });
    this.searchInput = page.getByLabel('Search articles and guides');
  }

  async goto() {
    await this.page.goto('/blog');
  }
}
