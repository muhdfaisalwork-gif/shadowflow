import { type Locator, type Page } from '@playwright/test';

export class SignupPage {
  readonly page: Page;
  readonly heading: Locator;
  readonly nameInput: Locator;
  readonly emailInput: Locator;
  readonly passwordInput: Locator;
  readonly confirmPasswordInput: Locator;
  readonly submitButton: Locator;

  constructor(page: Page) {
    this.page = page;
    this.heading = page.getByRole('heading', { level: 1, name: /Create an account/i });
    this.nameInput = page.getByPlaceholder('John Doe');
    this.emailInput = page.getByPlaceholder('you@example.com');
    const pwInputs = page.getByPlaceholder('••••••••');
    this.passwordInput = pwInputs.nth(0);
    this.confirmPasswordInput = pwInputs.nth(1);
    this.submitButton = page.getByRole('button', { name: /Create account/i });
  }

  async goto() {
    await this.page.goto('/signup');
  }

  async signup(name: string, email: string, password: string, confirmPassword = password) {
    await this.nameInput.fill(name);
    await this.emailInput.fill(email);
    await this.passwordInput.fill(password);
    await this.confirmPasswordInput.fill(confirmPassword);
    await this.submitButton.click();
  }
}
