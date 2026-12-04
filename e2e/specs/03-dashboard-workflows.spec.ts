import { test, expect } from '@playwright/test';
import { createTestUser, authenticatePage } from '../fixtures/auth';
import { DashboardPage } from '../pages/DashboardPage';

test.describe('Dashboard Workflows & IDOR Protection', () => {
  test('creates, lists, searches, persists after reload, and deletes a workflow', async ({ page, request }) => {
    const userA = await createTestUser(request, { emailPrefix: 'e2e_dash' });

    // Create workflow via API as User A, then verify full Dashboard UX
    const wfName = `Audit Flow ${Date.now()}`;
    const createRes = await request.post('/api/workflows', {
      headers: { Authorization: `Bearer ${userA.token}` },
      data: {
        name: wfName,
        description: 'Created during E2E dashboard audit',
        nodes: [
          {
            id: 'node_1',
            type: 'custom',
            position: { x: 100, y: 100 },
            data: { type: 'webhook', label: 'Webhook Trigger', config: {} },
          },
        ],
        edges: [],
      },
    });
    expect(createRes.status()).toBe(201);
    const created = (await createRes.json()) as { workflow: { id: string } };

    await authenticatePage(page, userA);
    const dashboard = new DashboardPage(page);
    await dashboard.goto();
    await expect(dashboard.heading).toBeVisible();
    await expect(page.getByText(wfName)).toBeVisible();

    // Search filter narrows results and clears back
    await dashboard.searchInput.fill('NoSuchWorkflowXYZ');
    await expect(page.getByText(wfName)).toBeHidden();
    await dashboard.searchInput.fill(wfName);
    await expect(page.getByText(wfName)).toBeVisible();

    // Reload persistence
    await page.reload();
    await expect(page.getByText(wfName)).toBeVisible();

    // Delete via API or UI menu and verify removal
    const delRes = await request.delete(`/api/workflows/${created.workflow.id}`, {
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    expect(delRes.ok()).toBeTruthy();

    await page.reload();
    await expect(page.getByText(wfName)).toBeHidden();
  });

  test('blocks cross-user IDOR access to another user workflow', async ({ request }) => {
    const userA = await createTestUser(request, { emailPrefix: 'e2e_owner' });
    const userB = await createTestUser(request, { emailPrefix: 'e2e_other' });

    const createRes = await request.post('/api/workflows', {
      headers: { Authorization: `Bearer ${userA.token}` },
      data: { name: 'Private Owner Flow', nodes: [], edges: [] },
    });
    expect(createRes.status()).toBe(201);
    const { workflow } = (await createRes.json()) as { workflow: { id: string } };

    const getOther = await request.get(`/api/workflows/${workflow.id}`, {
      headers: { Authorization: `Bearer ${userB.token}` },
    });
    expect([403, 404]).toContain(getOther.status());

    const delOther = await request.delete(`/api/workflows/${workflow.id}`, {
      headers: { Authorization: `Bearer ${userB.token}` },
    });
    expect([403, 404]).toContain(delOther.status());
  });
});
