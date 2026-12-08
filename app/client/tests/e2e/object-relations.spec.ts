import { test, expect, type Page, type Locator } from '@playwright/test';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';

const fixture = process.env['MP_CRM_CONFIGURATION_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated object relation Vite fixture');
async function snapshot(page: Page): Promise<ConfigurationBundle> {
  return page.evaluate(() =>
    (Reflect.get(window, 'objectRelationsFixtureSnapshot') as () => ConfigurationBundle)(),
  );
}
async function open(page: Page, objectKey = 'Contact', query = '') {
  await page.goto(`${fixture}/tests/fixtures/object-relations.html${query}`);
  await page.getByLabel('Объект', { exact: true }).selectOption(objectKey);
  await expect(page.getByRole('tab', { name: 'Общие', exact: true })).toBeVisible();
}
async function choose(page: Page, control: Locator, label: string) {
  await control.click();
  await page.getByRole('option', { name: label, exact: true }).click();
}
const side = (page: Page, name: string) =>
  page.getByRole('dialog').getByRole('group', { name, exact: true });

test('unique sets combine a relation and a scalar in the general object settings', async ({
  page,
}) => {
  await open(page, 'Order');
  await page.getByRole('tab', { name: 'Общие', exact: true }).click();
  const region = page.getByRole('region', { name: 'Уникальные наборы полей' });
  const dropdown = region.getByRole('button', { name: 'Поля', exact: true });
  await dropdown.click();
  await page.getByRole('option', { name: 'Название', exact: true }).click();
  await page.getByRole('option', { name: 'Ответственный', exact: true }).click();
  await page.keyboard.press('Escape');
  await region.getByRole('button', { name: 'Добавить', exact: true }).click();
  await expect
    .poll(async () => (await snapshot(page)).entities.find((item) => item.key === 'Order')?.indexes)
    .toMatchObject([{ fields: ['name', 'assignee'], unique: true }]);
  await page.reload();
  await page.getByLabel('Объект', { exact: true }).selectOption('Order');
  await page.getByRole('tab', { name: 'Общие', exact: true }).click();
  await expect(region.getByText('Название, Ответственный')).toBeVisible();
  await region.getByRole('button', { name: 'Убрать' }).click();
  await expect
    .poll(
      async () =>
        (await snapshot(page)).entities.find((item) => item.key === 'Order')?.indexes ?? [],
    )
    .toEqual([]);
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await expect(region).toHaveCount(0);
  const title = page.getByRole('button', { name: 'Название', exact: true });
  const row = page.getByRole('row').filter({ has: title });
  const cells = row.getByRole('cell');
  expect((await cells.nth(0).boundingBox())!.width).toBeGreaterThan(
    (await cells.nth(5).boundingBox())!.width,
  );
  await title.click();
  await expect(page.getByRole('dialog')).toBeVisible();
});

async function expectInvalidSelector(region: Locator, control: Locator) {
  // The select can restore focus to its trigger after closing the popup.
  await region.getByRole('heading', { name: 'Уникальные наборы полей' }).click();
  await expect(control).not.toBeFocused();
  await expect(control).toHaveAttribute('aria-invalid', 'true');
  const errorColor = await control.evaluate((trigger) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--ui-error)';
    trigger.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  const shadow = await control.evaluate((trigger) => getComputedStyle(trigger).boxShadow);
  expect(shadow).toContain(errorColor);
  expect(shadow).toContain('0px 0px 0px 1px inset');
}

test('a rejected unique set stays selected until the corrected set is saved', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/object-relations.html?duplicate-set`);
  await page.getByLabel('Объект', { exact: true }).selectOption('Order');
  const region = page.getByRole('region', { name: 'Уникальные наборы полей' });
  const control = region.getByRole('button', { name: 'Поля', exact: true });
  const add = region.getByRole('button', { name: 'Добавить', exact: true });
  const saved = region.getByRole('button', { name: 'Убрать', exact: true });
  await control.click();
  await page.getByRole('option', { name: 'Название', exact: true }).click();
  await page.getByRole('option', { name: 'Ответственный', exact: true }).click();
  await page.keyboard.press('Escape');
  await add.click();

  const alert = page.getByRole('alert').filter({ hasText: 'Ответственный' });
  await expect(alert.getByText('Ошибка валидации', { exact: true })).toBeVisible();
  await expect(alert.locator('[data-slot="description"]')).toContainText('Название, Ответственный');
  await expect(alert).not.toContainText(/422|Проверьте конфигурацию|\{[^}]+\}/);
  await expect(alert.getByRole('button')).toHaveCount(0);
  await expectInvalidSelector(region, control);
  await expect(control).toContainText('Название');
  await expect(control).toContainText('Ответственный');
  await expect(saved).toHaveCount(0);
  await expect(
    page.locator('[data-slot="viewport"] [data-pulsing], [data-slot="viewport"] [data-front]'),
  ).toHaveCount(0);

  await control.click();
  await page.getByRole('option', { name: 'Название', exact: true }).click();
  await page.getByRole('option', { name: 'Код', exact: true }).click();
  await page.keyboard.press('Escape');
  await add.click();
  await expect(saved).toHaveCount(1);
  await expect(alert).toHaveCount(0);
  await expect
    .poll(
      async () => (await snapshot(page)).entities.find((entity) => entity.key === 'Order')?.indexes,
    )
    .toMatchObject([{ fields: ['assignee', 'code'], unique: true }]);

  await region.getByRole('button', { name: 'Изменить', exact: true }).click();
  await control.click();
  await page.getByRole('option', { name: 'Код', exact: true }).click();
  await page.getByRole('option', { name: 'Название', exact: true }).click();
  await page.keyboard.press('Escape');
  await region.getByRole('button', { name: 'Применить', exact: true }).click();

  await expect(alert.getByText('Ошибка валидации', { exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0, { timeout: 8000 });
  await expectInvalidSelector(region, control);
  await expect(control).toContainText('Название');
  await expect(region.getByText('Ответственный, Код', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByLabel('Объект', { exact: true }).selectOption('Order');
  await expect(region.getByText('Ответственный, Код', { exact: true })).toBeVisible();
});

test('field settings keep the select and popup the same width inside the responsive dialog', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1200, height: 900 });
  await open(page, 'Contact', '?option-catalog=1');
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const select = dialog.getByRole('combobox', { name: 'Тип', exact: true });
  const list = page.getByRole('listbox');
  const body = dialog.locator('[data-slot="body"]');
  for (const [width, classicScrollbar] of [
    [1200, false],
    [1200, true],
    [360, true],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    if (classicScrollbar) {
      // Desktop installations can reserve a physical scrollbar rather than overlaying it.
      await page.addStyleTag({
        content: `
        [role=dialog] [data-slot=body] { overflow-y: scroll; scrollbar-gutter: stable; }
        [role=dialog] [data-slot=body]::-webkit-scrollbar { display: block; width: 15px; }
      `,
      });
    }
    await expect(select).toBeVisible();
    await expect(dialog).toHaveCSS('width', width === 1200 ? '660px' : '328px');
    await expect(body).toHaveCSS('padding-left', '10px');
    await expect(body).toHaveCSS('padding-right', '10px');
    const grid = dialog.locator('section.field-settings-grid').first();
    const label = dialog.getByRole('textbox', { name: 'Название', exact: true });
    const key = dialog.getByRole('textbox', { name: 'Ключ', exact: true });
    const trigger = (await select.boundingBox())!;
    const gridBox = (await grid.boundingBox())!;
    const labelBox = (await label.boundingBox())!;
    const keyBox = (await key.boundingBox())!;
    const gutter = await body.evaluate(
      (element) => element.getBoundingClientRect().width - element.clientWidth,
    );
    const dialogBox = (await dialog.boundingBox())!;
    expect(gridBox.x - dialogBox.x).toBe(10);
    expect(gridBox.width).toBe(dialogBox.width - 20 - gutter);
    if (classicScrollbar) expect(gutter).toBe(15);
    const columns = width === 1200 ? 4 : 2;
    expect(trigger.width).toBeCloseTo((2 * gridBox.width) / columns - 10, 1);
    expect(labelBox.x - gridBox.x).toBe(5);
    expect(labelBox.width).toBe(trigger.width);
    expect(keyBox.width).toBe(trigger.width);
    const enumEditor = dialog.locator('.enum-options-editor').first();
    await expect(enumEditor).toHaveCSS('width', `${gridBox.width}px`);
    const color = enumEditor.getByRole('button', { name: 'Цвет нового варианта' });
    expect((await color.boundingBox())!.x - (await enumEditor.boundingBox())!.x).toBe(5);
    if (width === 1200) {
      expect(keyBox.y).toBe(labelBox.y);
      expect(keyBox.x - labelBox.x - labelBox.width).toBe(10);
      expect(gridBox.x + gridBox.width - keyBox.x - keyBox.width).toBe(5);
    } else {
      expect(keyBox.x).toBe(labelBox.x);
      expect(keyBox.y).toBeGreaterThan(labelBox.y);
    }
    await select.click();
    await expect(list).toBeVisible();
    const options = (await list.boundingBox())!;
    await expect.poll(async () => (await list.boundingBox())!.width).toBeCloseTo(trigger.width, 0);
    expect(options.x + options.width).toBeLessThanOrEqual(width);
    await page.keyboard.press('Escape');
  }
  await choose(page, dialog.getByRole('combobox', { name: 'Источник вариантов' }), 'Urgency');
  const readOnly = dialog.locator('.enum-options-editor').first();
  const color = readOnly.getByRole('button', { name: 'Цвет варианта 1' });
  await expect(color).toBeDisabled();
  expect((await color.boundingBox())!.x - (await readOnly.boundingBox())!.x).toBe(5);
});

test('object ownership: legacy Contact enables, disables and reuses the same assignment field', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1100 });
  await open(page);
  const enabled = page
    .locator('[data-object-ownership]')
    .getByRole('checkbox', { name: 'Ответственный', exact: true });
  await expect(enabled).not.toBeChecked();
  await enabled.check();
  await expect
    .poll(
      async () =>
        (await snapshot(page)).entities.find((item) => item.key === 'Contact')?.access?.ownerField,
    )
    .toBe('assignee');
  const first = (await snapshot(page)).entities.find((item) => item.key === 'Contact')!;
  expect(first.relations?.['assignee']).toMatchObject({
    sourceField: 'assignee',
    target: 'User',
    kind: 'many_to_one',
  });
  await page.getByRole('tab', { name: 'Доступ', exact: true }).click();
  await page.getByRole('button', { name: 'Изменить', exact: true }).click();
  await page.locator('.permission-matrix').getByRole('combobox').first().click();
  await expect(page.getByRole('option', { name: 'Свои', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: 'Общие', exact: true }).click();
  await enabled.uncheck();
  await expect
    .poll(
      async () =>
        (await snapshot(page)).entities.find((item) => item.key === 'Contact')?.access?.ownerField,
    )
    .toBeUndefined();
  const disabled = (await snapshot(page)).entities.find((item) => item.key === 'Contact')!;
  expect(disabled.fields['assignee']).toEqual(first.fields['assignee']);
  expect(disabled.relations).toEqual(first.relations);
  await enabled.check();
  await expect
    .poll(
      async () =>
        (await snapshot(page)).entities.find((item) => item.key === 'Contact')?.access?.ownerField,
    )
    .toBe('assignee');
  await page.reload();
  await expect(enabled).toBeChecked();
  expect((await snapshot(page)).entities.find((item) => item.key === 'Contact')!.relations).toEqual(
    first.relations,
  );
  await page.screenshot({ path: info.outputPath('contact-owner-setting.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('relation sides: real defaults and reverse edits survive reload in one canonical declaration', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1600, height: 1100 });
  await open(page, 'Order');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить связь', exact: true }).click();
  await choose(
    page,
    page.getByRole('combobox', { name: 'Тип связи', exact: true }),
    'Многие ко многим',
  );
  await choose(
    page,
    page.getByRole('combobox', { name: 'Целевой объект', exact: true }),
    'Service Items',
  );
  const orders = side(page, 'Orders');
  const services = side(page, 'Service Items');
  await expect(orders.getByRole('textbox', { name: 'Ключ связи', exact: true })).toHaveValue(
    'serviceItems',
  );
  await expect(orders.getByRole('textbox', { name: 'Ключ поля', exact: true })).toHaveValue(
    'serviceItems',
  );
  await expect(orders.getByRole('textbox', { name: 'Название поля', exact: true })).toHaveValue(
    'Service Items',
  );
  await expect(services.getByRole('textbox', { name: 'Ключ связи', exact: true })).toHaveValue(
    'orders',
  );
  await expect(services.getByRole('textbox', { name: 'Ключ поля', exact: true })).toHaveValue(
    'orders',
  );
  await orders.getByRole('textbox', { name: 'Ключ связи', exact: true }).fill('lineItems');
  await orders.getByRole('textbox', { name: 'Ключ поля', exact: true }).fill('includedServices');
  await services.getByRole('textbox', { name: 'Ключ связи', exact: true }).fill('purchases');
  await page.screenshot({
    path: info.outputPath('relation-create-three-columns.png'),
    fullPage: true,
  });
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Добавить связь', exact: true })
    .click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect
    .poll(
      async () =>
        (await snapshot(page)).entities.find((item) => item.key === 'Order')?.relations?.[
          'lineItems'
        ]?.targetKey,
    )
    .toBe('purchases');
  await page.getByLabel('Объект', { exact: true }).selectOption('ServiceItem');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  await page
    .locator('tbody tr')
    .filter({ hasText: 'orders' })
    .getByRole('button', { name: 'Orders', exact: true })
    .click();
  await expect(page.getByRole('dialog').locator('fieldset').first().locator('legend')).toHaveText(
    'Service Items',
  );
  await expect(services.getByRole('textbox', { name: 'Ключ поля', exact: true })).toBeDisabled();
  await expect(services.getByRole('textbox', { name: 'Ключ связи', exact: true })).toBeDisabled();
  await services
    .getByRole('textbox', { name: 'Название поля', exact: true })
    .fill('Заказы на услугу');
  await services
    .getByRole('checkbox', { name: 'Разрешить создание связанных записей', exact: true })
    .uncheck();
  await services
    .getByRole('checkbox', { name: 'Показывать в секции карточки: Service Items', exact: true })
    .check();
  await page.getByRole('dialog').getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await snapshot(page)).entities.find((item) => item.key === 'Order')?.relations?.[
          'lineItems'
        ]?.targetKey,
    )
    .toBe('purchases');
  await page.reload();
  await page.getByLabel('Объект', { exact: true }).selectOption('ServiceItem');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody tr')).toContainText('purchases');
  await expect(page.locator('tbody tr')).toContainText('Заказы на услугу');
  const bundle = await snapshot(page);
  const owner = bundle.entities.find((item) => item.key === 'Order')!;
  const target = bundle.entities.find((item) => item.key === 'ServiceItem')!;
  expect(Object.keys(owner.relations!)).toEqual(['assignee', 'lineItems']);
  expect(owner.relations!['lineItems']).toEqual({
    kind: 'many_to_many',
    sourceField: 'includedServices',
    target: 'ServiceItem',
    targetKey: 'purchases',
    targetField: 'orders',
  });
  expect(target.relations).toBeUndefined();
  expect(target.fields['orders']!.config?.['allowCreate']).toBe(false);
  expect(
    bundle.layouts
      .find((layout) => layout.entity === 'ServiceItem')
      ?.tabs?.flatMap((tab) => tab.widgets)
      .find((widget) => widget.kind === 'relation')?.field,
  ).toBe('orders');
  await page.screenshot({ path: info.outputPath('relation-incoming-table.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('incoming User relation: attaches a missing field while preserving assignment identity', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await open(page, 'User');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  const row = page.locator('tbody tr').filter({ hasText: 'assignedOrders' });
  await expect(row).toContainText('Нет поля');
  await row.getByRole('button', { name: 'Orders', exact: true }).click();
  const users = side(page, 'Users');
  await expect(users.getByRole('textbox', { name: 'Ключ поля', exact: true })).toBeEnabled();
  await users.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  await expect(users.getByRole('textbox', { name: 'Ключ поля', exact: true })).toHaveValue(
    'orders',
  );
  await page.getByRole('dialog').getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await snapshot(page)).entities.find((item) => item.key === 'Order')?.relations?.[
          'assignee'
        ]?.targetField,
    )
    .toBe('orders');
  await page.reload();
  await page.getByLabel('Объект', { exact: true }).selectOption('User');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  await expect(page.locator('tbody tr').filter({ hasText: 'assignedOrders' })).not.toContainText(
    'Нет поля',
  );
  const bundle = await snapshot(page);
  expect(bundle.entities.find((item) => item.key === 'Order')!.access?.ownerField).toBe('assignee');
  expect(bundle.entities.find((item) => item.key === 'User')!.fields['orders']).toMatchObject({
    type: 'relation_many',
    storage: 'relation',
  });
  expect(Object.keys(bundle.entities.find((item) => item.key === 'User')!.relations!)).toEqual([
    'contact',
  ]);
  await page.screenshot({ path: info.outputPath('user-inverse-endpoint.png'), fullPage: true });
});

test('polymorphic sides: independent target defaults and ordinary inverse settings survive publication and reload', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1600, height: 1100 });
  await open(page, 'ServiceItem');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить связь', exact: true }).first().click();
  await choose(
    page,
    page.getByRole('combobox', { name: 'Тип связи', exact: true }),
    'Полиморфная связь с одной записью',
  );
  await page.getByRole('combobox', { name: 'Допустимые типы', exact: true }).click();
  await page.getByRole('option', { name: 'Orders', exact: true }).click();
  await page.getByRole('option', { name: 'Projects', exact: true }).click();
  await page.keyboard.press('Escape');
  const services = side(page, 'Service Items');
  await expect(services.getByRole('textbox', { name: 'Ключ связи', exact: true })).toHaveValue(
    'order',
  );
  await expect(services.getByRole('textbox', { name: 'Название поля', exact: true })).toHaveValue(
    'Order',
  );
  await services.getByRole('textbox', { name: 'Ключ связи', exact: true }).fill('parentLink');
  await services.getByRole('textbox', { name: 'Ключ поля', exact: true }).fill('parent');
  const orders = side(page, 'Orders');
  await expect(orders.getByRole('textbox', { name: 'Ключ связи', exact: true })).toHaveValue(
    'serviceItems',
  );
  await expect(orders.getByRole('textbox', { name: 'Ключ поля', exact: true })).toHaveValue(
    'serviceItems',
  );
  await expect(orders.getByRole('textbox', { name: 'Название поля', exact: true })).toHaveValue(
    'Service Items',
  );
  await choose(
    page,
    page.getByRole('combobox', { name: 'Обратная сторона', exact: true }),
    'Projects',
  );
  const projects = side(page, 'Projects');
  await expect(projects.getByRole('textbox', { name: 'Ключ поля', exact: true })).toHaveValue(
    'serviceItems',
  );
  await projects.getByRole('textbox', { name: 'Ключ связи', exact: true }).fill('projectServices');
  await projects.getByRole('textbox', { name: 'Ключ поля', exact: true }).fill('lineItems');
  await projects
    .getByRole('textbox', { name: 'Название поля', exact: true })
    .fill('Работы проекта');
  await choose(
    page,
    page.getByRole('combobox', { name: 'Обратная сторона', exact: true }),
    'Orders',
  );
  await expect(orders.getByRole('textbox', { name: 'Ключ поля', exact: true })).toHaveValue(
    'serviceItems',
  );
  await page.screenshot({ path: info.outputPath('polymorphic-three-columns.png'), fullPage: true });
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Добавить связь', exact: true })
    .click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect
    .poll(
      async () =>
        (await snapshot(page)).entities.find((entity) => entity.key === 'ServiceItem')?.relations?.[
          'parentLink'
        ]?.targetEndpoints,
    )
    .toEqual({
      Order: { key: 'serviceItems', field: 'serviceItems' },
      Project: { key: 'projectServices', field: 'lineItems' },
    });
  await page.getByLabel('Объект', { exact: true }).selectOption('Order');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  await page
    .locator('tbody tr')
    .filter({ hasText: 'serviceItems' })
    .getByRole('button', { name: 'Service Items', exact: true })
    .click();
  await expect(page.getByRole('dialog').locator('fieldset').first().locator('legend')).toHaveText(
    'Orders',
  );
  await expect(orders.getByRole('textbox', { name: 'Ключ связи', exact: true })).toBeDisabled();
  await expect(orders.getByRole('textbox', { name: 'Ключ поля', exact: true })).toBeDisabled();
  await expect(services.getByRole('textbox', { name: 'Ключ связи', exact: true })).toBeDisabled();
  await page.getByRole('combobox', { name: 'Допустимые типы', exact: true }).click();
  await expect(page.getByRole('option', { name: 'Orders', exact: true })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.keyboard.press('Escape');
  await orders
    .getByRole('textbox', { name: 'Название поля', exact: true })
    .fill('Работы по заказу');
  await orders
    .getByRole('checkbox', { name: 'Разрешить создание связанных записей', exact: true })
    .uncheck();
  await orders
    .getByRole('checkbox', { name: 'Показывать в секции карточки: Orders', exact: true })
    .check();
  await page.screenshot({
    path: info.outputPath('polymorphic-incoming-settings.png'),
    fullPage: true,
  });
  await page.getByRole('dialog').getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.reload();
  await page.getByLabel('Объект', { exact: true }).selectOption('Order');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  await expect(page.locator('tbody tr').filter({ hasText: 'serviceItems' })).toContainText(
    'Работы по заказу',
  );
  const bundle = await snapshot(page);
  const owner = bundle.entities.find((entity) => entity.key === 'ServiceItem')!;
  expect(Object.keys(owner.relations!)).toEqual(['parentLink']);
  expect(
    bundle.entities.find((entity) => entity.key === 'Order')!.fields['serviceItems'],
  ).toMatchObject({ type: 'relation_many', config: { allowCreate: false } });
  expect(
    bundle.entities.find((entity) => entity.key === 'Project')!.fields['lineItems']?.type,
  ).toBe('relation_many');
  expect(bundle.entities.find((entity) => entity.key === 'Project')!.relations).toBeUndefined();
  expect(bundle.translations['ru']!.entities['Project']!.fields['lineItems']).toBe(
    'Работы проекта',
  );
  expect(
    bundle.layouts
      .find((layout) => layout.entity === 'Order')
      ?.tabs?.flatMap((tab) => tab.widgets)
      .some((widget) => widget.kind === 'relation' && widget.field === 'serviceItems'),
  ).toBe(true);
  expect(errors).toEqual([]);
});

test('legacy polymorphic incoming configuration adds missing endpoints without replacing the canonical source', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1600, height: 1100 });
  await page.goto(`${fixture}/tests/fixtures/object-relations.html?legacy-polymorphic=1`);
  await page.getByLabel('Объект', { exact: true }).selectOption('Order');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  const row = page.locator('tbody tr').filter({ hasText: 'serviceItems' });
  await expect(row).toContainText('Нет поля');
  await row.getByRole('button', { name: 'Service Items', exact: true }).click();
  const orders = side(page, 'Orders');
  await expect(orders.getByRole('textbox', { name: 'Ключ связи', exact: true })).toBeDisabled();
  await expect(orders.getByRole('textbox', { name: 'Ключ связи', exact: true })).toHaveValue(
    'serviceItems',
  );
  await expect(orders.getByRole('textbox', { name: 'Ключ поля', exact: true })).toHaveValue(
    'serviceItems',
  );
  await orders.getByRole('textbox', { name: 'Ключ поля', exact: true }).fill('orderServices');
  await choose(
    page,
    page.getByRole('combobox', { name: 'Обратная сторона', exact: true }),
    'Projects',
  );
  await expect(page.getByRole('dialog').locator('fieldset').first().locator('legend')).toHaveText(
    'Projects',
  );
  await side(page, 'Projects')
    .getByRole('textbox', { name: 'Название поля', exact: true })
    .fill('Услуги проекта');
  await expect(
    side(page, 'Service Items').getByRole('textbox', { name: 'Ключ поля', exact: true }),
  ).toHaveValue('context');
  await expect(
    side(page, 'Service Items').getByRole('textbox', { name: 'Ключ связи', exact: true }),
  ).toBeDisabled();
  await page.getByRole('dialog').getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.reload();
  await page.getByLabel('Объект', { exact: true }).selectOption('Project');
  await page.getByRole('tab', { name: 'Связи', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody tr')).toContainText('Услуги проекта');
  const bundle = await snapshot(page);
  expect(bundle.entities.find((entity) => entity.key === 'ServiceItem')!.relations).toEqual({
    contextLink: {
      kind: 'polymorphic_to_one',
      sourceField: 'context',
      allowedTargets: ['Order', 'Project'],
      targetEndpoints: {
        Order: { key: 'serviceItems', field: 'orderServices' },
        Project: { key: 'serviceItems', field: 'serviceItems' },
      },
    },
  });
  await page.screenshot({
    path: info.outputPath('polymorphic-upgraded-incoming.png'),
    fullPage: true,
  });
});

test('generated field settings explain when a fill job requires saving first', async ({ page }) => {
  await open(page);
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const fill = dialog.getByRole('button', { name: 'Применить для всех', exact: true });
  const reason = dialog.getByRole('status').filter({ hasText: 'Сначала сохраните поле' });
  const jobPath = '**/api/operations/jobs/generated-field-fills';
  const jobs: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/operations/jobs/generated-field-fills')
      jobs.push(request.method());
  });
  const blocked = async () => {
    await expect(fill).toBeVisible();
    await fill.click();
    await expect(reason).toBeVisible();
    expect(jobs).toHaveLength(0);
  };
  const create = async (label: string, key: string, type: string) => {
    await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Название', exact: true }).fill(label);
    await dialog.getByRole('textbox', { name: 'Ключ', exact: true }).fill(key);
    await choose(page, dialog.getByRole('combobox', { name: 'Тип', exact: true }), type);
    await expect(dialog.getByText('Редактирование', { exact: true })).toHaveCount(0);
    await blocked();
  };
  const save = async () => {
    await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(dialog).toBeHidden();
  };

  await create('Внешний идентификатор', 'externalUuid', 'UUID');
  const version = dialog.getByRole('combobox', { name: 'Версия UUID' });
  await expect(version).toHaveText('4');
  await choose(page, version, '7');
  await expect(dialog.getByRole('checkbox', { name: 'Уникальный', exact: true })).toBeChecked();
  await save();
  const savedUuidEntity = (await snapshot(page)).entities.find(
    (entity) => entity.key === 'Contact',
  );
  expect(savedUuidEntity?.fields['externalUuid']).toMatchObject({
    type: 'uuid',
    editability: 'read_only',
    config: { version: 7, unique: true },
  });
  expect(savedUuidEntity?.indexes ?? []).not.toContainEqual(
    expect.objectContaining({ fields: ['externalUuid'], unique: true }),
  );

  await create('Порядковый номер', 'serialNumber', 'Нумератор');
  await dialog.getByRole('textbox', { name: 'Префикс', exact: true }).fill('CRM-');
  await dialog.getByRole('textbox', { name: 'Постфикс', exact: true }).fill('-26');
  await dialog.getByRole('textbox', { name: 'Минимальное число цифр', exact: true }).fill('4');
  await dialog.getByRole('textbox', { name: 'Начальное число', exact: true }).fill('42');
  const preview = dialog.getByRole('textbox', { name: 'Предпросмотр' });
  await expect(preview).toBeDisabled();
  await expect(preview).toHaveValue('CRM-0042-26');
  await save();
  await page.getByRole('button', { name: 'Порядковый номер', exact: true }).click();
  await expect(fill).toBeVisible();
  const prefix = dialog.getByRole('textbox', { name: 'Префикс', exact: true });
  await prefix.fill('NEW-');
  await blocked();
  await prefix.fill('CRM-');
  await expect(fill).toBeVisible();
  await expect(reason).toBeHidden();

  await page.route(jobPath, (route) =>
    route.fulfill({
      status: 201,
      json: {
        created: true,
        job: {
          id: '00000000-0000-4000-8000-000000000003',
          handler: 'records.fill-generated-field',
          handlerVersion: 1,
          status: 'queued',
          version: 1,
          attempts: 0,
          maxAttempts: 3,
          runAt: '2026-01-01T00:00:00Z',
          createdAt: '2026-01-01T00:00:00Z',
          finishedAt: null,
          failureCode: null,
          effectiveUserId: '00000000-0000-4000-8000-000000000002',
          correlationId: '00000000-0000-4000-8000-000000000004',
        },
      },
    }),
  );
  const submitted = page.waitForRequest(jobPath);
  await fill.click();
  const request = await submitted;
  expect(request.method()).toBe('POST');
  expect(request.postDataJSON()).toEqual({
    objectKey: 'Contact',
    fieldKey: 'serialNumber',
    idempotencyKey: expect.any(String),
  });
  await expect(page.getByText('Задание поставлено в очередь', { exact: true })).toBeVisible();
});

test('a rollup selects a related decimal expression for its average', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/object-relations.html?expression-rollup`);
  await page.getByLabel('Объект', { exact: true }).selectOption('Order');
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await choose(
    page,
    dialog.getByRole('combobox', { name: 'Тип', exact: true }),
    'Агрегация по связи',
  );
  await dialog.getByRole('textbox', { name: 'Название', exact: true }).fill('Средняя цена');
  await dialog.getByRole('textbox', { name: 'Ключ', exact: true }).fill('meanPrice');
  await choose(
    page,
    dialog.getByRole('combobox', { name: 'Операция агрегации', exact: true }),
    'Среднее',
  );
  const relation = dialog.getByRole('button', { name: 'Источник данных', exact: true });
  await relation.click();
  const options = page.getByRole('listbox');
  await page.locator('input[role="combobox"][aria-expanded="true"]').fill('Работы по заказу');
  await expect(options.getByRole('option')).toHaveCount(1);
  await options.getByRole('option', { name: 'Работы по заказу' }).click();
  await choose(page, dialog.getByRole('button', { name: 'Поле', exact: true }), 'Цена без налога');
  await expect(dialog.getByText('Тип результата: Дробное число')).toBeVisible();
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(
    (await snapshot(page)).entities.find((entity) => entity.key === 'Order')!.fields['meanPrice']
      ?.config?.['calculation'],
  ).toMatchObject({ aggregate: 'avg', path: 'serviceItems.netPrice' });
});

test('an unpublished expression explains background recalculation without moving the buttons', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await choose(page, dialog.getByRole('combobox', { name: 'Тип', exact: true }), 'Выражение');
  const rebuild = dialog.getByRole('button', { name: 'Пересчитать все', exact: true });
  const save = dialog.getByRole('button', { name: 'Сохранить', exact: true });
  // The preview adds a line to the centered dialog independently of the tooltip.
  await expect(dialog.locator('output')).toHaveText(/\d/);
  const before = await save.boundingBox();
  const requests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/operations/jobs/calculation-rebuilds')
      requests.push(request.method());
  });
  await rebuild.click();
  await expect(page.getByRole('tooltip')).toContainText('Сохраните поле с текущим выражением');
  await expect(dialog.locator('p[role="status"]')).toHaveCount(0);
  expect(await save.boundingBox()).toEqual(before);
  expect(requests).toEqual([]);
});

for (const width of [1440, 390]) {
  test(`expression text and inline tags align with an ordinary admin input at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page);
    await page.getByRole('tab', { name: 'Поля', exact: true }).click();
    await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await choose(page, dialog.getByRole('combobox', { name: 'Тип', exact: true }), 'Выражение');
    await page.evaluate(() => (document.documentElement.dataset['theme'] = 'dark'));

    const text = 'ФМВФМВФМВ';
    const ordinary = dialog.getByRole('textbox', { name: 'Название', exact: true });
    const frame = dialog.getByRole('group', { name: 'Выражение', exact: true });
    const editor = frame.getByRole('textbox');
    const tag = editor.getByRole('button', { name: 'Номер', exact: true });
    await ordinary.fill(text);
    await editor.press('End');
    await page.keyboard.insertText(text);
    await expect(tag).toBeVisible();
    await expect(editor).toContainText(text);

    const inputStyle = await ordinary.evaluate((input) => {
      const style = getComputedStyle(input);
      return {
        family: style.fontFamily,
        size: style.fontSize,
        weight: style.fontWeight,
        lineHeight: style.lineHeight,
        textInset: parseFloat(style.paddingTop),
        height: input.getBoundingClientRect().height,
      };
    });
    expect(
      await editor.evaluate((input) => {
        const style = getComputedStyle(input);
        const frame = input.closest('.expression-input')!.getBoundingClientRect();
        const line = input.querySelector('p')!.getBoundingClientRect();
        return {
          family: style.fontFamily,
          size: style.fontSize,
          weight: style.fontWeight,
          lineHeight: style.lineHeight,
          textInset: line.top - frame.top,
          height: frame.height,
        };
      }),
    ).toEqual(inputStyle);

    const position = await editor.locator('p').evaluate((line) => {
      const range = document.createRange();
      range.selectNodeContents(line.querySelector('.expression-inline-tag button')!);
      const badge = range.getBoundingClientRect();
      const adjacent = [...line.childNodes].find((node) => node.nodeType === Node.TEXT_NODE)!;
      range.selectNodeContents(adjacent);
      const adjacentText = range.getBoundingClientRect();
      return {
        badgeCenter: badge.top + badge.height / 2,
        textCenter: adjacentText.top + adjacentText.height / 2,
      };
    });
    expect(Math.abs(position.badgeCenter - position.textCenter)).toBeLessThanOrEqual(3);

    await editor.fill(text.repeat(60));
    expect((await frame.boundingBox())!.height).toBeGreaterThan(inputStyle.height);
  });
}

test('a published legacy Formula retains elapsedSeconds and its source format', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/object-relations.html?legacy-formula`);
  await page.getByLabel('Объект', { exact: true }).selectOption('Contact');
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Длительность', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const editor = dialog.getByRole('textbox', { name: 'Выражение', exact: true });
  await expect(editor).toHaveText('elapsedSeconds(datetimeValue("2026-12-07T10:00:00Z"))');
  await expect(editor.locator('[data-type="expressionToken"]')).toHaveCount(1);
  const source = 'elapsedSeconds( datetimeValue( "2026-12-07T10:00:00Z" ) ) + 1';
  await editor.fill(source);
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dialog).toBeHidden();
  const contact = (await snapshot(page)).entities.find((entity) => entity.key === 'Contact');
  expect(contact?.fields['duration']?.formula).toEqual({ enabled: true, expression: source });
});

test('a single expression block previews numeric and date values', async ({ page }) => {
  await open(page);
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await choose(page, dialog.getByRole('combobox', { name: 'Тип', exact: true }), 'Выражение');
  const control = dialog.getByRole('group', { name: 'Выражение', exact: true });
  const editor = control.getByRole('textbox');
  const surface = control.locator(':scope > [data-slot="root"]');
  const fx = control.getByRole('button', { name: 'Режим выражения всегда включён' });
  await page.evaluate(() => (document.documentElement.dataset['theme'] = 'dark'));
  const tag = editor.locator('.expression-inline-tag');
  await expect(tag.getByRole('button')).toHaveCount(1);
  await expect(tag.getByRole('button', { name: 'Номер', exact: true })).toBeVisible();
  await editor.press('End');
  await editor.press('Backspace');
  await expect(tag).toHaveCount(0);
  await editor.fill('{{ 2 + 3 }}');
  await expect(dialog.locator('output')).toHaveText('5.000000000000');
  await expect(editor).toHaveCSS(
    'caret-color',
    await editor.evaluate((el) => getComputedStyle(el).color),
  );
  const validStroke = await surface.evaluate((el) => getComputedStyle(el).boxShadow);
  await editor.fill('2 +');
  await expect(editor).toHaveAttribute('aria-invalid', 'true');
  await expect(editor).toHaveCSS('box-shadow', 'none');
  const invalidStroke = await surface.evaluate((el) => getComputedStyle(el).boxShadow);
  expect(invalidStroke).not.toBe(validStroke);
  await expect(fx).toHaveClass(/ring-error/);
  await editor.blur();
  await expect(surface).toHaveCSS('box-shadow', invalidStroke);
  await expect(control).toHaveCSS('outline-style', 'none');
  await expect(control).toHaveCSS('box-shadow', 'none');
  await editor.fill('{{ DATE(2024;1;2) }}');
  await expect(dialog.locator('output')).toHaveText('2024-01-02');
  await expect(fx).not.toHaveClass(/ring-error/);
  await editor.fill('{{ 2 / 0 }}');
  await expect(dialog.getByRole('alert')).toHaveText(
    'Не удалось вычислить выражение на значениях предпросмотра.',
  );
});

test('the expression catalog opens searchable submenus under the field', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await open(page, 'Order');
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await choose(page, dialog.getByRole('combobox', { name: 'Тип', exact: true }), 'Выражение');
  const insert = dialog.getByRole('button', { name: 'Выражение: вставить поле', exact: true });
  const catalog = page.locator('.expression-catalog');
  const group = dialog.getByRole('group', { name: 'Выражение', exact: true });
  const search = catalog.getByRole('searchbox', { name: 'Поиск поля или результата', exact: true });
  await insert.click();
  await expect(catalog).toHaveCSS('opacity', '1');
  const bounds = (await group.boundingBox())!;
  const popup = (await catalog.boundingBox())!;
  expect(Math.abs(popup.x - bounds.x)).toBeLessThan(2);
  expect(popup.y - bounds.y - bounds.height).toBeCloseTo(5, 0);

  const functions = catalog.getByRole('menuitem', { name: 'Функции', exact: true });
  await functions.focus();
  await functions.press('ArrowRight');
  const math = page.getByRole('menuitem', { name: 'Математические', exact: true });
  await math.focus();
  await math.press('ArrowRight');
  const round = page.getByRole('menuitem', { name: 'ROUND(…)', exact: true });
  await expect(round).toBeVisible();
  await expect(catalog.getByRole('menuitem', { name: 'ROUND(…)', exact: true })).toHaveCount(0);
  await expect(search).toBeVisible();
  const mathMenu = page.getByRole('menu', { name: 'Математические', exact: true });
  const viewport = mathMenu.locator('[data-slot="viewport"]');
  const scrollbar = mathMenu.locator('[data-menu-scrollbar]');
  await expect(viewport).toHaveCSS('scrollbar-width', 'none');
  await viewport.evaluate((element) => {
    element.scrollTop += 120;
  });
  await expect(scrollbar).toHaveCSS('opacity', '1');
  await expect(scrollbar).toHaveCSS('opacity', '0');

  await catalog.getByRole('menuitem', { name: 'Дата и время', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Год', exact: true })).toBeVisible();
  await catalog.getByRole('menuitem', { name: 'Поля записи', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ответственный', exact: true }).click();
  const name = page.getByRole('menuitem', { name: 'Имя', exact: true });
  await expect(name).toBeVisible();
  await name.click();
  const fieldTag = dialog
    .locator('.expression-inline-tag')
    .getByRole('button', { name: 'Имя', exact: true });
  await expect(fieldTag).toHaveAttribute('title', 'Ответственный → Имя');
  await expect(search).toBeHidden();

  await insert.click();
  await search.fill('Ответственный → Имя');
  await expect(
    catalog.getByRole('menuitem', { name: 'Поля записи → Ответственный → Имя', exact: true }),
  ).toBeVisible();
  await search.press('Escape');

  const tagSettings = page.getByRole('dialog', { name: 'Настроить тег' });
  await fieldTag.click();
  await expect(tagSettings.getByRole('button', { name: 'Поле', exact: true })).toHaveText(
    'Ответственный → Имя',
  );
  const mode = tagSettings.getByRole('combobox', { name: 'Режим Lookup', exact: true });
  await choose(page, mode, 'Копировать при смене связи');
  await tagSettings.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await fieldTag.click();
  await expect(mode).toHaveText('Копировать при смене связи');
});

test('a field rule can explicitly select and retain the new calculation rules', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  const fieldDialog = page.getByRole('dialog');
  await fieldDialog.getByRole('textbox', { name: 'Название', exact: true }).fill('Видимость');
  await fieldDialog.getByRole('textbox', { name: 'Ключ', exact: true }).fill('visibilityCheck');
  await fieldDialog.getByRole('button', { name: 'Скрыть, если', exact: true }).click();
  const rule = page.getByRole('dialog', { name: 'Скрыть, если', exact: true });
  await chooseSubject(page, rule, 'Название');
  await rule.getByRole('button', { name: 'Подставить значение', exact: true }).click();
  const picker = rule.getByRole('button', { name: '{{ выражение }}: вставить поле', exact: true });
  await picker.click();
  await page.getByRole('menuitem', { name: 'Использовать новые правила вычисления' }).click();
  const expression = rule.getByRole('textbox', {
    name: '{{ выражение }}: текст выражения',
    exact: true,
  });
  const source = 'concat("prefix", null)';
  await expression.fill(source);
  await rule.getByRole('button', { name: 'Применить', exact: true }).click();
  await fieldDialog.getByRole('button', { name: /^Скрыть, если/ }).click();
  await expect(expression).toHaveText(source);
  await picker.click();
  await expect(
    page.getByRole('menuitem', { name: 'Использовать прежние правила вычисления' }),
  ).toBeVisible();
  await picker.press('Escape');
  await rule.getByRole('button', { name: 'Применить', exact: true }).click();
  await fieldDialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(fieldDialog).toBeHidden();
  const contact = (await snapshot(page)).entities.find((entity) => entity.key === 'Contact');
  expect(contact?.fields['visibilityCheck']?.rules?.visible).toEqual([
    { field: 'name', op: 'eq', value: { $expr: { source, version: 2 } } },
  ]);
});

for (const example of [
  { entity: 'Order', menu: ['Ответственный', 'Имя'], operand: { $field: 'assignee.displayName' } },
  {
    entity: 'ServiceItem',
    menu: ['context', 'Project', 'Название'],
    operand: { $field: 'context.name', $object: 'Project' },
  },
]) {
  test(`a field validation keeps its related operand on ${example.entity} and requires the rejection reason`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${fixture}/tests/fixtures/object-relations.html?legacy-polymorphic=1`);
    await page.getByLabel('Объект', { exact: true }).selectOption(example.entity);
    await page.getByRole('tab', { name: 'Поля', exact: true }).click();
    await page.getByRole('button', { name: 'Название', exact: true }).click();
    const fieldDialog = page.getByRole('dialog');
    const options = fieldDialog.getByRole('region', { name: 'Условные правила поля' });
    const triggers = options.getByRole('button', { name: /если$/ });
    await expect(triggers).toHaveCount(4);
    for (const width of [1200, 360]) {
      await page.setViewportSize({ width, height: 900 });
      const name = fieldDialog.getByRole('textbox', { name: 'Название', exact: true });
      await expect
        .poll(async () => {
          const nameWidth = (await name.boundingBox())!.width;
          return triggers.evaluateAll(
            (items, expected) => items.map((item) => item.getBoundingClientRect().width - expected),
            nameWidth,
          );
        })
        .toEqual([0, 0, 0, 0]);
    }
    await page.setViewportSize({ width: 1200, height: 900 });
    await fieldDialog.getByRole('button', { name: 'Некорректно, если', exact: true }).click();
    const rule = page.getByRole('dialog', { name: 'Некорректно, если', exact: true });
    await rule.getByRole('button', { name: 'Подставить значение', exact: true }).click();
    await chooseMenuPath(
      page,
      rule.getByRole('button', { name: '{{ выражение }}: вставить поле', exact: true }),
      ...example.menu,
    );
    await rule.getByRole('button', { name: 'Применить', exact: true }).click();
    await fieldDialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
    const message = fieldDialog.getByRole('textbox', { name: 'Сообщение при отказе' });
    await expect(message).toHaveAttribute('aria-invalid', 'true');
    await expect(
      page.getByRole('alert').filter({ hasText: 'Укажите причину отказа' }),
    ).toBeVisible();
    const reason = 'Названия не должны совпадать.';
    await message.fill(reason);
    await fieldDialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(fieldDialog).toBeHidden();
    await expect
      .poll(
        async () =>
          (await snapshot(page)).entities.find((entity) => entity.key === example.entity)?.fields[
            'name'
          ]?.rules?.validation,
      )
      .toEqual({
        invalidWhen: [{ field: 'name', op: 'eq', value: example.operand }],
        message: reason,
      });
    await page.reload();
    await page.getByLabel('Объект', { exact: true }).selectOption(example.entity);
    await page.getByRole('tab', { name: 'Поля', exact: true }).click();
    await page.getByRole('button', { name: 'Название', exact: true }).click();
    await expect(message).toHaveValue(reason);
    await fieldDialog.getByRole('button', { name: 'Удалить условие: Некорректно, если' }).click();
    await fieldDialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(fieldDialog).toBeHidden();
    expect(
      (await snapshot(page)).entities.find((entity) => entity.key === example.entity)?.fields[
        'name'
      ]?.rules?.validation,
    ).toBeUndefined();
  });
}

test('invalid-if groups keep the owner field fixed and create versioned expression operands', async ({
  page,
}) => {
  await open(page);
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  const fieldDialog = page.getByRole('dialog');
  await fieldDialog
    .getByRole('textbox', { name: 'Название', exact: true })
    .fill('Проверяемое поле');
  await fieldDialog.getByRole('textbox', { name: 'Ключ', exact: true }).fill('candidate');
  const fieldType = fieldDialog.getByRole('combobox', { name: 'Тип', exact: true });
  const invalidIf = fieldDialog.getByRole('button', { name: 'Некорректно, если', exact: true });
  for (const unsupported of ['Массив строк', 'Массив ссылок']) {
    await choose(page, fieldType, unsupported);
    await expect(invalidIf).toHaveCount(0);
  }
  await choose(page, fieldType, 'Строка');
  await invalidIf.click();
  const rule = page.getByRole('dialog', { name: 'Некорректно, если', exact: true });
  await choose(page, rule.getByRole('combobox').first(), 'ИЛИ — любое условие');
  await expect(rule.getByRole('button', { name: 'Поле', exact: true })).toHaveText(
    'Проверяемое поле',
  );
  const leftSource =
    'concat(ref("currentRecord.values.candidate"), "currentRecord.values.candidate")';
  await editSubjectExpression(page, rule, leftSource);
  await rule.getByRole('button', { name: 'Подставить значение', exact: true }).click();
  const source = 'concat("prefix", null)';
  await rule
    .getByRole('textbox', { name: '{{ выражение }}: текст выражения', exact: true })
    .fill(source);
  await rule.getByRole('button', { name: 'Применить', exact: true }).click();
  await fieldDialog.getByRole('textbox', { name: 'Ключ', exact: true }).fill('candidateFinal');
  const reason = 'Значение зарезервировано.';
  await fieldDialog.getByRole('textbox', { name: 'Сообщение при отказе' }).fill(reason);
  await fieldDialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(fieldDialog).toBeHidden();
  const field = (await snapshot(page)).entities.find((entity) => entity.key === 'Contact')?.fields[
    'candidateFinal'
  ];
  expect(field?.rules?.validation).toEqual({
    invalidWhen: [
      {
        logic: 'or',
        filters: [
          {
            field: 'candidateFinal',
            left: {
              $expr: { source: leftSource.replace('candidate"', 'candidateFinal"'), version: 2 },
            },
            op: 'eq',
            value: { $expr: { source, version: 2 } },
          },
        ],
      },
    ],
    message: reason,
  });
});

async function chooseMenuPath(page: Page, trigger: Locator, ...path: string[]) {
  let menuTrigger = trigger;
  for (const name of path) {
    await menuTrigger.click();
    const id = await menuTrigger.getAttribute('aria-controls');
    menuTrigger = page.locator(`[id="${id}"]`).getByRole('menuitem', { name, exact: true });
  }
  await menuTrigger.click();
}
async function chooseSubject(page: Page, rule: Locator, ...path: string[]) {
  const trigger = rule.getByRole('button', { name: 'Поле', exact: true });
  await chooseMenuPath(page, trigger, ...path);
  await expect(trigger).toHaveText(path.join(' → '));
}

async function subjectExpression(page: Page, rule: Locator) {
  const caption = 'Редактировать исходный текст выражения';
  await chooseMenuPath(page, rule.getByRole('button', { name: 'Поле', exact: true }), caption);
  return page.getByRole('dialog', { name: caption, exact: true });
}

async function editSubjectExpression(page: Page, rule: Locator, source: string) {
  const expression = await subjectExpression(page, rule);
  await expression.getByRole('textbox', { name: 'Поле', exact: true }).fill(source);
  await expression.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(expression).toBeHidden();
}

test('relation validation offers typed record operands for the relation being edited', async ({
  page,
}) => {
  await open(page, 'Order');
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Ответственный', exact: true }).click();
  const dialog = page.getByRole('dialog');
  for (const label of ['Скрыть, если', 'Обязательно, если', 'Только чтение, если']) {
    await dialog.getByRole('button', { name: label, exact: true }).click();
    const condition = page.getByRole('dialog', { name: label, exact: true });
    await condition.locator('.condition-value input').fill('closed');
    await condition.getByRole('button', { name: 'Применить', exact: true }).click();
  }
  await dialog.getByRole('button', { name: 'Некорректно, если', exact: true }).click();
  const rule = page.getByRole('dialog', { name: 'Некорректно, если', exact: true });
  const left = rule.getByRole('button', { name: 'Поле', exact: true });
  await expect(left.getByTitle('Ответственный → Значение связи')).toHaveText(
    'Ответственный → Значение связи',
  );
  await chooseSubject(page, rule, 'Ответственный', 'Имя');
  await expect(left.getByTitle('Ответственный → Имя')).toBeVisible();
  await chooseSubject(page, rule, 'Ответственный', 'Значение связи');
  await chooseMenuPath(
    page,
    rule.getByRole('button', { name: 'Подставить значение', exact: true }),
    'Ответственный',
  );
  await rule.getByRole('button', { name: 'Применить', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Сообщение при отказе' }).fill('Проверьте назначение.');
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dialog).toBeHidden();
  const field = (await snapshot(page)).entities.find((entity) => entity.key === 'Order')?.fields[
    'assignee'
  ];
  for (const key of ['visible', 'required', 'editable'] as const)
    expect(field?.rules?.[key]).toEqual([{ field: 'name', op: 'eq', value: 'closed' }]);
  expect(field?.rules?.validation?.invalidWhen).toEqual([
    { field: 'assignee', op: 'eq', value: { $field: 'assignee' } },
  ]);
});

for (const example of [
  {
    width: 1200,
    object: 'PaymentItem',
    field: 'serviceItem',
    target: 'Service Item',
    key: 'ServiceItem',
    left: 'dueAmount',
    operator: 'Меньше',
    op: 'lt',
    tree: ['Текущая запись', 'amount'],
    rhs: { $field: 'amount', $scope: 'owner' },
  },
  {
    width: 360,
    object: 'Payment',
    field: 'items',
    target: 'PaymentItem',
    key: 'PaymentItem',
    left: 'amount',
    operator: 'Больше',
    op: 'gt',
    tree: ['serviceItem', 'dueAmount'],
    rhs: { $field: 'serviceItem.dueAmount' },
  },
]) {
  test(`a relation validates the chosen row and operand on ${example.object}`, async ({ page }) => {
    await page.setViewportSize({ width: example.width, height: 900 });
    await page.goto(`${fixture}/tests/fixtures/object-relations.html?allocation-validation`);
    await page.getByLabel('Объект', { exact: true }).selectOption(example.object);
    await page.getByRole('tab', { name: 'Поля', exact: true }).click();
    const openField = () => page.getByRole('button', { name: example.field, exact: true }).click();
    await openField();
    const field = page.getByRole('dialog').first();
    const openRule = () => field.getByRole('button', { name: /^Некорректно, если/ }).click();
    await openRule();
    const rule = page.getByRole('dialog', { name: 'Некорректно, если', exact: true });
    const left = rule.getByRole('button', { name: 'Поле', exact: true });
    await expect(left.getByTitle(example.field + ' → Значение связи')).toBeVisible();
    await chooseSubject(page, rule, example.field, example.left);
    if (example.object === 'Payment') {
      await rule.getByRole('button', { name: 'При переходе записи в состояние' }).click();
      const when = page.getByRole('dialog', {
        name: 'При переходе записи в состояние',
        exact: true,
      });
      await chooseSubject(page, when, 'status');
      await when.locator('.condition-value [role=combobox]').click();
      await page.getByRole('option', { name: 'COMPLETED', exact: true }).click();
      await when.getByRole('button', { name: 'Применить' }).click();
    }

    await choose(
      page,
      rule.locator('.settings-filter-columns [role=combobox]').first(),
      example.operator,
    );
    await rule.getByRole('button', { name: 'Подставить значение', exact: true }).click();
    const expressions = rule.locator('.settings-filter-columns .expression-input');
    await expect(expressions).toHaveCount(1);
    for (const control of await expressions.all()) {
      await expect(control.locator('.workflow-fx-segment')).toHaveAttribute('aria-pressed', 'true');
      await expect(control.getByRole('textbox')).toBeVisible();
      const last = await control
        .locator('.workflow-fx-segment')
        .evaluate((el) => el.getBoundingClientRect().right);
      expect(
        Math.abs(last - (await control.boundingBox())!.x - (await control.boundingBox())!.width),
      ).toBeLessThan(3);
    }
    await chooseMenuPath(
      page,
      rule.getByRole('button', { name: '{{ выражение }}: вставить поле', exact: true }),
      ...example.tree,
    );
    await rule.getByRole('button', { name: 'Применить', exact: true }).click();
    const message = field.getByRole('textbox', { name: 'Сообщение при отказе' });
    await message.fill('Проверьте сумму');
    await openRule();
    await expect(left.getByTitle(example.field + ' → ' + example.left)).toBeVisible();
    // A switch and cancel must leave the saved target, conditions and gate intact.
    await chooseSubject(page, rule, example.field, 'Значение связи');
    await rule.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(rule).toBeHidden();
    await expect(message).toBeVisible();
    await message.fill('Сумма превышает остаток');
    await field.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(field).toBeHidden();
    const settings = (await snapshot(page)).entities.find(
      (entity) => entity.key === example.object,
    )!.fields[example.field]!.rules!.validation!;
    expect(settings).toEqual({
      relatedObject: example.key,
      invalidWhen: [{ field: example.left, op: example.op, value: example.rhs }],
      message: 'Сумма превышает остаток',
      ...(example.object === 'Payment' && {
        onEnter: [{ field: 'status', op: 'eq', value: 'COMPLETED' }],
      }),
    });
    await openField();
    await openRule();
    await expect(left.getByTitle(example.field + ' → ' + example.left)).toBeVisible();
  });
}

test('polymorphic validation keeps separate condition drafts per target', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/object-relations.html?legacy-polymorphic=1`);
  await page.getByLabel('Объект', { exact: true }).selectOption('ServiceItem');
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'context', exact: true }).click();
  const field = page.getByRole('dialog').first();
  await field.getByRole('button', { name: 'Некорректно, если', exact: true }).click();
  const rule = page.getByRole('dialog', { name: 'Некорректно, если', exact: true });
  await chooseSubject(page, rule, 'context', 'Project', 'Название');
  const value = rule.locator('.condition-value input');
  await value.fill('reserved');
  await chooseSubject(page, rule, 'context', 'Order', 'Название');
  await expect(value).toHaveValue('');
  await chooseSubject(page, rule, 'context', 'Project', 'Название');
  await expect(value).toHaveValue('reserved');
  const formula = 'concat(ref("currentRecord.values.name"), "x")';
  await editSubjectExpression(page, rule, formula);
  await rule.getByRole('button', { name: 'Применить' }).click();
  await field
    .getByRole('textbox', { name: 'Сообщение при отказе' })
    .fill('Название зарезервировано');
  await field.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(field).toBeHidden();
  const settings = (await snapshot(page)).entities.find((entity) => entity.key === 'ServiceItem')
    ?.fields['context']?.rules?.validation;
  expect(settings).toEqual({
    relatedObject: 'Project',
    invalidWhen: [
      {
        field: 'name',
        left: { $expr: { source: formula, version: 2 } },
        op: 'eq',
        value: 'reserved',
      },
    ],
    message: 'Название зарезервировано',
  });
  await page.getByRole('button', { name: 'context', exact: true }).click();
  await field.getByRole('button', { name: /^Некорректно, если/ }).click();
  await chooseSubject(page, rule, 'context', 'Project', 'Название');
  const savedExpression = await subjectExpression(page, rule);
  await expect(savedExpression.getByRole('textbox', { name: 'Поле', exact: true })).toContainText(
    'concat(',
  );
  await savedExpression.getByRole('button', { name: 'Close', exact: true }).click();
  await chooseMenuPath(
    page,
    rule.getByRole('button', { name: 'Поле', exact: true }),
    'Использовать значение поля',
  );
  const fieldValue = await subjectExpression(page, rule);
  await expect(fieldValue.getByRole('textbox', { name: 'Поле', exact: true })).toHaveText(
    'Название',
  );
});

test('filter operands and removal share one desktop row in field settings', async ({ page }) => {
  await open(page);
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  await page.getByRole('button', { name: 'Скрыть, если', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Скрыть, если', exact: true });
  const operands = dialog.locator('.settings-filter-columns');
  const removal = operands.locator('..').getByRole('button', { name: /удалить|убрать/i });
  async function boxes() {
    return operands.locator(':scope > *').evaluateAll((elements) =>
      elements
        .filter((element) => element.getBoundingClientRect().width > 0)
        .map((element) => {
          const { top, right, width } = element.getBoundingClientRect();
          return { top, right, width };
        }),
    );
  }
  await expect(removal).toBeVisible();
  const desktop = await boxes();
  expect(desktop).toHaveLength(3);
  const removeBox = (await removal.boundingBox())!;
  desktop.forEach(({ top }) => expect(Math.abs(top - removeBox.y)).toBeLessThan(2));
  expect(desktop[2]!.right).toBeLessThan(removeBox.x);
  expect(desktop[2]!.width).toBeGreaterThan(desktop[0]!.width);
  await page.setViewportSize({ width: 375, height: 812 });
  await expect.poll(async () => (await boxes())[2]!.top > (await boxes())[0]!.top).toBe(true);
  for (const { right } of await boxes()) expect(right).toBeLessThanOrEqual(375);
  await removal.click();
  await expect(operands).toHaveCount(0);
});
