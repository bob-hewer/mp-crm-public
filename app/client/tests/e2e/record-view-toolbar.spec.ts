import { test, expect, devices, chromium, webkit, firefox, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');

test('view controls fit the visible toolbar when the desktop window is resized', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/record-view-toolbar.html`);
  const buttons = page.locator('.record-view-switcher button');
  await expect(buttons).toHaveCount(3);
  for (const width of [390, 320, 760, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await expect
      .poll(() =>
        buttons.evaluateAll((controls) =>
          controls.every((control) => {
            const bounds = control.getBoundingClientRect();
            const toolbar = control.closest('.records-workspace-toolbar')!.getBoundingClientRect();
            return (
              bounds.left >= Math.max(0, toolbar.left) &&
              bounds.right <= Math.min(window.innerWidth, toolbar.right)
            );
          }),
        ),
      )
      .toBe(true);
    await buttons.nth(0).click();
    await expect(buttons.nth(0)).toHaveAttribute('aria-pressed', 'true');
    await buttons.nth(2).click();
    await expect(buttons.nth(2)).toHaveAttribute('aria-pressed', 'true');
  }
  expect(errors).toEqual([]);
});

const pixel = devices['Pixel 7'];
const profiles = [
  { name: 'Android Chromium', options: { ...pixel, browserName: 'chromium' as const } },
  { name: 'iPhone WebKit', options: { ...devices['iPhone 13'], browserName: 'webkit' as const } },
  {
    name: 'Firefox with Android UA and touch',
    options: {
      browserName: 'firefox' as const,
      viewport: pixel.viewport,
      hasTouch: true,
      userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:145.0) Gecko/145.0 Firefox/145.0',
    },
  },
];
for (const profile of profiles) {
  test(`selection actions on ${profile.name}`, async () => {
    const engine = { chromium, webkit, firefox }[profile.options.browserName];
    const browser = await engine.launch();
    try {
      const page = await browser.newPage(profile.options);
      await checkMobileSelection(page);
    } finally {
      await browser.close();
    }
  });
}
async function checkMobileSelection(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/record-view-toolbar.html?selection`);
  const cards = page.getByRole('list', { name: 'Карточки записей' });
  await expect(cards).toBeVisible();
  await expect(page.getByRole('table', { name: 'Таблица записей' })).toHaveCount(0);
  const checkboxes = cards.getByRole('checkbox');
  await checkboxes.nth(0).tap();
  await checkboxes.nth(1).tap();
  const bar = page.getByRole('group', { name: 'Массовые действия' });
  const workflow = bar.getByRole('button', { name: 'Согласовать' });
  await expect(bar.getByRole('button', { name: 'Удалить', exact: true })).toBeVisible();
  const notify = bar.getByRole('button', { name: 'Уведомить' });
  await expect(notify).toBeVisible();
  await expect(notify).toHaveCSS('box-shadow', 'none');
  await workflow.tap();
  await expect(page.locator('output')).toHaveText('["0","1"]');
  await expect
    .poll(() =>
      bar.getByRole('button').evaluateAll((buttons) =>
        buttons
          .filter((button) => !button.closest('[inert]'))
          .every((button) => {
            const rect = button.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= window.innerWidth;
          }),
      ),
    )
    .toBe(true);
  await bar.getByRole('button', { name: 'Выбрать все записи (501)' }).tap();
  await expect(bar.locator('.record-selection-badge')).toContainText('501');
  await expect(workflow).toBeDisabled();
  await expect(workflow).toHaveAttribute('title', /500/);
  await bar.getByRole('button', { name: 'Сменить ответственного' }).tap();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Сменить ответственного' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Обновить', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Редактировать все поля' }).tap();
  await expect(dialog.getByRole('heading', { name: 'Массовое редактирование' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Отмена' }).tap();
  await bar.getByRole('button', { name: 'Массовое редактирование' }).tap();
  const action = dialog.getByRole('combobox', { name: /Действие для поля/ }).first();
  const apply = dialog.getByRole('button', { name: 'Обновить' });
  await expect(apply).toBeDisabled();
  await action.tap();
  await page.getByRole('option', { name: 'Изменить' }).tap();
  const nameInput = dialog.getByRole('textbox');
  await nameInput.fill('Новая запись');
  const nameHeight = (await nameInput.boundingBox())!.height;
  const phoneAction = dialog.getByRole('combobox', { name: /Действие для поля/ }).nth(1);
  await phoneAction.tap();
  await page.getByRole('option', { name: 'Изменить' }).tap();
  await expect(dialog.locator('[data-phone-control] input[type=tel]')).toHaveCSS(
    'height',
    nameHeight + 'px',
  );
  await phoneAction.tap();
  await page.getByRole('option', { name: 'Сохранить значение' }).tap();
  await expect(dialog.locator('[data-phone-control]')).toHaveCount(0);
  await apply.tap();
  await expect(page.locator('output')).toHaveText('{"name":"Новая запись"}');
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
}
