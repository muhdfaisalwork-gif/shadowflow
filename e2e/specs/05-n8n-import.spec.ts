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
});
