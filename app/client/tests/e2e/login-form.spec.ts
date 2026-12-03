/** Real pointer submission against the rendered login form; only its API response is controlled. */
import { test, expect } from '@playwright/test';

test('the first login click submits without losing the pointer target during validation', async ({
  page,
}) => {
  let submissions = 0;
  await page.route('**/api/auth/login', async (route) => {
    expect(route.request().method()).toBe('POST');
    submissions++;
    await route.fulfill({
      status: 401,
      json: {
        error: {
          code: 'AUTHENTICATION_FAILED',
          message: 'Authentication failed',
          humanCode: 'W101',
          title: 'Sign in failed',
          description: 'Check your email and password and try again.',
          severity: 'warning',
          correlationId: 'login-form-browser-regression',
        },
      },
    });
  });
  await page.goto('/login');
  await page.getByLabel(/Логин|Login/).fill('browser-probe@example.invalid');
  const password = page.getByLabel(/Пароль|Password/);
  await password.fill('disposable-browser-form-probe');
  // Keep a genuine pointer click: DOM click, Enter, or an extra blur hides this regression.
  await page.getByRole('button', { name: /Войти|Sign in/, exact: true }).click();
  await expect.poll(() => submissions).toBe(1);
  await expect(password).toHaveValue('');
  await expect(page.getByText('[HTTP 401]', { exact: true })).toBeVisible();
  await expect(page.getByText(/^(Не удалось войти|Sign in failed)$/)).toBeVisible();
  await expect(
    page.getByText(
      /^(Проверьте почту и пароль и повторите попытку\.|Check your email and password and try again\.)$/,
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/login(?:[?#].*)?$/);
});
