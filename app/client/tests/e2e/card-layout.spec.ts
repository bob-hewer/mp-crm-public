import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_LAYOUT_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated layout fixture server');
test.use({ viewport: { width: 1920, height: 1400 } });
test.beforeEach(({ page }) => {
  page.on('pageerror', (error) => console.error('Layout fixture page error:', error.message));
});

test('card tabs and authored widths render actual editable values without empty rows', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  const card = page.locator('[data-layout-card]');
  await expect(card.getByRole('textbox', { name: 'name', exact: true })).toHaveValue(
    'Разработка сайта',
  );
  const row = card.locator('[data-card-row="details-row"]');
  await expect(row.locator('.card-row-widget')).toHaveCount(3);
  const boxes = await row.locator('.card-row-widget').evaluateAll((nodes) =>
    nodes.map((node) => ({
      width: Math.round(node.getBoundingClientRect().width),
      top: Math.round(node.getBoundingClientRect().top),
    })),
  );
  expect(boxes.map((box) => box.width)).toEqual([320, 160, 160]);
  expect(new Set(boxes.map((box) => box.top)).size).toBe(1);
  await expect(card.locator('[data-card-row="empty-row"]')).toBeHidden();
  const tags = (await card.locator('[data-tags]').boundingBox())!;
  const tabs = (await card.getByRole('tablist', { name: 'Вкладки карточки' }).boundingBox())!;
  expect(tabs.y).toBeGreaterThanOrEqual(tags.y + tags.height);
  await card.getByRole('tab', { name: 'Дополнительно', exact: true }).click();
  await expect(row).toBeHidden();
  await expect(card.locator('[data-service-sections]')).toHaveText('files');
  await expect(card.locator('[data-comments]')).toBeVisible();
  await card.getByRole('tab', { name: 'Основное', exact: true }).click();
  await expect(card.getByRole('textbox', { name: 'name', exact: true })).toHaveValue(
    'Разработка сайта',
  );
  await page.locator('[data-layout-narrow]').click();
  await expect(card.locator('.card-layout-v5')).toHaveAttribute('data-responsive', 'two');
  const narrow = row.locator('.card-row-widget');
  await expect
    .poll(() =>
      narrow.evaluateAll((nodes) =>
        nodes.map((node) => Math.round(node.getBoundingClientRect().width)),
      ),
    )
    .toEqual([240, 240, 240]);
  const tops = await narrow.evaluateAll((nodes) =>
    nodes.map((node) => Math.round(node.getBoundingClientRect().top)),
  );
  expect(tops[2]!).toBeGreaterThan(tops[0]!);
  await page.screenshot({ path: info.outputPath('card-tabs-and-rows.png') });
  expect(errors).toEqual([]);
});

test('the record form keeps title copy alongside the current draft', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-write', 'clipboard-read']);
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  const heading = page.locator('[data-layout-card] .record-title-field');
  const title = heading.getByRole('textbox');
  const copy = heading.locator('[data-copy-value]');
  await title.fill('');
  await expect(copy).toHaveCount(0);
  await title.fill('Проверка черновика');
  const input = (await title.boundingBox())!;
  const button = (await copy.boundingBox())!;
  expect(button.x - input.x - input.width).toBeGreaterThanOrEqual(-1);
  expect(button.x - input.x - input.width).toBeLessThan(12);
  await copy.click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe('Проверка черновика');
});

test('five collection rows expand in place without losing the field draft', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  const card = page.locator('[data-layout-card]');
  await card.getByRole('button', { name: 'Коллекции', exact: true }).click();
  const items = card.locator('[data-widget-id="items"]');
  await expect(items.locator('[data-collection-row]:visible')).toHaveCount(5);
  await expect(items.getByRole('button', { name: 'Показать ещё 7', exact: true })).toBeVisible();
  const first = items.locator('[data-collection-row]').first().getByRole('textbox');
  await first.fill('Изменённая первая строка');
  await items.getByRole('button', { name: 'Показать ещё 7', exact: true }).click();
  const expanded = page.getByRole('dialog', { name: 'Поле целиком' });
  await expect(expanded.locator('[data-collection-row]:visible')).toHaveCount(12);
  await expect(expanded.locator('[data-collection-row]').first().getByRole('textbox')).toHaveValue(
    'Изменённая первая строка',
  );
  await expanded.getByRole('button', { name: 'Закрыть расширенное поле', exact: true }).click();
  await expect(items.locator('[data-collection-row]:visible')).toHaveCount(5);
  await expect(first).toHaveValue('Изменённая первая строка');
  await page.locator('[data-layout-save]').click();
  await expect(page.locator('[data-form-result]')).toContainText('Изменённая первая строка');
  const chips = card.locator('[data-widget-id="chips"]');
  const visible = chips.locator('[data-collection-row]:visible');
  const lines = await visible.evaluateAll(
    (nodes) => new Set(nodes.map((node) => Math.round(node.getBoundingClientRect().top))).size,
  );
  expect(lines).toBe(5);
  const visibleCount = await visible.count();
  expect(visibleCount).toBeGreaterThan(5);
  await expect(
    chips.getByRole('button', { name: `Показать ещё ${30 - visibleCount}`, exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath('collections-five-rows.png') });
  await page.locator('[data-layout-variant]').click();
  await card.getByRole('button', { name: 'Коллекции', exact: true }).click();
  const group = card.locator('.card-row-widget[data-widget-id="group"]');
  const fullItems = card.locator('[data-widget-id="items"]');
  await expect
    .poll(async () => fullItems.locator('[data-collection-row]:visible').count())
    .toBeGreaterThan(5);
  await expect
    .poll(async () =>
      Math.abs((await group.boundingBox())!.height - (await fullItems.boundingBox())!.height),
    )
    .toBeLessThan(3);
  await expect(fullItems.locator('[data-collection-row]').first().getByRole('textbox')).toHaveValue(
    'Изменённая первая строка',
  );
  const line = group.getByRole('textbox', { name: 'line0', exact: true });
  expect(Math.round((await line.boundingBox())!.height)).toBe(32);
  expect(
    await line.evaluate((input) => {
      const style = getComputedStyle(input);
      return (
        input.getBoundingClientRect().width -
        parseFloat(style.paddingInlineStart) -
        parseFloat(style.paddingInlineEnd)
      );
    }),
  ).toBeGreaterThanOrEqual(160);
  expect(
    Math.round((await group.locator('.record-field-shell').first().boundingBox())!.height),
  ).toBe(36);
  await page.screenshot({ path: info.outputPath('collection-group-height.png') });
  expect(errors).toEqual([]);
});

test('authoring resizes and reorders explicit rows and adds fields to a new independent tab', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  await page.locator('[data-layout-edit]').click();
  const card = page.locator('[data-layout-card]');
  const details = card.locator('[data-card-section="details"]');
  const row = details.locator('[data-card-row="details-row"]');
  await row.getByRole('button', { name: 'Изменить ширину name', exact: true }).press('ArrowLeft');
  await row
    .getByRole('button', { name: 'Изменить ширину quantity', exact: true })
    .press('ArrowRight');
  await expect
    .poll(async () =>
      row
        .locator('.card-row-widget')
        .evaluateAll((nodes) =>
          nodes.map((node) => Math.round(node.getBoundingClientRect().width)),
        ),
    )
    .toEqual([160, 320, 160]);
  const empty = details.locator('[data-card-row="empty-row"]');
  await expect(empty).toBeVisible();
  await expect(details.getByRole('button', { name: /Меню строки/ })).toHaveCount(0);
  await details.getByRole('button', { name: /^Меню секции/ }).click();
  await page.getByRole('menuitem', { name: 'Выбрать поля', exact: true }).click();
  const fieldDialog = page.getByRole('dialog', { name: 'Выбрать поля', exact: true });
  await fieldDialog.getByRole('checkbox', { name: 'extra', exact: true }).check();
  await fieldDialog.getByRole('button', { name: 'Применить' }).click();
  await expect(empty.getByRole('textbox', { name: 'extra', exact: true })).toBeVisible();
  const extra = empty.locator('.card-row-widget');
  const edge = (await extra
    .getByRole('button', { name: 'Изменить ширину extra', exact: true })
    .boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 160, edge.y + edge.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await extra.boundingBox())!.width)).toBe(480);
  await empty.getByRole('button', { name: 'Переместить строку 2', exact: true }).dragTo(row);
  await expect(details.locator('[data-card-row]').first()).toHaveAttribute(
    'data-card-row',
    'empty-row',
  );
  await page.locator('[data-layout-variant]').click();
  await expect(card.getByRole('textbox', { name: 'extra', exact: true })).toBeVisible();
  await expect
    .poll(async () =>
      card
        .locator('[data-card-row="details-row"] .card-row-widget')
        .evaluateAll((nodes) =>
          nodes.map((node) => Math.round(node.getBoundingClientRect().width)),
        ),
    )
    .toEqual([320, 320, 320, 320]);
  await page.locator('[data-layout-variant]').click();
  await expect(details.locator('[data-card-row]').first()).toHaveAttribute(
    'data-card-row',
    'empty-row',
  );
  await card.getByRole('button', { name: 'Добавить вкладку', exact: true }).click();
  await card.getByRole('button', { name: 'Меню вкладки Новая вкладка', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Переименовать', exact: true }).click();
  const title = card.getByRole('textbox', { name: 'Название вкладки', exact: true });
  await title.fill('Дополнительные поля');
  await title.press('Enter');
  await card.getByRole('button', { name: 'Меню вкладки Дополнительные поля', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Добавить виджет', exact: true }).click();
  await fieldDialog.getByRole('checkbox', { name: 'line0', exact: true }).check();
  await fieldDialog.getByRole('button', { name: 'Применить' }).click();
  await expect(card.getByRole('textbox', { name: 'line0', exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Разделы карточки на вкладке', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: 'История', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(card.locator('[data-service-sections]')).toHaveText('history');
  await card.getByRole('tab', { name: 'Основное', exact: true }).click();
  await expect(card.locator('[data-service-sections]')).toHaveText('');
  await card.getByRole('tab', { name: 'Дополнительные поля', exact: true }).click();
  await page.screenshot({ path: info.outputPath('row-editor-new-tab.png') });
  expect(errors).toEqual([]);
});

test('mini-table uses its shared target preset and both mounted consumers refresh after publication', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  const card = page.locator('[data-layout-card]');
  await card.getByRole('button', { name: 'Услуги', exact: true }).click();
  const table = card.locator('[data-widget-id="services-table"]');
  await expect(table.locator('tbody tr')).toHaveCount(5);
  await expect(table.locator('th[data-column-key="email"]')).toBeVisible();
  await expect(table.locator('th[data-column-key="amount"]')).toHaveCount(0);
  await expect(
    table.getByRole('link', { name: 'service1@example.com', exact: true }),
  ).toHaveAttribute('href', 'mailto:service1@example.com');
  await expect(table.getByRole('button', { name: /Показать ещё 4/ })).toBeVisible();
  expect(Math.round((await table.boundingBox())!.width)).toBe(640);
  await page.locator('[data-layout-edit]').click();
  await table.getByRole('button', { name: 'Меню виджета services', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настройки полей', exact: true }).click();
  const panel = page.getByRole('dialog');
  await expect(
    panel.getByRole('heading', { name: 'Мини-таблица в карточке', exact: true }),
  ).toBeVisible();
  await expect(panel.getByRole('spinbutton')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  const boundary = table.getByRole('button', { name: 'Ширина: name', exact: true });
  const edge = (await boundary.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 60, edge.y + edge.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.locator('[data-layout-publish]').click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  for (const consumer of [table, page.locator('[data-second-widget]')]) {
    await expect
      .poll(async () =>
        Math.round((await consumer.locator('th[data-column-key="name"]').boundingBox())!.width),
      )
      .toBe(240);
  }
  await page.screenshot({ path: info.outputPath('shared-mini-preset.png') });
  expect(errors).toEqual([]);
});

test('relation list widgets cap five records and expand the native collection with chips support', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  const list = page.locator('[data-relation-list]');
  await expect(list.locator('[data-collection-row]:visible')).toHaveCount(5);
  await list.getByRole('button', { name: 'Показать ещё 4', exact: true }).click();
  const expanded = page.getByRole('dialog', { name: 'Поле целиком' });
  await expect(expanded.locator('[data-collection-row]:visible')).toHaveCount(9);
  await expect(expanded.getByRole('link', { name: 'Услуга 9', exact: true })).toBeVisible();
  await expanded.getByRole('button', { name: 'Закрыть расширенное поле', exact: true }).click();
  await expect(list.locator('[data-collection-row]:visible')).toHaveCount(5);
  await list.locator('[data-relation-chips]').click();
  await expect(list.locator('[data-slot="item"]:visible')).toHaveCount(9);
  await expect(list.getByRole('button', { name: /^Показать ещё/ })).toHaveCount(0);
  await expect(
    list.getByRole('button', { name: 'Развернуть: services', exact: true }),
  ).toBeVisible();
  const chips = list.locator('.relation-chip-input');
  const wideHeight = (await chips.boundingBox())!.height;
  await list.evaluate((section) => {
    section.style.width = '200px';
  });
  await expect.poll(async () => (await chips.boundingBox())!.height).toBeGreaterThan(wideHeight);
  const last = list.locator('[data-slot="item"]').last();
  expect((await last.boundingBox())!.y + (await last.boundingBox())!.height).toBeLessThanOrEqual(
    (await chips.boundingBox())!.y + (await chips.boundingBox())!.height + 1,
  );
  await expect(list.getByRole('button', { name: /^Показать ещё/ })).toHaveCount(0);
  await list.evaluate((section) => {
    section.style.width = '640px';
  });
  const picker = chips.getByRole('button', { name: 'Выбрать', exact: true });
  await expect(picker).toHaveAttribute('aria-haspopup', 'dialog');
  const frame = await chips.boundingBox();
  const action = await picker.boundingBox();
  expect(action!.x + action!.width).toBeCloseTo(frame!.x + frame!.width, 0);
  expect(action!.height).toBeCloseTo(frame!.height, 0);
  await picker.click();
  const pickerDialog = page.getByRole('dialog', { name: /^Выбрать:/ });
  await expect(pickerDialog.getByRole('option', { name: 'Свободная услуга' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pickerDialog).toBeHidden();
  await expect(chips).toHaveCSS('box-shadow', 'none');
  const search = chips.locator('input[data-slot="input"]');
  await expect(search).toHaveCSS('outline-style', 'none');
  expect(
    await search.evaluate((input) =>
      [...getComputedStyle(input).boxShadow.matchAll(/(-?[\d.]+)px/g)].every(
        ([, length]) => Number(length) === 0,
      ),
    ),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath('relation-list-collection.png') });
  expect(errors).toEqual([]);
});

test('a single related tag occupies one row with no overflow action', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/card-layout.html?oneRelation`);
  const list = page.locator('[data-relation-list]');
  await list.locator('[data-relation-chips]').click();
  await expect(list.locator('[data-slot="item"]')).toHaveText('Услуга 1');
  await expect(list.getByRole('button', { name: /^Показать ещё/ })).toHaveCount(0);
  const expand = list.locator('header').getByRole('button', { name: /^Развернуть:/ });
  await expand.click();
  await expect(
    page.getByRole('dialog').getByRole('row').filter({ hasText: 'Услуга 1' }),
  ).toBeVisible();
});

test('a teleported collection keeps its draft and scroll while a nested drawer owns focus', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  await page.locator('[data-collection-modal]').click();
  const parent = page.locator('[data-collection-parent]');
  await parent.getByRole('button', { name: 'Показать ещё 75', exact: true }).click();
  const dialog = page.locator('dialog.widget-surface__dialog[open]');
  const input = dialog.getByRole('textbox', { name: 'Значение коллекции 1', exact: true });
  await input.fill('Несохранённый черновик коллекции');
  await dialog.evaluate((node) => (node.scrollTop = 140));
  await expect.poll(() => dialog.evaluate((node) => node.scrollTop)).toBe(140);
  await dialog.locator('[data-collection-child-open]').click();
  const child = page.locator('[data-collection-child]');
  await child
    .getByRole('textbox', { name: 'Черновик дочерней карточки', exact: true })
    .fill('Можно вводить');
  await expect(child.getByRole('textbox')).toBeFocused();
  await expect(dialog).toHaveAttribute('inert');
  expect(await dialog.evaluate((node) => node.matches(':modal'))).toBe(false);
  await expect(
    dialog.getByRole('button', {
      name: 'Закрыть расширенное поле',
      exact: true,
      includeHidden: true,
    }),
  ).toBeDisabled();
  await page.screenshot({ path: info.outputPath('collection-with-drawer.png') });
  await child.locator('[data-collection-child-close]').click();
  await expect(child).toHaveCount(0);
  await expect.poll(() => dialog.evaluate((node) => node.matches(':modal'))).toBe(true);
  await expect.poll(() => dialog.evaluate((node) => node.scrollTop)).toBe(140);
  await expect(input).toHaveValue('Несохранённый черновик коллекции');
  await dialog.getByRole('button', { name: 'Закрыть расширенное поле', exact: true }).click();
  await expect(
    parent.getByRole('textbox', { name: 'Значение коллекции 1', exact: true }),
  ).toHaveValue('Несохранённый черновик коллекции');
  await expect(parent.locator('[data-collection-row]:visible')).toHaveCount(5);
  await page.screenshot({ path: info.outputPath('collection-nested-drawer.png') });
  await parent.locator('[data-collection-parent-close]').click();
  expect(errors).toEqual([]);
});

for (const variant of ['standard', 'full']) {
  test(`projected email matches the native half-unit row in the ${variant} card`, async ({
    page,
  }) => {
    await page.goto(
      `${fixture}/tests/fixtures/card-layout.html?workspace&projectedEmail&variant=${variant}`,
    );
    const native = page.locator('.record-field-shell[data-field-key="email"]').first();
    const projected = page.locator('.record-field-shell[data-field-key="service.email"]').first();
    const projectedMail = projected.getByRole('link', { name: 'service1@example.com' });
    await expect(projectedMail).toHaveAttribute('href', 'mailto:service1@example.com');
    await expect(projected.locator('input, textarea, [contenteditable="true"]')).toHaveCount(0);
    await expect(native.getByRole('textbox', { name: 'email' })).toHaveValue('order@example.com');
    await expect(native.getByRole('link', { name: 'order@example.com' })).toHaveAttribute(
      'href',
      'mailto:order@example.com',
    );
    const geometry = (row: typeof native) =>
      row.evaluate((shell) => {
        const label = shell.querySelector('[data-slot="label"]')!;
        const rect = shell.getBoundingClientRect();
        const control = shell.querySelector('.record-control')!;
        const input = control.querySelector('input[type="email"]');
        const value = input ?? control.querySelector('a[href^="mailto:"]')!;
        const labelRect = label.getBoundingClientRect();
        const valueRect = value.getBoundingClientRect();
        const valueInset = input ? parseFloat(getComputedStyle(input).paddingInlineStart) : 0;
        return {
          height: Math.round(rect.height),
          labelLeft: Math.round(labelRect.left - rect.left),
          labelTop: Math.round(labelRect.top - rect.top),
          labelSize: getComputedStyle(label).fontSize,
          valueLeft: Math.round(valueRect.left - rect.left + valueInset),
          valueMiddle: Math.round(valueRect.top + valueRect.height / 2 - rect.top),
          valueSize: getComputedStyle(value).fontSize,
        };
      });
    expect(await geometry(projected)).toEqual(await geometry(native));
  });
}

test('section field picker preserves click order, appends grouped selections and supports independent variants', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  await page.locator('[data-layout-edit]').click();
  const menu = page
    .locator('[data-card-section="details"]')
    .getByRole('button', { name: /^Меню секции/ });
  const choose = async () => {
    await menu.click();
    await page.getByRole('menuitem', { name: 'Выбрать поля', exact: true }).click();
    return page.getByRole('dialog', { name: 'Выбрать поля', exact: true });
  };
  const keys = async (full: boolean) => {
    const source = JSON.parse((await page.locator('[data-layout-source]').textContent())!);
    const section = (full ? source.fullLayout : source).tabs.find(
      (item: { id: string }) => item.id === 'details',
    );
    return section.widgets
      .filter((item: { kind: string }) => item.kind === 'field')
      .map((item: { field: string }) => item.field);
  };
  const dialog = await choose();
  const before = await keys(false);
  await dialog.getByRole('checkbox', { name: 'phone', exact: true }).check();
  await dialog.getByRole('checkbox', { name: 'extra', exact: true }).check();
  await dialog.getByRole('button', { name: /ServiceItem/ }).click();
  const related = dialog
    .locator('section')
    .filter({ has: page.getByRole('button', { name: /ServiceItem/ }) });
  await related.getByRole('checkbox', { name: 'email', exact: true }).check();
  await related.getByRole('checkbox', { name: /Выбрать все/ }).click();
  const ordered = [...before, 'phone', 'extra', 'service.email', 'service.name', 'service.amount'];
  await expect.poll(() => keys(false)).toEqual(ordered);
  await expect.poll(() => keys(true)).toEqual(expect.arrayContaining(ordered));
  await dialog.getByRole('button', { name: 'Применить' }).click();

  await menu.click();
  await page.getByRole('menuitem', { name: 'Настройки секции', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Настройки секции' });
  await settings.getByRole('checkbox', { name: 'Независимый набор полей' }).check();
  await settings.getByRole('button', { name: 'Применить' }).click();
  await page.locator('[data-layout-variant]').click();
  await choose();
  await dialog.getByRole('checkbox', { name: 'extra', exact: true }).uncheck();
  await dialog.getByRole('button', { name: 'Применить' }).click();
  await expect.poll(() => keys(true)).not.toContain('extra');
  await expect.poll(() => keys(false)).toContain('extra');
});
