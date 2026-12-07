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
  await dialog.getByRole('spinbutton', { name: 'Минимальное число цифр', exact: true }).fill('4');
  await dialog.getByRole('spinbutton', { name: 'Начальное число', exact: true }).fill('42');
  await expect(dialog.locator('output')).toHaveText('CRM-0042-26');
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
