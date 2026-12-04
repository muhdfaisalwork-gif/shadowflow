import { type Locator, type Page } from '@playwright/test';

export class DashboardPage {
  readonly page: Page;
  readonly heading: Locator;
  readonly newWorkflowButton: Locator;
  readonly searchInput: Locator;

  constructor(page: Page) {
    this.page = page;
    this.heading = page.getByRole('heading', { level: 1, name: /My Workflows/i });
    this.newWorkflowButton = page.getByRole('button', { name: /New Workflow/i });
    this.searchInput = page.getByPlaceholder('Search workflows...');
  }

  async goto() {
    await this.page.goto('/dashboard');
  }
}
