import { type APIRequestContext, type Page } from '@playwright/test';
import crypto from 'node:crypto';

export interface TestUserSession {
  email: string;
  password: string;
  displayName: string;
  token: string;
  user: {
    id: string;
    email: string;
    display_name?: string;
  };
}

export async function createTestUser(
  request: APIRequestContext,
  opts: { emailPrefix?: string; displayName?: string; password?: string } = {}
): Promise<TestUserSession> {
  const unique = crypto.randomUUID().slice(0, 8);
  const email = `${opts.emailPrefix || 'e2e'}_${unique}@example.com`;
  const password = opts.password || 'StrongPass123!';
  const displayName = opts.displayName || `E2E User ${unique}`;

  const octet3 = Math.floor(Math.random() * 250) + 1;
  const octet4 = Math.floor(Math.random() * 250) + 1;
  const res = await request.post('http://localhost:8080/api/auth/signup', {
    headers: {
      'cf-connecting-ip': `10.250.${octet3}.${octet4}`,
    },
    data: { email, password, displayName },
  });
  if (!res.ok()) {
    throw new Error(`Failed to create test user (${res.status()}): ${await res.text()}`);
  }
  const body = (await res.json()) as {
    user: { id: string; email: string; display_name?: string };
    token: string;
  };
  return {
    email,
    password,
    displayName,
    token: body.token,
    user: body.user,
  };
}

export async function authenticatePage(page: Page, session: TestUserSession): Promise<void> {
  await page.addInitScript(
    ({ token, user }) => {
      window.localStorage.setItem('shadowflow_auth_token', token);
      window.localStorage.setItem('shadowflow_auth_user', JSON.stringify(user));
    },
    { token: session.token, user: session.user }
  );
}
