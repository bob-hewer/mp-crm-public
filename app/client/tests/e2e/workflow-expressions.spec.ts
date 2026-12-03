import { test, expect, type Page } from '@playwright/test';
const fixture = process.env['MP_CRM_WORKFLOW_FIXTURE_URL'];
test.skip(!fixture, 'Requires an isolated Vite fixture server');
async function config(page: Page) {
  return JSON.parse((await page.locator('#configuration').textContent()) ?? '{}') as Record<
    string,
    unknown
  >;
}
test('human assignment keeps typed User results, templates, keyboard completion and literal drafts', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html`);
  const description = page.getByRole('textbox', { name: 'Описание', exact: true });
  await expect(description).toHaveAttribute('rows', '1');
  const shortLiteral = await description.boundingBox();
  expect(shortLiteral!.height).toBeLessThan(40);
  await description.fill('Обычный текст с подробностями '.repeat(12));
  await expect
    .poll(async () => (await description.boundingBox())!.height)
    .toBeGreaterThan(shortLiteral!.height * 2);
  await description.fill('');
  await expect
    .poll(async () => (await description.boundingBox())!.height)
    .toBe(shortLiteral!.height);
  await page
    .getByRole('button', { name: 'Кому отправить задание: выражение', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Кому отправить задание: вставить поле', exact: true })
    .click();
  await expect(page.locator('[data-source="steps.read-company.id"]')).toHaveCount(0);
  await expect(page.locator('[data-source="trigger.price"]')).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Кому отправить задание: вставить поле', exact: true })
    .click();
  await expect(
    page.getByRole('textbox', { name: 'Поиск поля или результата', exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Кому отправить задание: вставить поле', exact: true })
    .click();
  await page.getByRole('button', { name: 'Найти пользователя', exact: true }).click();
  await page.locator('[data-source="steps.read-user.id"]').click();
  expect((await config(page))['assigneeId']).toEqual({ $expr: 'ref("steps.read-user.id")' });
  await expect(
    page.getByRole('group', { name: 'Кому отправить задание', exact: true }).getByRole('combobox'),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Заголовок задания: выражение', exact: true }).click();
  const title = page.getByRole('textbox', {
    name: 'Заголовок задания: текст выражения',
    exact: true,
  });
  await title.fill('Заказ {{ trigger.na }}');
  await title.evaluate((element: HTMLTextAreaElement) => {
    element.focus();
    element.setSelectionRange(19, 19);
  });
  await title.press('Control+Space');
  await expect(page.getByRole('listbox', { name: 'Подсказки выражения' })).toBeVisible();
  await title.press('Enter');
  expect((await config(page))['title']).toEqual({ $template: 'Заказ {{ trigger.name }}' });
  await page.getByRole('button', { name: 'Заголовок задания: выражение', exact: true }).click();
  expect((await config(page))['title']).toBe('Заказ {{ trigger.name }}');
  await page.getByRole('button', { name: 'Заголовок задания: выражение', exact: true }).click();
  await page.getByRole('button', { name: 'Перечитать конфигурацию' }).click();
  expect((await config(page))['assigneeId']).toEqual({ $expr: 'ref("steps.read-user.id")' });
  expect((await config(page))['title']).toEqual({ $template: 'Заказ {{ trigger.name }}' });
  await expect(title).toHaveAttribute('rows', '1');
  await title.fill('{{ trigger.name }}');
  const oneLine = await title.boundingBox();
  expect(oneLine).not.toBeNull();
  expect(oneLine!.height).toBeLessThan(40);
  await title.fill(
    `Длинный заголовок ${'с дополнительными подробностями '.repeat(10)}{{ trigger.name }}`,
  );
  await expect
    .poll(async () => (await title.boundingBox())!.height)
    .toBeGreaterThan(oneLine!.height * 2);
  await title.fill('Заказ {{ trigger.name }}');
  await expect.poll(async () => (await title.boundingBox())!.height).toBe(oneLine!.height);
  const joined = page.getByRole('group', { name: 'Заголовок задания', exact: true });
  const frame = await joined.boundingBox();
  const fx = await joined
    .getByRole('button', { name: 'Заголовок задания: выражение', exact: true })
    .boundingBox();
  expect(frame && fx).toBeTruthy();
  expect(Math.abs(fx!.x + fx!.width - (frame!.x + frame!.width - 1))).toBeLessThan(1);
  expect(Math.abs(fx!.height - (frame!.height - 2))).toBeLessThan(1);
  await page.getByRole('button', { name: 'Заголовок задания: вставить поле', exact: true }).click();
  await page.getByRole('button', { name: 'Триггер', exact: true }).click();
  await expect(page.locator('[data-source="trigger.price"]')).toBeVisible();
  await page
    .getByRole('textbox', { name: 'Поиск поля или результата', exact: true })
    .press('Escape');
  await expect(title).toBeFocused();
  await page.screenshot({ path: info.outputPath('human-expression.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('HTTP key/value rows persist dynamic keys and typed values through the actual node settings', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=http`);
  const headers = page.getByRole('region', { name: 'Поля заголовков', exact: true });
  await page.getByRole('button', { name: 'Добавить заголовок', exact: true }).click();
  const body = page.getByRole('region', { name: 'Поля тела', exact: true });
  await page.getByRole('button', { name: 'Добавить поле тела', exact: true }).click();
  await expect(headers.getByRole('combobox')).toHaveCount(0);
  await expect(headers.getByPlaceholder('Ключ', { exact: true })).toBeVisible();
  await expect(headers.getByPlaceholder('Значение', { exact: true })).toBeVisible();
  await expect(headers.getByText('Ключ 1', { exact: true })).toHaveCount(0);
  await expect(headers.getByText('Значение 1', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('http-compact-empty-rows.png'), fullPage: true });
  await headers.getByRole('button', { name: 'Ключ 1: выражение', exact: true }).click();
  await headers
    .getByRole('textbox', { name: 'Ключ 1: текст выражения', exact: true })
    .fill('X-{{ trigger.name }}');
  await headers.getByRole('button', { name: 'Значение 1: выражение', exact: true }).click();
  await headers
    .getByRole('textbox', { name: 'Значение 1: текст выражения', exact: true })
    .fill('Цена {{ trigger.price }}');
  await expect(body.getByRole('combobox')).toHaveCount(0);
  await body.getByRole('button', { name: 'Ключ 1: выражение', exact: true }).click();
  await body
    .getByRole('textbox', { name: 'Ключ 1: текст выражения', exact: true })
    .fill('order_{{ trigger.name }}');
  await body.getByRole('button', { name: 'Значение 1: выражение', exact: true }).click();
  await body
    .getByRole('textbox', { name: 'Значение 1: текст выражения', exact: true })
    .fill('{{ trigger.price + 100 }}');
  await page.getByRole('button', { name: 'Перечитать конфигурацию' }).click();
  expect(await config(page)).toMatchObject({
    headerEntries: [
      {
        key: { $template: 'X-{{ trigger.name }}' },
        value: { $template: 'Цена {{ trigger.price }}' },
      },
    ],
    bodyEntries: [
      { key: { $template: 'order_{{ trigger.name }}' }, value: { $expr: 'trigger.price + 100' } },
    ],
  });
  await body
    .getByRole('textbox', { name: 'Значение 1: текст выражения', exact: true })
    .fill('{{ number(ref("steps.load-json.body.price")) + 100 }}');
  await page.getByRole('button', { name: 'Перечитать конфигурацию' }).click();
  expect((await config(page))['bodyEntries']).toEqual([
    {
      key: { $template: 'order_{{ trigger.name }}' },
      value: { $expr: 'number(ref("steps.load-json.body.price")) + 100' },
    },
  ]);
  await page.locator('main').evaluate((element) => {
    element.style.width = '340px';
    element.style.padding = '14px';
  });
  await page.locator('main > section').evaluate((element) => {
    (element as HTMLElement).style.padding = '0';
  });
  await expect
    .poll(() =>
      page
        .locator('.node-settings')
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    )
    .toBe(true);
  const editors = body.locator('.workflow-value');
  await expect
    .poll(async () => {
      const key = await editors.nth(0).boundingBox();
      const value = await editors.nth(1).boundingBox();
      return !!key && !!value && Math.abs(value.y - key.y) < 1 && value.x > key.x + key.width;
    })
    .toBe(true);
  await page.screenshot({ path: info.outputPath('http-expression-rows.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('read filters retain a computed operand after applying and reopening the shared filter builder', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=read`);
  await page.getByRole('button', { name: /Фильтры/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: 'Подставить значение', exact: true }),
  ).toHaveCount(0);
  await expect(dialog.locator('button[aria-pressed]')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'quantity: выражение', exact: true }).click();
  await dialog
    .getByRole('textbox', { name: 'quantity: текст выражения', exact: true })
    .fill('{{ trigger.quantity + 1 }}');
  await dialog.getByRole('button', { name: 'Применить', exact: true }).click();
  expect((await config(page))['filters']).toEqual([
    { field: 'quantity', op: 'eq', value: { $expr: 'trigger.quantity + 1' } },
  ]);
  await page.getByRole('button', { name: /Фильтры/ }).click();
  await expect(
    page.getByRole('textbox', { name: 'quantity: текст выражения', exact: true }),
  ).toHaveValue('{{ trigger.quantity + 1 }}');
  expect(errors).toEqual([]);
});
