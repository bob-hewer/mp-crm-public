import { test, expect, type Locator, type Page } from '@playwright/test';
const fixture = process.env['MP_CRM_WORKFLOW_FIXTURE_URL'];
test.skip(!fixture, 'Requires an isolated Vite fixture server');
const versioned = (source: string) => ({ source, version: 2 });
async function config(page: Page) {
  return JSON.parse((await page.locator('#configuration').textContent()) ?? '{}') as Record<
    string,
    unknown
  >;
}
function inputGeometry(target: Locator) {
  return target.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      height: (element as HTMLElement).offsetHeight,
      radius: style.borderRadius,
      stroke: style.boxShadow,
    };
  });
}
async function expectNoOutline(target: Locator) {
  await expect
    .poll(() =>
      target.evaluate((element) => {
        const style = getComputedStyle(element);
        return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
      }),
    )
    .toBe(false);
}
async function expectSegmentStroke(frame: Locator, child: Locator, ordinary: Locator) {
  const expected = await inputGeometry(ordinary);
  expect(expected.stroke).toContain('inset');
  await expect(frame).toHaveCSS('box-shadow', 'none');
  await expectNoOutline(frame);
  await expect(child).toHaveCSS('box-shadow', expected.stroke);
  const geometry = await inputGeometry(frame);
  expect(geometry.height).toBe(expected.height);
}
async function expectRightmostFx(frame: Locator, fx: Locator) {
  await expect(fx).toBeVisible();
  await expect(frame.locator(':scope > button:last-child')).toHaveAttribute(
    'aria-label',
    (await fx.getAttribute('aria-label'))!,
  );
  const { rightInset, verticalInset } = await frame.evaluate((field) => {
    const fieldBounds = field.getBoundingClientRect();
    const buttonBounds = field.lastElementChild!.getBoundingClientRect();
    const style = getComputedStyle(field);
    return {
      rightInset: fieldBounds.right - buttonBounds.right - parseFloat(style.borderRightWidth),
      verticalInset:
        fieldBounds.height -
        buttonBounds.height -
        parseFloat(style.borderTopWidth) -
        parseFloat(style.borderBottomWidth),
    };
  });
  expect(Math.abs(rightInset)).toBeLessThan(1);
  expect(Math.abs(verticalInset)).toBeLessThan(1);
}
test('form fields and collection columns can reopen and edit authored substitutions', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=form`);
  const fields = page.locator('.human-field-settings');
  await expect(fields).toHaveCount(3);
  const fieldLabel = fields.first().getByRole('textbox', { name: 'Подпись: текст выражения' });
  await fieldLabel.fill('Поле {{ trigger.name }}');
  const column = fields.last();
  const columnKey = column.getByRole('textbox', { name: 'Ключ поля: текст выражения' });
  await columnKey.fill('{{ "total" }}');
  await page.getByRole('button', { name: 'Перечитать конфигурацию' }).click();

  expect((await config(page))['fields']).toMatchObject([
    { key: 'name', label: { $template: 'Поле {{ trigger.name }}' } },
    { key: 'lines', columns: [{ key: { $expr: '"total"' }, label: 'Сумма' }] },
  ]);
  await expect(fields).toHaveCount(3);
  await expect(fieldLabel).toHaveText('Поле Название');
  await expect(columnKey).toHaveText('"total"');
});

test('approval keeps a substituted button label after reopening the step', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html`);
  await page.getByRole('button', { name: 'Текст кнопки согласования: выражение' }).click();
  const label = page.getByRole('textbox', { name: 'Текст кнопки согласования: текст выражения' });
  await label.fill('Согласовать {{ trigger.name }}');
  await page.getByRole('button', { name: 'Перечитать конфигурацию' }).click();
  expect((await config(page))['approvalChoices']).toMatchObject([
    { approved: false, label: '' },
    { approved: true, label: { $template: versioned('Согласовать {{ trigger.name }}') } },
  ]);
  await expect(label).toHaveText('Согласовать Название');
});

test('the token field preserves exact source through caret edits and undo', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=form`);
  const field = page.locator('.human-field-settings').first();
  const editor = field.getByRole('textbox', { name: 'Подпись: текст выражения' });
  const source = `До {{  trigger.name  }} и {{ 'а\\\\б' }} после`;
  await editor.fill(source);
  await expect(editor.locator('[data-type="expressionToken"]')).toHaveCount(2);
  await editor.press('End');
  await editor.press('Enter');
  await page.keyboard.insertText('Строка');
  await expect
    .poll(async () => (await config(page))['fields'])
    .toMatchObject([{ label: { $template: `${source}\nСтрока` } }, { key: 'lines' }]);
  await editor.press('Control+z');
  await expect
    .poll(async () => (await config(page))['fields'])
    .toMatchObject([{ label: { $template: source } }, { key: 'lines' }]);

  await editor.press('End');
  const composition = await page.context().newCDPSession(page);
  try {
    await composition.send('Input.imeSetComposition', {
      text: '承',
      selectionStart: 1,
      selectionEnd: 1,
    });
    await composition.send('Input.imeSetComposition', {
      text: '承認',
      selectionStart: 2,
      selectionEnd: 2,
    });
    await composition.send('Input.insertText', { text: '承認' });
    await expect
      .poll(async () => (await config(page))['fields'])
      .toMatchObject([{ label: { $template: `${source}承認` } }, { key: 'lines' }]);
  } finally {
    await composition.detach();
  }
});

test('selection, clipboard and drag move an expression token as one source fragment', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=form`);
  const field = page.locator('.human-field-settings').first();
  const editor = field.getByRole('textbox', { name: 'Подпись: текст выражения' });
  const source = 'До {{  trigger.name  }} после';
  await editor.fill(source);
  const token = editor.getByRole('button', { name: 'Название', exact: true });
  await expect(token).toBeVisible();
  await editor.press('Control+a');
  await editor.press('Control+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(source);
  await editor.press('Control+v');
  await expect(token).toBeVisible();

  const end = await editor.evaluate((element) => {
    const text = element.querySelector('p')!.lastChild!;
    const caret = document.createRange();
    caret.setStart(text, text.textContent!.length);
    caret.collapse(true);
    const position = caret.getBoundingClientRect();
    const bounds = element.getBoundingClientRect();
    return {
      x: position.right - bounds.left + 2,
      y: position.top - bounds.top + position.height / 2,
    };
  });
  const from = (await token.boundingBox())!;
  const surface = (await editor.boundingBox())!;
  const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  const drop = { x: surface.x + end.x, y: surface.y + end.y };
  const drag = await editor.evaluateHandle((element) => {
    const state = { started: false, lastOver: 0 };
    element.addEventListener('dragstart', () => (state.started = true), { once: true });
    element.addEventListener('dragover', (event) => {
      if (event instanceof DragEvent) state.lastOver = event.clientX;
    });
    return state;
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 12, start.y, { steps: 4 });
  await expect.poll(() => drag.evaluate((state) => state.started)).toBe(true);
  await page.mouse.move(drop.x - 1, drop.y, { steps: 10 });
  await page.mouse.move(drop.x + 1, drop.y);
  await expect.poll(() => drag.evaluate((state) => state.lastOver)).toBeGreaterThan(drop.x - 3);
  await page.mouse.up();
  await drag.dispose();
  await expect
    .poll(async () => (await config(page))['fields'])
    .toMatchObject([{ label: { $template: 'До  после{{  trigger.name  }}' } }, { key: 'lines' }]);

  await editor.press('End');
  await editor.press('Backspace');
  await expect(token).toHaveCount(0);
  await expect
    .poll(async () => (await config(page))['fields'])
    .toMatchObject([{ label: { $template: 'До  после' } }, { key: 'lines' }]);
});

test('workflow tags use the shared settings to change kind and keep long labels within the editor', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=form`);
  const fieldLabel = page
    .locator('.human-field-settings')
    .first()
    .getByRole('textbox', { name: 'Подпись: текст выражения' });
  const fieldTag = fieldLabel.getByRole('button', { name: 'Название', exact: true });
  await expect(fieldTag).toHaveAttribute('title', 'Триггер → Название');
  const settings = page.getByRole('dialog', { name: 'Настроить тег' });
  await fieldTag.click();
  await expect(settings.getByRole('button', { name: 'Поле', exact: true })).toHaveText(
    'Триггер → Название',
  );
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).click();
  expect((await config(page))['fields']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: { $template: 'Имя {{ trigger.name }}' } }),
    ]),
  );
  await fieldTag.click();
  await settings.getByRole('button', { name: 'Поле', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Триггер', exact: true }).click();
  await page.getByRole('menuitem', { name: 'price', exact: true }).click();
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const priceTag = fieldLabel.getByRole('button', { name: 'price', exact: true });
  await expect(priceTag).toHaveAttribute('title', 'Триггер → price');
  expect((await config(page))['fields']).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: { $template: 'Имя {{ trigger.price }}' } }),
    ]),
  );
  await priceTag.click();
  await settings.getByRole('combobox', { name: 'Тип', exact: true }).click();
  await page.getByRole('option', { name: 'Текст', exact: true }).click();
  const text = 'Длинныйтег'.repeat(60);
  await settings.getByRole('textbox', { name: 'Текст', exact: true }).fill(text);
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).click();
  const textTag = fieldLabel.locator('.expression-inline-tag button');
  await expect(fieldLabel).toHaveText(`Имя "${text}"`);
  await expect
    .poll(() =>
      textTag.evaluate((tag) => {
        const editor = tag.closest('[contenteditable=true]')!;
        return (
          tag.getBoundingClientRect().right <= editor.getBoundingClientRect().right &&
          tag.scrollWidth > tag.clientWidth
        );
      }),
    )
    .toBe(true);
  await textTag.click();
  await settings.getByRole('combobox', { name: 'Тип', exact: true }).click();
  await page.getByRole('option', { name: 'Вычисление', exact: true }).click();
  await settings.getByRole('textbox', { name: 'Вычисление: текст выражения' }).fill('2 + 3');
  await settings.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await page.getByRole('button', { name: 'Перечитать конфигурацию' }).click();
  expect((await config(page))['fields']).toEqual(
    expect.arrayContaining([expect.objectContaining({ label: { $template: 'Имя {{ 2 + 3 }}' } })]),
  );
  expect(errors).toEqual([]);
});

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
    page.getByRole('searchbox', { name: 'Поиск поля или результата', exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Кому отправить задание: вставить поле', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Найти пользователя', exact: true }).click();
  await page.locator('[data-source="steps.read-user.id"]').click();
  expect((await config(page))['assigneeId']).toEqual({
    $expr: versioned('ref("steps.read-user.id")'),
  });
  await expect(
    page.getByRole('group', { name: 'Кому отправить задание', exact: true }).getByRole('combobox'),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Заголовок задания: выражение', exact: true }).click();
  const title = page.getByRole('textbox', {
    name: 'Заголовок задания: текст выражения',
    exact: true,
  });
  await title.fill('Заказ {{ trigger.na }}');
  await title.press('End');
  await title.press('ArrowLeft');
  await title.press('ArrowLeft');
  await title.press('ArrowLeft');
  await title.press('Control+Space');
  await expect(page.getByRole('listbox')).toBeVisible();
  await title.press('Enter');
  expect((await config(page))['title']).toEqual({
    $template: versioned('Заказ {{ trigger.name }}'),
  });
  await page.getByRole('button', { name: 'Заголовок задания: выражение', exact: true }).click();
  expect((await config(page))['title']).toBe('Заказ {{ trigger.name }}');
  await page.getByRole('button', { name: 'Заголовок задания: выражение', exact: true }).click();
  await page.getByRole('button', { name: 'Перечитать конфигурацию' }).click();
  expect((await config(page))['assigneeId']).toEqual({
    $expr: versioned('ref("steps.read-user.id")'),
  });
  expect((await config(page))['title']).toEqual({
    $template: versioned('Заказ {{ trigger.name }}'),
  });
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
  await expectRightmostFx(
    joined,
    joined.getByRole('button', { name: 'Заголовок задания: выражение', exact: true }),
  );
  await page.getByRole('button', { name: 'Заголовок задания: вставить поле', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Триггер', exact: true }).click();
  await expect(page.locator('[data-source="trigger.price"]')).toBeVisible();
  await page.getByRole('menuitem', { name: 'price', exact: true }).press('Escape');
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
        key: { $template: versioned('X-{{ trigger.name }}') },
        value: { $template: versioned('Цена {{ trigger.price }}') },
      },
    ],
    bodyEntries: [
      {
        key: { $template: versioned('order_{{ trigger.name }}') },
        value: { $expr: versioned('trigger.price + 100') },
      },
    ],
  });
  await body
    .getByRole('textbox', { name: 'Значение 1: текст выражения', exact: true })
    .fill('{{ number(ref("steps.load-json.body.price")) + 100 }}');
  await page.getByRole('button', { name: 'Перечитать конфигурацию' }).click();
  expect((await config(page))['bodyEntries']).toEqual([
    {
      key: { $template: versioned('order_{{ trigger.name }}') },
      value: { $expr: versioned('number(ref("steps.load-json.body.price")) + 100') },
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
      return (
        !!key &&
        !!value &&
        value.y >= key.y + key.height &&
        value.x === key.x &&
        value.width === key.width
      );
    })
    .toBe(true);
  await page.screenshot({ path: info.outputPath('http-expression-rows.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('the expression insertion menu opens under its button near the right edge', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=read`);
  const field = page.locator('.workflow-value').filter({ hasText: 'Пропустить записей' });
  await field.locator('.workflow-fx-segment').click();
  const trigger = field.getByRole('button', { name: 'Пропустить записей: вставить поле' });
  await trigger.click();
  const menu = page.locator('.expression-catalog');
  await expect(menu).toHaveCSS('opacity', '1');
  const frame = (await field
    .getByRole('group', { name: 'Пропустить записей', exact: true })
    .boundingBox())!;
  const popup = (await menu.boundingBox())!;
  expect(Math.abs(frame.x - popup.x)).toBeLessThan(2);
  expect(popup.y - frame.y - frame.height).toBeCloseTo(5, 0);

  await menu.getByRole('menuitem', { name: 'Функции', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Математические', exact: true }).click();
  await page.getByRole('menuitem', { name: 'FLOOR(…)', exact: true }).click();
  await expect(field.getByRole('textbox')).toContainText('floor()');
  await expect(menu).toBeHidden();
});

test('literal and expression modes match the ordinary workflow input in the dark theme', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=read`);
  await page.locator('html').evaluate((element) => {
    element.dataset['theme'] = 'dark';
    element.classList.add('dark');
  });
  const settings = page.locator('.node-settings');
  const ordinary = settings.getByRole('combobox').first();
  const value = settings.locator('.workflow-value').filter({ hasText: 'Максимум записей' });
  const frame = value.locator('.field-segments');
  const fx = value.locator('.workflow-fx-segment');
  await expect(ordinary).toBeVisible();
  const expected = await inputGeometry(ordinary);
  expect(expected.stroke).toContain('inset');
  const input = value.getByRole('textbox');
  await expectSegmentStroke(frame, input, ordinary);
  expect(
    Math.abs(
      (await input.boundingBox())!.width +
        (await fx.boundingBox())!.width -
        (await frame.boundingBox())!.width,
    ),
  ).toBeLessThanOrEqual(1);

  await fx.click();
  const expression = value.getByRole('textbox');
  await expect(expression).toBeFocused();
  expect((await inputGeometry(frame)).height).toBe(expected.height);
  await expression.blur();
  await expectSegmentStroke(
    frame,
    frame.locator(':scope > [data-slot="root"]:has(.expression-document)'),
    ordinary,
  );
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
  const fx = dialog.getByRole('button', { name: 'quantity: выражение', exact: true });
  const literalFrame = dialog.locator('.condition-value > .field-segments');
  const row = dialog.locator('.settings-filter-columns');
  const controls = await row.locator(':scope > :visible').all();
  controls.push(dialog.getByRole('button', { name: 'Удалить условие или блок' }));
  const tops = await Promise.all(controls.map(async (control) => (await control.boundingBox())!.y));
  expect(tops).toHaveLength(4);
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(2);
  await expect(dialog.locator('.field-segments .field-segments')).toHaveCount(0);
  await expectRightmostFx(literalFrame, fx);
  await fx.click();
  await dialog
    .getByRole('textbox', { name: 'quantity: текст выражения', exact: true })
    .fill('{{ trigger.quantity + 1 }}');
  await dialog.getByRole('button', { name: 'Применить', exact: true }).click();
  expect((await config(page))['filters']).toEqual([
    { field: 'quantity', op: 'eq', value: { $expr: versioned('trigger.quantity + 1') } },
  ]);
  await page.getByRole('button', { name: /Фильтры/ }).click();
  await expect(
    page.getByRole('textbox', { name: 'quantity: текст выражения', exact: true }),
  ).toContainText('+ 1');
  expect(errors).toEqual([]);
});

test('workflow filter Fx clears a context preset and restores the literal draft', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=read&preset`);
  await page.getByRole('button', { name: /Фильтры/ }).click();
  const fx = page.getByRole('button', { name: 'startsAt: выражение', exact: true });
  await fx.click();
  await page.getByRole('button', { name: 'startsAt: вставить поле', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Текущие дата и время', exact: true }).click();
  await expect(fx).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('spinbutton')).toHaveCount(0);
  await fx.click();
  await expect(fx).toHaveAttribute('aria-pressed', 'false');
  await expect(fx).toBeFocused();
  await expect(page.locator('[data-segment="year"]')).toHaveText('2026');
  await page.getByRole('button', { name: 'Применить', exact: true }).click();
  expect((await config(page))['filters']).toEqual([
    { field: 'startsAt', op: 'eq', value: '2026-12-07T10:00:00Z' },
  ]);
});

test('filter literals and expressions use one outline with Fx after the other actions', async ({
  page,
}, info) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=filters`);
  await page.getByRole('button', { name: /Фильтры/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('.condition-value')).toHaveCount(5);
  const [text, date, array, duration, options] = await dialog.locator('.condition-value').all();
  const search = text!.getByPlaceholder('Поиск по фрагменту текста');
  const textFrame = text!.locator(':scope > .field-segments');
  const textFx = text!.getByRole('button', { name: 'Подставить значение' });
  const textOperator = text!.locator('xpath=..').getByRole('combobox').first();
  await expectSegmentStroke(textFrame, search, textOperator);
  await search.focus();
  await expectNoOutline(textFrame);
  await expectNoOutline(search);
  await expect(search).toHaveCSS('border-start-end-radius', '0px');
  await expectRightmostFx(textFrame, textFx);
  await textFx.click();
  await expect(textFx).toHaveAttribute('aria-pressed', 'true');
  await expect(text!.getByRole('textbox')).toBeFocused();
  await expectRightmostFx(textFrame, textFx);
  const picker = text!.getByRole('button', { name: /вставить поле/ });
  await textOperator.focus();
  await expect(picker).toHaveCSS('box-shadow', (await inputGeometry(textOperator)).stroke);
  await expect(textFx).toHaveCSS('box-shadow', (await inputGeometry(textOperator)).stroke);
  await picker.click();
  await page.getByRole('menuitem', { name: 'Функции', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Текстовые', exact: true }).click();
  await page.getByRole('menuitem', { name: 'CONCAT(…)', exact: true }).click();
  await expect(text!.getByRole('textbox')).toHaveText('concat()');
  await textOperator.focus();
  await expect(textFrame).toHaveCSS('box-shadow', 'none');
  await expect(
    textFrame.locator(':scope > [data-slot="root"]:has(.expression-document)'),
  ).not.toHaveCSS('box-shadow', 'none');

  const dateFrame = date!.locator(':scope > .field-segments');
  const dateFx = date!.getByRole('button', { name: 'Подставить значение' });
  const dateOperator = date!.locator('xpath=..').getByRole('combobox').first();
  const temporal = dateFrame.locator('[data-slot="base"]:has([data-slot="segment"])');
  await expectSegmentStroke(dateFrame, temporal, dateOperator);
  const calendar = date!.getByRole('button', { name: 'Календарь', exact: true });
  await date!.getByRole('spinbutton').first().click();
  await expectNoOutline(dateFrame);
  await expect(temporal).not.toHaveCSS('box-shadow', 'none');
  const clear = date!.getByRole('button', { name: 'Очистить дату', exact: true });
  const [clearBounds, calendarBounds, dateFxBounds] = await Promise.all([
    clear.boundingBox(),
    calendar.boundingBox(),
    dateFx.boundingBox(),
  ]);
  expect(clearBounds!.x).toBeLessThan(calendarBounds!.x);
  expect(calendarBounds!.x).toBeLessThan(dateFxBounds!.x);
  expect(dateFxBounds!.x - calendarBounds!.x - calendarBounds!.width).toBeLessThan(
    dateFxBounds!.width / 2,
  );
  await expectRightmostFx(dateFrame, dateFx);
  await page.screenshot({ path: info.outputPath('filter-control-segments.png') });
  await dateFx.click();
  await expect(date!.getByRole('textbox')).toBeFocused();
  await dateOperator.focus();
  await expect(dateFrame).toHaveCSS('box-shadow', 'none');
  await expect(
    dateFrame.locator(':scope > [data-slot="root"]:has(.expression-document)'),
  ).not.toHaveCSS('box-shadow', 'none');

  const firstItem = array!.locator('[data-collection-row]').first();
  const arrayFx = array!.getByRole('button', { name: 'Подставить значение' });
  await expectRightmostFx(firstItem.locator('.field-segments'), arrayFx);
  const durationFrame = duration!.locator(':scope > .field-segments');
  await expectRightmostFx(
    durationFrame,
    duration!.getByRole('button', { name: 'Подставить значение' }),
  );
  const enumFrame = options!.locator('.field-segments');
  await expect(options!.getByText('В работе', { exact: true })).toBeVisible();
  await expect(options!.getByRole('combobox')).toHaveCSS('border-radius', '0px');
  await expectRightmostFx(enumFrame, options!.getByRole('button', { name: 'Подставить значение' }));
  await expect(dialog.locator('.field-segments .field-segments')).toHaveCount(0);
});

for (const context of ['create', 'filters']) {
  test(`native scalar segments meet the Fx edge in ${context} before and after toggling`, async ({
    page,
  }) => {
    await page.goto(`${fixture}/tests/fixtures/workflow-expressions.html?kind=${context}&scalar`);
    if (context === 'filters') await page.getByRole('button', { name: /Фильтры/ }).click();
    const surface =
      context === 'filters' ? page.getByRole('dialog') : page.locator('.node-settings');
    const operands = surface.locator(
      context === 'filters' ? '.condition-value' : '.workflow-value',
    );
    await expect(operands).toHaveCount(context === 'filters' ? 4 : 6);
    for (const field of await operands.all()) {
      const fx = field.locator('.workflow-fx-segment');
      const group = fx.locator('..');
      await expect(group).toHaveClass(/field-segments/);
      const native = group
        .locator(':scope > [data-slot="base"], :scope > [data-slot="root"] > [data-slot="base"]')
        .first();
      await expect(native).toBeVisible();
      await surface.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished));
      });
      const bounds = await native.boundingBox();
      const action = await fx.boundingBox();
      expect(Math.abs(bounds!.x + bounds!.width - action!.x)).toBeLessThanOrEqual(1);
      expect(bounds!.height).toBe(action!.height);
      await expect(native).toHaveCSS('border-start-end-radius', '0px');
      await expect(native).toHaveCSS('border-end-end-radius', '0px');
      await expect(fx).toHaveCSS('border-start-start-radius', '0px');
      await expect(fx).toHaveCSS('border-end-start-radius', '0px');
      await fx.click();
      await expect(fx).toHaveAttribute('aria-pressed', 'true');
      expect((await fx.boundingBox())!.height).toBe(bounds!.height);
      await fx.click();
      await expect(native).toBeVisible();
    }
  });
}
