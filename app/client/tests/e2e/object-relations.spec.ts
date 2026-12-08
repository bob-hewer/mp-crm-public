import { test, expect, type Page, type Locator } from '@playwright/test';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';

const fixture = process.env['MP_CRM_CONFIGURATION_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated object relation Vite fixture');
async function snapshot(page: Page): Promise<ConfigurationBundle> {
  return page.evaluate(() =>
    (Reflect.get(window, 'objectRelationsFixtureSnapshot') as () => ConfigurationBundle)(),
  );
}
async function open(page: Page, objectKey = 'Contact') {
  await page.goto(`${fixture}/tests/fixtures/object-relations.html`);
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

async function expectInvalidSelector(control: Locator) {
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
  await expectInvalidSelector(control);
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
  await expectInvalidSelector(control);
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
  await open(page);
  await page.getByRole('tab', { name: 'Поля', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const select = dialog.getByRole('combobox', { name: 'Тип', exact: true });
  const list = page.getByRole('listbox');
  for (const width of [1200, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(select).toBeVisible();
    await expect(dialog).toHaveCSS('width', width === 1200 ? '660px' : '328px');
    await expect(dialog.locator('[data-slot="body"]')).toHaveCSS('padding-left', '10px');
    if (width === 1200)
      await expect.poll(async () => (await select.boundingBox())!.width).toBe(320);
    const trigger = (await select.boundingBox())!;
    for (const control of [
      dialog.getByRole('textbox', { name: 'Название', exact: true }),
      dialog.getByRole('textbox', { name: 'Ключ нового варианта', exact: true }),
      dialog.getByRole('textbox', { name: 'Значение нового варианта', exact: true }),
    ])
      await expect(control).toHaveCSS('width', `${trigger.width}px`);
    await select.click();
    await expect(list).toBeVisible();
    const options = (await list.boundingBox())!;
    await expect.poll(async () => (await list.boundingBox())!.width).toBeCloseTo(trigger.width, 0);
    expect(options.x + options.width).toBeLessThanOrEqual(width);
    await page.keyboard.press('Escape');
  }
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

test('the expression catalog opens a searchable tree under the field', async ({ page }) => {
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

  const tree = catalog.getByRole('tree');
  await tree.getByRole('treeitem', { name: 'Функции', exact: true }).click();
  await tree.getByRole('treeitem', { name: 'Математические', exact: true }).click();
  await expect(tree.getByRole('treeitem', { name: 'ROUND(…)', exact: true })).toBeVisible();
  await expect(search).toBeVisible();
  await tree.getByRole('treeitem', { name: 'Математические', exact: true }).click();
  await expect(tree.getByRole('treeitem', { name: 'ROUND(…)', exact: true })).toHaveCount(0);

  await tree
    .getByRole('treeitem', { name: 'Дата и время', exact: true })
    .and(tree.locator('[aria-level="1"]'))
    .click();
  await expect(tree.getByRole('treeitem', { name: 'Год', exact: true })).toBeVisible();
  await tree.getByRole('treeitem', { name: 'Поля записи', exact: true }).click();
  await tree.getByRole('treeitem', { name: 'Ответственный', exact: true }).click();
  const name = tree.getByRole('treeitem', { name: 'Имя', exact: true });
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
    tree.getByRole('treeitem', { name: 'Поля записи → Ответственный → Имя', exact: true }),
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
  await rule.getByRole('button', { name: 'Добавить условие', exact: true }).click();
  await rule.getByRole('button', { name: 'Подставить значение', exact: true }).click();
  const picker = rule.getByRole('button', { name: '{{ выражение }}: вставить поле', exact: true });
  await picker.click();
  await page.getByRole('treeitem', { name: 'Использовать новые правила вычисления' }).click();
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
    page.getByRole('treeitem', { name: 'Использовать прежние правила вычисления' }),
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
