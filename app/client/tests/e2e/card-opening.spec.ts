import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_CARD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated card fixture server');
test.use({ viewport: { width: 2560, height: 1440 } });
test.beforeEach(({ page }) => {
  page.on('pageerror', (error) => console.error('Card fixture page error:', error.message));
});

for (const presentation of ['closed', 'standard', 'full'] as const) {
  test(`desktop sidebar receives navigation clicks with the card ${presentation}`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${fixture}/tests/fixtures/card-opening.html`);
    if (presentation !== 'closed') await page.locator(`[data-open-${presentation}]`).click();
    const sidebar = page.locator('.app-sidebar');
    const settings = sidebar.locator('.shell-mode-switch__button--settings');
    await settings.click({ timeout: 5000 });
    await expect(settings).toHaveAttribute('aria-current', 'page');
    const navigation = sidebar.getByRole('navigation', { name: 'Разделы настроек' });
    await expect(navigation).toBeVisible();
    const workflows = navigation.locator('a[href="/settings/automations"]');
    await workflows.click();
    await expect(workflows).toHaveAttribute('aria-current', 'page');
    for (const mode of ['trash', 'tasks', 'crm']) {
      const link = sidebar.locator(`.shell-mode-switch__button--${mode}`);
      await link.click();
      await expect(link).toHaveAttribute('aria-current', 'page');
    }
    await expect(navigation).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test('standard and full drawers retain the list, remember widths and unpin to the full default', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-opening.html`);
  await page.locator('[data-open-standard]').click();
  const pane = page.locator('.docked-record-pane--record').first();
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(650);
  const list = page.locator('[data-record-list]');
  await expect(list).toBeVisible();
  await pane.getByRole('button', { name: 'Полная карточка', exact: true }).click();
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(1290);
  const listBox = (await list.boundingBox())!;
  expect(listBox.width).toBeGreaterThan(320);
  expect(listBox.x + listBox.width).toBeLessThanOrEqual((await pane.boundingBox())!.x + 1);
  const separator = pane.getByRole('separator');
  await separator.hover();
  const edge = (await separator.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 100);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 - 160, edge.y + 100, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(1450);
  await pane.getByRole('button', { name: 'Закрыть карточку', exact: true }).click();
  await page.locator('[data-open-full]').click();
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(1450);
  const drag = (await separator.boundingBox())!;
  const available = (await page.locator('.records-split').boundingBox())!;
  await page.mouse.move(drag.x + drag.width / 2, drag.y + 100);
  await page.mouse.down();
  await page.mouse.move(available.x + 1, drag.y + 100, { steps: 12 });
  await page.mouse.up();
  await expect(pane).toHaveClass(/docked-record-pane--snapped/);
  await page.screenshot({ path: info.outputPath('full-pinned.png') });
  await pane.getByRole('button', { name: /Открепить карточку от края/ }).click();
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(1290);
  await expect(list).toBeVisible();
  await page.screenshot({ path: info.outputPath('full-unpinned.png') });
  expect(errors).toEqual([]);
});

test('modal widths are fixed independently of drawer widths and fit two standard fields', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-opening.html`);
  await page.locator('[data-open-modal]').click();
  const dialog = page.getByRole('dialog');
  await expect.poll(async () => Math.round((await dialog.boundingBox())!.width)).toBe(660);
  await dialog.getByRole('button', { name: 'Контакт', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'firstName', exact: true })).toHaveValue(
    'Алексей',
  );
  await expect(dialog.getByRole('textbox', { name: 'lastName', exact: true })).toHaveValue(
    'Соколов',
  );
  const fields = dialog.locator('.card-row-widget');
  await expect(fields).toHaveCount(2);
  const first = (await fields.nth(0).boundingBox())!;
  const second = (await fields.nth(1).boundingBox())!;
  expect(Math.round(first.width)).toBe(320);
  expect(Math.round(second.width)).toBe(320);
  expect(Math.round(first.y)).toBe(Math.round(second.y));
  await dialog.getByRole('button', { name: 'Полная карточка', exact: true }).click();
  await expect.poll(async () => Math.round((await dialog.boundingBox())!.width)).toBe(1300);
  await page.setViewportSize({ width: 1366, height: 900 });
  await expect.poll(async () => Math.round((await dialog.boundingBox())!.width)).toBe(1300);
  const fullModal = (await dialog.boundingBox())!;
  expect(fullModal.x).toBeLessThan(232);
  const modalTitle = dialog.getByRole('heading', { name: 'Алексей Соколов', exact: true });
  await modalTitle.click({ position: { x: 20, y: 10 } });
  await page.screenshot({ path: info.outputPath('full-modal.png') });
  expect(errors).toEqual([]);
});

test('a constrained desktop full card collapses navigation and keeps an accessible menu button', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/card-opening.html`);
  await page.locator('[data-open-full]').click();
  await expect(page.locator('.app-shell--collapsed')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Открыть меню', exact: true })).toBeVisible();
  await expect
    .poll(async () => (await page.locator('.app-sidebar').boundingBox())!.x)
    .toBeLessThan(0);
  await expect
    .poll(async () =>
      Math.round((await page.locator('.docked-record-pane--record').boundingBox())!.width),
    )
    .toBe(1290);
  await page.screenshot({ path: info.outputPath('constrained-desktop.png') });
});

test('mobile interface moves modes to the bottom and opens a full-screen card without a modal', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 430, height: 932 });
  await page.goto(`${fixture}/tests/fixtures/card-opening.html`);
  await page.locator('[data-mobile]').click();
  await expect(page.locator('.app-mobile-modes a')).toHaveCount(4);
  await expect(page.locator('aside .shell-mode-switch')).toHaveCount(0);
  await page.locator('[data-open-full-modal]').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const card = page.locator('.record-opening-host--mobile');
  await expect(card).toBeVisible();
  await expect.poll(async () => Math.round((await card.boundingBox())!.width)).toBe(430);
  await expect(card.getByRole('button', { name: 'Полная карточка', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: 'Контакт', exact: true }).click();
  await expect(card.getByRole('textbox', { name: 'firstName', exact: true })).toHaveValue(
    'Алексей',
  );
  await expect(card.getByRole('textbox', { name: 'code', exact: true })).toHaveValue('К-17');
  const fields = card.locator('.card-row-widget');
  await expect(fields).toHaveCount(2);
  const first = (await fields.nth(0).boundingBox())!;
  const second = (await fields.nth(1).boundingBox())!;
  expect(second.y).toBeGreaterThan(first.y);
  expect(Math.round(first.x)).toBe(Math.round(second.x));
  const main = card.locator('[data-field-key="code"]');
  const label = (await main.locator('.record-field-heading').boundingBox())!;
  const control = (await main.locator('.record-control').boundingBox())!;
  expect(control.y).toBeGreaterThan(label.y);
  await page.getByRole('button', { name: 'Открыть меню', exact: true }).click();
  await expect
    .poll(async () => Math.round((await page.locator('.app-sidebar').boundingBox())!.x))
    .toBe(0);
  await page
    .getByRole('button', { name: 'Закрыть меню', exact: true })
    .click({ position: { x: 400, y: 200 } });
  await expect
    .poll(async () => (await page.locator('.app-sidebar').boundingBox())!.x)
    .toBeLessThan(0);
  await expect(card.getByRole('textbox', { name: 'firstName', exact: true })).toHaveValue(
    'Алексей',
  );
  await page.screenshot({ path: info.outputPath('mobile-card.png') });
  expect(errors).toEqual([]);
});
