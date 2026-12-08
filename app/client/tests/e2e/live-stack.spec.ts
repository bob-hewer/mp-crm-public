/** Opt-in, live-browser checks. No mocked API, SQL fixtures, stored cookies or traces. */
import { test, expect, type WebSocket } from '@playwright/test';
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
  const liveConnections: WebSocket[] = [];
  const readyConnections = new Set<WebSocket>();
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/api/live') return;
    liveConnections.push(socket);
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string' && JSON.parse(payload).type === 'connected')
        readyConnections.add(socket);
    });
  });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/login');
  await page.getByLabel(/Логин|Login/).fill(email);
  await page.getByLabel(/Пароль|Password/).fill(password);
  await page.getByRole('button', { name: /Войти|Sign in/, exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await expect(page.locator('#main-content')).toBeVisible();
  await expect.poll(() => readyConnections.size).toBeGreaterThan(0);
  await page.reload();
  await expect(page.locator('#main-content')).toBeVisible();
  const previousConnections = liveConnections.length;
  await page.goto('/settings/profile');
  await expect(page.locator('#main-content')).toBeVisible();
  await expect(
    page.getByRole('textbox', { name: /Электронная почта|Email/, exact: true }),
  ).toHaveValue(email);
  await expect.poll(() => liveConnections.length).toBeGreaterThan(previousConnections);
  const profileSocket = liveConnections.at(-1)!;
  await expect.poll(() => readyConnections.has(profileSocket)).toBe(true);
  expect(profileSocket.isClosed()).toBe(false);
  expect(errors).toEqual([]);
  await page.getByRole('button', { name: /^Меню пользователя:/ }).click();
  await page.getByRole('menuitem', { name: 'Выйти', exact: true }).click();
  await expect(page).toHaveURL(/\/login/);
  await expect.poll(() => profileSocket.isClosed()).toBe(true);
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
