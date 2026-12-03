import { test, expect } from '@playwright/test';

const fixture = process.env['MP_CRM_LAYOUT_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated layout fixture server');
test('section settings share the opening default between both card variants', async ({ page }) => {
  await page.goto(fixture + '/tests/fixtures/card-layout.html');
  const section = page.locator('[data-layout-card] [data-card-section="services"]');
  const toggle = section.locator('.record-section-heading');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.locator('[data-layout-edit]').click();
  async function settings() {
    await section.locator('.card-layout-v5__section-menu').click();
    await page.getByRole('menuitem', { name: 'Настройки секции', exact: true }).click();
    return page.getByRole('dialog', { name: 'Настройки секции' });
  }
  let dialog = await settings();
  await dialog.getByRole('textbox', { name: 'Название' }).fill('Общие реквизиты');
  await dialog.getByRole('checkbox', { name: 'Развернуто при открытии' }).check();
  await dialog.getByRole('button', { name: 'Применить' }).click();
  await page.locator('[data-layout-edit]').click();
  await expect(toggle).toContainText('Общие реквизиты');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.locator('[data-layout-variant]').click();
  await expect(toggle).toContainText('Общие реквизиты');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await page.locator('[data-layout-variant]').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await page.locator('[data-layout-edit]').click();
  dialog = await settings();
  await dialog.getByRole('checkbox', { name: 'Развернуто при открытии' }).uncheck();
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  dialog = await settings();
  await expect(dialog.getByRole('checkbox', { name: 'Развернуто при открытии' })).toBeChecked();
  await dialog.getByRole('checkbox', { name: 'Развернуто при открытии' }).uncheck();
  await dialog.getByRole('button', { name: 'Применить' }).click();
  await page.locator('[data-layout-edit]').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.locator('[data-layout-variant]').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('deleting a shared section confirms removal of both layouts and supports cancellation', async ({
  page,
}) => {
  await page.goto(fixture + '/tests/fixtures/card-layout.html');
  await page.locator('[data-layout-edit]').click();
  const section = page.locator('[data-layout-card] [data-card-section="services"]');
  async function requestDelete() {
    await section.locator('.card-layout-v5__section-menu').click();
    await page.getByRole('menuitem', { name: 'Удалить секцию', exact: true }).click();
    return page.getByRole('dialog', { name: 'Удалить секцию?' });
  }
  let dialog = await requestDelete();
  await expect(dialog).toContainText('из стандартной и расширенной карточек');
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(section).toBeVisible();
  dialog = await requestDelete();
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(section).toHaveCount(0);
  await page.locator('[data-layout-variant]').click();
  await expect(section).toHaveCount(0);
});
