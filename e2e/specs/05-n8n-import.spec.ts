import { test, expect } from '@playwright/test';
import { EditorPage } from '../pages/EditorPage';

test.describe('Universal n8n Importer & XSS Safety', () => {
  test('imports built-in sample n8n workflow onto the canvas', async ({ page }) => {
    const editor = new EditorPage(page);
    await editor.gotoDemo();
    await editor.openN8nImporter();

    await editor.importSampleButton.click();
    await expect(editor.importConfirmButton).toBeEnabled();
    await editor.importConfirmButton.click();

    await expect(page.getByText(/Support RAG Agent|Support Webhook/i).first()).toBeVisible();
  });

  test('shows clean validation error on malformed JSON', async ({ page }) => {
    const editor = new EditorPage(page);
    await editor.gotoDemo();
    await editor.openN8nImporter();

    await editor.importTextarea.fill('{ not valid json');
    await expect(editor.importConfirmButton).toBeDisabled();
    await expect(page.getByText(/invalid|json|unexpected/i).first()).toBeVisible();
  });

  test('renders hostile script/img payloads inside imported node names inert (no XSS)', async ({ page }) => {
    const editor = new EditorPage(page);
    await editor.gotoDemo();
    await editor.openN8nImporter();

    const xssPayload = JSON.stringify({
      name: 'XSS Audit Flow',
      nodes: [
        {
          id: '1',
          name: '<img src=x onerror="window.__shadowflowXss=true">Safe Node',
          type: 'n8n-nodes-base.webhook',
          position: [100, 100],
          parameters: {},
        },
      ],
      connections: {},
    });

    await editor.importTextarea.fill(xssPayload);
    await expect(editor.importConfirmButton).toBeEnabled();
    await editor.importConfirmButton.click();

    const executed = await page.evaluate(() => Boolean((window as unknown as { __shadowflowXss?: boolean }).__shadowflowXss));
    expect(executed).toBe(false);
  });

  test('loads all 2,063 Zie619/n8n-workflows in Template Hub, searches, and clones one onto canvas', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const editor = new EditorPage(page);
    await editor.gotoDemo();
    await editor.templatesButton.click();

    const badge = page.getByTestId('template-total-badge');
    await expect(badge).toContainText(/2,\d{3} Production Templates/);

    const searchInput = page.getByPlaceholder(/Search .* templates by name/i);
    await searchInput.fill('LLM Chaining examples');

    const card = page.getByTestId('template-card-0958_Splitout_Webhook_Automation_Webhook');
    await expect(card).toBeVisible();

    const wfResponsePromise = page.waitForResponse(
      (res) => res.url().includes('/templates/workflows/0958_Splitout_Webhook_Automation_Webhook.json') && res.status() === 200
    );
    await card.click();
    await wfResponsePromise;

    await expect(page.getByText(/Production Template Cloned to Canvas/i).first()).toBeVisible();
    await expect(badge).toBeHidden();
    expect(pageErrors).toEqual([]);
  });
});
