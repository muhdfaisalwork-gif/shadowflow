import { type Locator, type Page } from '@playwright/test';

export class PricingPage {
  readonly page: Page;
  readonly monthlyButton: Locator;
  readonly annualButton: Locator;
  readonly subscribeProButton: Locator;
  readonly subscribeEnterpriseButton: Locator;

  constructor(page: Page) {
    this.page = page;
    this.monthlyButton = page.getByRole('button', { name: /Monthly Billing/i });
    this.annualButton = page.getByRole('button', { name: /Annual Billing/i });
    this.subscribeProButton = page.getByRole('button', { name: /Subscribe to Shadow Flow Pro/i });
    this.subscribeEnterpriseButton = page.getByRole('button', { name: /Subscribe to Team & Agency/i });
  }

  async goto() {
    await this.page.goto('/pricing');
  }
}
