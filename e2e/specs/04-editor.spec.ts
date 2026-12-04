import { test, expect } from '@playwright/test';
import { createTestUser, authenticatePage } from '../fixtures/auth';
import { EditorPage } from '../pages/EditorPage';

test.describe('Workflow Editor & Execution', () => {
  test('opens /workflow/new, saves workflow to D1, reloads, and runs sandbox execution', async ({ page, request }) => {
    const user = await createTestUser(request, { emailPrefix: 'e2e_editor' });
    await authenticatePage(page, user);

    const editor = new EditorPage(page);
    await editor.gotoNew();
    await expect(editor.saveButton).toBeVisible();
    await expect(editor.runButton).toBeVisible();

    const uniqueName = `Editor E2E Flow ${Date.now()}`;
    const nameInput = page.locator('input[value="Untitled Workflow"]').first();
    await nameInput.fill(uniqueName);

    const savePromise = page.waitForResponse(
      (res) => res.url().includes('/api/workflows') && res.request().method() === 'POST'
    );
    await editor.saveButton.click();
    const saveRes = await savePromise;
    expect(saveRes.status()).toBe(201);

    await expect(page).toHaveURL(/\/workflow\/[a-zA-Z0-9_-]+$/);
    await page.reload();
    await expect(page.locator(`input[value="${uniqueName}"]`)).toBeVisible();

    // Execute saved workflow
    await editor.runButton.click();
    await expect(page.getByText(/Execution|Completed|Running|success/i).first()).toBeVisible({
      timeout: 15_000,
    });
  });

  test('renders public interactive /demo dashboard and /demo/workflow/new editor without login', async ({ page }) => {
    await page.goto('/demo');
    await expect(page.getByRole('heading', { level: 1, name: /My Workflows/i })).toBeVisible();

    const editor = new EditorPage(page);
    await editor.gotoDemo();
    await expect(editor.importN8nButton).toBeVisible();
    await expect(editor.runButton).toBeVisible();
  });
});
