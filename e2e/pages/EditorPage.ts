import { type Locator, type Page } from '@playwright/test';

export class EditorPage {
  readonly page: Page;
  readonly importN8nButton: Locator;
  readonly runButton: Locator;
  readonly saveButton: Locator;
  readonly fileButton: Locator;
  readonly templatesButton: Locator;
  readonly importTextarea: Locator;
  readonly importSampleButton: Locator;
  readonly importConfirmButton: Locator;

  constructor(page: Page) {
    this.page = page;
    this.importN8nButton = page.getByRole('button', { name: /Import n8n JSON/i });
    this.runButton = page.getByRole('button', { name: /^Run$/i });
    this.saveButton = page.getByRole('button', { name: /^Save$/i });
    this.fileButton = page.getByRole('button', { name: /^File$/i });
    this.templatesButton = page.getByRole('button', { name: /120\+ Templates/i });
    this.importTextarea = page.getByPlaceholder(/Paste any raw n8n workflow JSON here/i);
    this.importSampleButton = page.getByRole('button', { name: /AI Triage Sample/i });
    this.importConfirmButton = page.getByRole('button', { name: /Import to Canvas/i });
  }

  async gotoNew() {
    await this.page.goto('/workflow/new');
  }

  async gotoDemo() {
    await this.page.goto('/demo/workflow/new');
  }

  async openN8nImporter() {
    await this.importN8nButton.click();
    await this.importTextarea.waitFor({ state: 'visible' });
  }
}
