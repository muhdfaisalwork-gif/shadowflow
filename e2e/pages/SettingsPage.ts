import { type Locator, type Page } from '@playwright/test';

export class SettingsPage {
  readonly page: Page;
  readonly heading: Locator;
  readonly manageBillingButton: Locator;
  readonly viewPlansButton: Locator;

  constructor(page: Page) {
    this.page = page;
    this.heading = page.getByRole('heading', { level: 1, name: /^Settings$/i });
    this.manageBillingButton = page.getByRole('button', { name: /Manage Billing/i });
    this.viewPlansButton = page.getByRole('button', { name: /View Plans/i });
  }

  async goto() {
    await this.page.goto('/settings');
  }
}
