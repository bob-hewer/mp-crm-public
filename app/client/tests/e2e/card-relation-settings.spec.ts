import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_LAYOUT_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated layout fixture server');
test.use({ viewport: { width: 1920, height: 1400 } });

test('creates and reselects mini presets in one control without losing the live table or saved width', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  const card = page.locator('[data-layout-card]');
  await card.getByRole('button', { name: 'Услуги', exact: true }).click();
  const table = card.locator('[data-widget-id="services-table"]');
  await expect(table.locator('tbody tr')).toHaveCount(5);
  await page.locator('[data-layout-edit]').click();
  await expect(table.locator('tbody tr')).toHaveCount(5);
  await table.getByRole('button', { name: 'Меню виджета services', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настройки виджета', exact: true }).click();
  const panel = page.getByRole('dialog');
  await expect(
    panel.getByRole('combobox', { name: 'Отображение поля', exact: true }),
  ).toBeVisible();
  await expect(panel.getByRole('textbox', { name: 'Поиск поля' })).toHaveCount(0);
  await expect(panel.getByRole('combobox', { name: 'Пресет', exact: true })).toHaveCount(0);
  await expect(
    panel.getByRole('heading', { name: 'Окно связанных записей', exact: true }),
  ).toBeVisible();
  await expect(panel.getByRole('spinbutton')).toHaveCount(0);
  await expect(
    panel.getByRole('checkbox', { name: 'Прямоугольные теги', exact: true }),
  ).toHaveCount(0);
  const title = table.locator('[data-related-field-title]');
  const hideTitle = panel.getByRole('checkbox', { name: 'Скрыть заголовок', exact: true });
  await expect(title).toHaveCount(1);
  await hideTitle.click();
  await expect(title).toHaveCount(0);
  await hideTitle.click();
  await expect(title).toHaveCount(1);
  await page.keyboard.press('Escape');
  await table.getByRole('button', { name: 'Меню виджета services', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настройки полей', exact: true }).click();
  await expect(panel).toHaveAccessibleName('Настройки полей');
  await expect(panel.getByText('Стандартная', { exact: true })).toBeVisible();
  await expect(panel.getByRole('combobox', { name: 'Отображение поля' })).toHaveCount(0);
  const settled = () =>
    panel.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
    });
  await settled();
  const preset = panel.getByRole('combobox', { name: 'Пресет', exact: true });
  await preset.fill('Новый набор услуг');
  await page
    .getByRole('option', { name: 'Создать пресет «Новый набор услуг»', exact: true })
    .click();
  await expect(table.locator('tbody tr')).toHaveCount(5);
  await expect(
    page.getByText('Пресет мини-таблицы недоступен. Обновите настройки макета.', { exact: true }),
  ).toHaveCount(0);
  await panel.getByRole('button', { name: 'Применить' }).click();
  await expect(panel).toBeHidden();
  const boundary = table.locator('th[data-column-key="name"] .table-column-resize');
  const edge = (await boundary.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 140, edge.y + edge.height / 2, { steps: 8 });
  await page.mouse.up();
  const width = () =>
    table
      .locator('th[data-column-key="name"]')
      .evaluate((element) => Math.round(element.getBoundingClientRect().width));
  await expect.poll(width).toBe(320);
  await page.locator('[data-layout-publish]').click();
  await expect.poll(width).toBe(320);
  await table.getByRole('button', { name: 'Меню виджета services', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настройки полей', exact: true }).click();
  await settled();
  await preset.fill('Общий набор услуг');
  await page.getByRole('option', { name: 'Общий набор услуг', exact: true }).click();
  await expect.poll(width).toBe(180);
  await preset.fill('Новый набор услуг');
  await page.getByRole('option', { name: 'Новый набор услуг', exact: true }).click();
  await expect.poll(width).toBe(320);
  await expect(
    page.getByText('Пресет мини-таблицы недоступен. Обновите настройки макета.', { exact: true }),
  ).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('relation-preset-combo-and-width.png') });
  expect(errors).toEqual([]);
});

for (const display of ['Таблица', 'Список', 'Теги']) {
  test(`moves the ${display} relation toolbar into its section heading`, async ({ page }) => {
    await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
    const card = page.locator('[data-layout-card]');
    await card.getByRole('button', { name: 'Услуги', exact: true }).click();
    const table = card.locator('[data-widget-id="services-table"]');
    await expect(table.locator('tbody tr')).toHaveCount(5);
    await page.locator('[data-layout-edit]').click();
    await table.getByRole('button', { name: 'Меню виджета services', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Настройки виджета', exact: true }).click();
    const settings = page.getByRole('dialog');
    if (display !== 'Таблица') {
      await settings.getByRole('combobox', { name: 'Отображение поля' }).click();
      await page.getByRole('option', { name: display, exact: true }).click();
    }
    await page
      .getByRole('dialog')
      .getByRole('checkbox', {
        name: 'Скрыть заголовок',
        exact: true,
      })
      .click();
    await page.keyboard.press('Escape');
    await page.locator('[data-layout-publish]').click();
    await page.locator('[data-layout-edit]').click();

    const toggle = card.getByRole('button', { name: 'Услуги', exact: true });
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    const heading = card.locator('[data-card-section="services"] .card-layout-v5__section-heading');
    await expect(heading.getByRole('button', { name: /^Развернуть:/ })).toBeVisible();
    await expect(table.locator('.related-view-widget__tools')).toHaveCount(0);
    if (display === 'Таблица') await expect(table.locator('tbody tr')).toHaveCount(5);
    else if (display === 'Список')
      await expect(table.locator('[data-collection-row]:visible')).toHaveCount(5);
    else {
      await expect(table.locator('[data-slot="item"]:visible')).toHaveCount(9);
      await expect(table.getByRole('button', { name: /^Показать ещё/ })).toHaveCount(0);
    }
    await heading.getByRole('button', { name: /^Развернуть:/ }).click();
    await expect(page.getByRole('dialog').getByRole('table')).toBeVisible();
  });
}

test('field settings preview the mini-table and independently edit the popup table', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  const card = page.locator('[data-layout-card]');
  await card.getByRole('button', { name: 'Услуги', exact: true }).click();
  await page.locator('[data-layout-edit]').click();
  const table = card.locator('[data-widget-id="services-table"]');
  await table.getByRole('button', { name: 'Меню виджета services' }).click();
  await page.getByRole('menuitem', { name: 'Настройки полей', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Настройки полей' });
  await expect(dialog.getByRole('combobox', { name: 'Отображение поля' })).toHaveCount(0);
  const amount = dialog.getByRole('checkbox', { name: 'amount', exact: true });
  await expect(amount).not.toBeChecked();
  await amount.check();
  await expect(table.locator('th[data-column-key="amount"]')).toHaveCount(1);
  await dialog.getByRole('combobox', { name: 'Настройки полей' }).click();
  await page.getByRole('option', { name: 'Поля таблицы в окне связи' }).click();
  await expect(dialog.getByRole('heading', { name: 'Поля таблицы', exact: true })).toBeVisible();
  await expect(dialog.getByRole('combobox', { name: 'Пресет' })).toHaveCount(0);
  await expect(table.locator('th[data-column-key="amount"]')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Применить' }).click();
  await expect(dialog).toBeHidden();
});
