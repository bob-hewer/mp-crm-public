/** Opt-in, live-browser checks. No mocked API, SQL fixtures, stored cookies or traces. */
import { test, expect } from '@playwright/test';
const email = process.env['MP_CRM_BROWSER_EMAIL'];
const password = process.env['MP_CRM_BROWSER_PASSWORD'];
if (!email || !password)
  throw new Error(
    'Set MP_CRM_BROWSER_EMAIL and MP_CRM_BROWSER_PASSWORD for an explicitly selected local account; credentials are not included in reports.',
  );
test('real login, reload, metadata, navigation and logout without a white screen', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/login');
  await page.getByLabel(/Логин|Login/).fill(email);
  await page.getByLabel(/Пароль|Password/).fill(password);
  await page.getByRole('button', { name: /Войти|Sign in/, exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await expect(page.locator('#main-content')).toBeVisible();
  await page.reload();
  await expect(page.locator('#main-content')).toBeVisible();
  await page.goto('/settings/profile');
  await expect(page.locator('#main-content')).toBeVisible();
  await expect(
    page.getByRole('textbox', { name: /Электронная почта|Email/, exact: true }),
  ).toHaveValue(email);
  expect(errors).toEqual([]);
  await page.getByRole('button', { name: /^Меню пользователя:/ }).click();
  await page.getByRole('menuitem', { name: 'Выйти', exact: true }).click();
  await expect(page).toHaveURL(/\/login/);
});
test('explicit read-only live API contract checks from the logged-in browser', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel(/Логин|Login/).fill(email);
  await page.getByLabel(/Пароль|Password/).fill(password);
  await page.getByRole('button', { name: /Войти|Sign in/, exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/);
  const statuses = await page.evaluate(async () => {
    const routes = [
      '/api/auth/session',
      '/api/ui/navigation',
      '/api/metadata/objects',
      '/api/ui/preferences',
    ];
    return Promise.all(
      routes.map(async (route) => {
        const response = await fetch(route);
        return { route, status: response.status };
      }),
    );
  });
  expect(statuses.every((item) => item.status === 200)).toBe(true);
  await page.getByRole('button', { name: /^Меню пользователя:/ }).click();
  await page.getByRole('menuitem', { name: 'Выйти', exact: true }).click();
});
