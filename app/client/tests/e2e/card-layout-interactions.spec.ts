import { expect, test, type Locator, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_LAYOUT_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated layout fixture server');
test.use({ viewport: { width: 1920, height: 1600 } });
const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(error.message));
});
test.afterEach(({ page }) => expect(pageErrors.get(page)).toEqual([]));

async function settle(page: Page) {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((item) => item.finished.catch(() => undefined))),
  );
}
async function point(page: Page, target: Locator) {
  await settle(page);
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 18), { steps: 1 });
}
async function start(page: Page, handle: Locator) {
  await handle.hover();
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 8, box.y + box.height / 2, { steps: 1 });
}
async function open(page: Page, query = '') {
  await page.goto(`${fixture}/tests/fixtures/card-layout.html${query}`);
  await page.locator('[data-layout-drag-cases]').click();
  await page.locator('[data-layout-edit]').click();
  return page.locator('[data-layout-card]');
}
const ids = (items: Locator, attribute: string) =>
  items.evaluateAll((nodes, key) => nodes.map((item) => item.getAttribute(key)), attribute);

for (const viewer of [false, true]) {
  test(`normal record workspace double click ${viewer ? 'respects viewer permission' : 'opens field settings through authoring'}`, async ({
    page,
  }) => {
    await page.goto(
      `${fixture}/tests/fixtures/card-layout.html?workspace=1${viewer ? '&viewer=1' : ''}`,
    );
    const card = page.locator('.record-workspace');
    await card.getByRole('button', { name: 'Поля', exact: true }).click();
    const widget = card.locator('.card-row-widget[data-widget-id="name"]');
    await widget.getByRole('textbox', { name: 'name', exact: true }).click();
    await widget.getByRole('textbox', { name: 'name', exact: true }).dblclick();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(card).not.toHaveClass(/record-workspace--customize/);
    await widget.locator('.record-field-heading > :first-child').dblclick();
    if (viewer) {
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(card).not.toHaveClass(/record-workspace--customize/);
      return;
    }
    await expect(
      page.getByRole('dialog', { name: 'Редактировать поле: name', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(card).not.toHaveClass(/record-workspace--customize/);
    const fields = card.getByRole('button', { name: 'Поля', exact: true });
    if ((await fields.getAttribute('aria-expanded')) === 'false') await fields.click();
    await widget.dblclick({ position: { x: 20, y: 2 } });
    await expect(
      page.getByRole('dialog', { name: 'Редактировать поле: name', exact: true }),
    ).toBeVisible();
  });
}

for (const variant of ['standard', 'full'])
  test(`opens only the field dialog and publishes the selected related field in the ${variant} card`, async ({
    page,
  }) => {
    await page.goto(`${fixture}/tests/fixtures/card-layout.html?workspace=1&variant=${variant}`);
    const card = page.locator('.record-workspace');
    await card.getByRole('button', { name: 'Поля', exact: true }).click();
    await card
      .locator(
        '[data-card-row="details-row"] [data-widget-id="name"] .record-field-heading > :first-child',
      )
      .first()
      .dblclick();
    await page.getByRole('dialog', { name: /Редактировать поле/ }).waitFor();
    await page.keyboard.press('Escape');
    await card.locator('.widget-main-settings:visible').click();
    await page.getByRole('menuitem', { name: 'Настройки полей' }).click();
    const dialog = page.getByRole('dialog', { name: 'Настройки полей' });
    const panel = page.getByRole('dialog', { name: 'Настройки виджета', exact: true });
    await expect(panel).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    await expect(panel).toHaveCount(0);
    await card.locator('.widget-main-settings:visible').click();
    await page.getByRole('menuitem', { name: 'Настройки полей' }).click();
    await dialog.getByRole('button', { name: /ServiceItem/ }).click();
    await dialog.getByRole('checkbox', { name: 'email', exact: true }).click();
    await dialog.getByRole('button', { name: 'Применить' }).click();
    await expect(card).toContainText('service1@example.com');
    await expect(panel).toHaveCount(0);
    if (variant === 'full') {
      const collection = card.locator('[data-card-section="collections"]');
      const group = collection.locator('[data-widget-id="group"]').first();
      if (!(await group.isVisible()))
        await collection.getByRole('button', { name: 'Коллекции', exact: true }).click();
      await group.getByRole('button', { name: /Меню виджета Линейные поля/ }).click();
      await page.getByRole('menuitem', { name: 'Настройки полей' }).click();
      await dialog.getByRole('button', { name: /ServiceItem/ }).click();
      const email = dialog.getByRole('checkbox', { name: 'email', exact: true });
      await expect(email).not.toBeChecked();
      await email.click();
      await dialog.getByRole('button', { name: 'Применить' }).click();
      await expect(group).toContainText('service1@example.com');
      await expect(card.locator('.record-widget--fixed').first()).toContainText(
        'service1@example.com',
      );
      await expect(panel).toHaveCount(0);
      await group.getByRole('button', { name: /Меню виджета Линейные поля/ }).click();
      await page.getByRole('menuitem', { name: 'Настройки виджета' }).click();
      await expect(panel).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(panel).not.toBeVisible();
    }
    await page.getByRole('button', { name: 'Сохранить', exact: true }).first().click();
    await expect(card).not.toHaveClass(/record-workspace--customize/);
    await expect(card).toContainText('service1@example.com');
  });

test('the same field can swap A to B to A to C and back again in a later drag', async ({
  page,
}, info) => {
  const card = await open(page);
  const row = card.locator('[data-card-row="details-row"]');
  const name = row.locator('[data-widget-id="name"]');
  const quantity = row.locator('[data-widget-id="quantity"]');
  const unit = row.locator('[data-widget-id="unit"]');
  const order = () => ids(row.locator('.card-row-widget'), 'data-widget-id');
  const input = name.getByRole('textbox', { name: 'name', exact: true });
  await input.fill('Сохранить черновик');
  await start(page, name.locator('.record-field-heading > :first-child'));
  await point(page, quantity);
  await expect.poll(order).toEqual(['quantity', 'name', 'unit']);
  await point(page, quantity);
  await expect.poll(order).toEqual(['name', 'quantity', 'unit']);
  await point(page, unit);
  await expect.poll(order).toEqual(['unit', 'quantity', 'name']);
  await page.mouse.up();
  await expect.poll(order).toEqual(['unit', 'quantity', 'name']);
  await start(page, name.locator('.record-field-heading > :first-child'));
  await point(page, unit);
  await expect.poll(order).toEqual(['name', 'quantity', 'unit']);
  await page.mouse.up();
  await expect(input).toHaveValue('Сохранить черновик');
  await page.screenshot({ path: info.outputPath('field-repeated-swaps.png') });
});

test('a held field crosses the displaced field at its current midpoint', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const card = await open(page);
  const row = card.locator('[data-card-row="details-row"]');
  const name = row.locator('[data-widget-id="name"]');
  const quantity = row.locator('[data-widget-id="quantity"]');
  const order = () => ids(row.locator('.card-row-widget'), 'data-widget-id');
  const original = await order();
  const canonical = await page.locator('[data-layout-source]').textContent();
  await start(page, name.locator('.record-field-heading > :first-child'));
  const initial = (await quantity.boundingBox())!;
  await page.mouse.move(initial.x + initial.width * 0.8, initial.y + initial.height / 2);
  await expect.poll(order).toEqual(['quantity', 'name', 'unit']);

  const displaced = (await quantity.boundingBox())!;
  expect(displaced.x).toBeLessThan(initial.x);
  await page.mouse.move(displaced.x + displaced.width * 0.75, displaced.y + displaced.height / 2);
  expect(await order()).toEqual(['quantity', 'name', 'unit']);
  await page.mouse.move(displaced.x + displaced.width * 0.25, displaced.y + displaced.height / 2);
  await expect.poll(order).toEqual(original);
  await page.mouse.up();
  await expect(page.locator('.card-layout-drag-ghost')).toHaveCount(0);
  expect(JSON.parse((await page.locator('[data-layout-source]').textContent())!)).toEqual(
    JSON.parse(canonical!),
  );
});

test('grouped fields return to an occupied original slot and cancel restores the complete document', async ({
  page,
}) => {
  const card = await open(page);
  const group = card.locator('.card-row-widget[data-widget-id="group"]');
  const first = group.locator('[data-field-drop-id="line0"]');
  const second = group.locator('[data-field-drop-id="line1"]');
  const third = group.locator('[data-field-drop-id="line2"]');
  const order = () => ids(group.locator('[data-field-drop-id]'), 'data-field-drop-id');
  const original = await page.locator('[data-layout-source]').textContent();
  await start(page, first.locator('.record-field-heading > :first-child'));
  await point(page, second);
  await expect.poll(async () => (await order()).slice(0, 3)).toEqual(['line1', 'line0', 'line2']);
  await point(page, second);
  await expect.poll(async () => (await order()).slice(0, 3)).toEqual(['line0', 'line1', 'line2']);
  await point(page, third);
  await expect.poll(async () => (await order()).slice(0, 3)).toEqual(['line2', 'line1', 'line0']);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect.poll(async () => (await order()).slice(0, 3)).toEqual(['line0', 'line1', 'line2']);
  expect(await page.locator('[data-layout-source]').textContent()).toBe(original);
});

for (const kind of ['row', 'section', 'tab'] as const) {
  test(`${kind} drag reverses repeated occupied swaps and cancels without saving`, async ({
    page,
  }) => {
    const card = await open(page);
    const values = {
      row: ['details-row', 'empty-row', 'collections-row'],
      section: ['details', 'collections', 'services'],
      tab: ['main-tab', 'second-tab', 'third-tab'],
    }[kind];
    const items = card.locator(`[data-card-${kind}]`);
    const first = card.locator(`[data-card-${kind}="${values[0]}"]`);
    const second = card.locator(`[data-card-${kind}="${values[1]}"]`);
    const third = card.locator(`[data-card-${kind}="${values[2]}"]`);
    const order = () => ids(items, `data-card-${kind}`);
    const original = await order();
    const canonical = await page.locator('[data-layout-source]').textContent();
    const handle =
      kind === 'row'
        ? first.locator('.card-layout-row-v5__drag')
        : kind === 'section'
          ? first.getByRole('button', { name: 'Переместить секцию Поля', exact: true })
          : first.getByRole('tab');
    const target = (item: Locator) =>
      kind === 'section' ? item.locator('.card-layout-v5__section-heading') : item;
    await start(page, handle);
    await point(page, target(second));
    await expect.poll(order).not.toEqual(original);
    await point(page, target(second));
    await expect.poll(order).toEqual(original);
    await point(page, target(third));
    await expect.poll(order).not.toEqual(original);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect.poll(order).toEqual(original);
    expect(await page.locator('[data-layout-source]').textContent()).toBe(canonical);
    await start(page, handle);
    await point(page, target(second));
    await page.mouse.up();
    await expect.poll(order).not.toEqual(original);
    await start(page, handle);
    await point(page, target(second));
    await page.mouse.up();
    await expect.poll(order).toEqual(original);
  });
}

test('field and group editing controls occupy one predictable edge and expose resize cursors', async ({
  page,
}) => {
  const card = await open(page);
  await expect(
    card.locator('[data-widget-kind="field"] > .card-row-widget__drag, .field-move-handle'),
  ).toHaveCount(0);
  const row = card.locator('[data-card-row="details-row"]');
  const grip = row.getByRole('button', { name: 'Переместить строку 1', exact: true });
  await expect(row.getByRole('button', { name: /Меню строки/ })).toHaveCount(0);
  const rowBox = (await row.boundingBox())!;
  const gripBox = (await grip.boundingBox())!;
  expect(Math.abs(gripBox.y + gripBox.height / 2 - rowBox.y - rowBox.height / 2)).toBeLessThan(1);
  expect(gripBox.x).toBeGreaterThanOrEqual(rowBox.x);
  const group = card.locator('.card-row-widget[data-widget-id="group"]');
  await expect(group.locator('.record-group-title')).toHaveCount(0);
  await expect(
    group.getByRole('button', { name: 'Меню виджета Линейные поля', exact: true }),
  ).toHaveCount(1);
  const linear = group.locator('[data-field-drop-id="line0"]');
  const linearMenu = (await linear
    .getByRole('button', { name: 'Меню виджета line0', exact: true })
    .boundingBox())!;
  const label = (await linear.locator('.record-field-heading > :first-child').boundingBox())!;
  expect(linearMenu.x + linearMenu.width).toBeLessThanOrEqual(label.x + 1);
  for (const resize of [
    row.locator('[data-widget-id="name"] .card-row-widget__resize'),
    linear.locator('.widget-label-resize'),
    card.locator('.card-row-widget[data-widget-id="items"] .card-row-widget__resize'),
  ]) {
    await resize.hover();
    expect(
      await resize.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return getComputedStyle(
          document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)!,
        ).cursor;
      }),
    ).toBe('ew-resize');
  }
});

test('a group reaches 480 pixels and its label width has a content minimum and a 240 pixel maximum', async ({
  page,
}) => {
  const card = await open(page);
  const group = card.locator('.card-row-widget[data-widget-id="group"]');
  await group.locator('.card-row-widget__resize').press('ArrowLeft');
  await settle(page);
  expect(Math.round((await group.boundingBox())!.width)).toBe(480);
  const boundary = group.locator('[data-field-drop-id="line0"] .widget-label-resize');
  for (let index = 0; index < 25; index++) await boundary.press('Shift+ArrowRight');
  expect(
    await boundary.evaluate((element) =>
      parseFloat(getComputedStyle(element).getPropertyValue('--record-label-width')),
    ),
  ).toBe(240);
  for (let index = 0; index < 30; index++) await boundary.press('Shift+ArrowLeft');
  const labelWidth = await boundary.evaluate((element) =>
    parseFloat(getComputedStyle(element).getPropertyValue('--record-label-width')),
  );
  const textWidth = await group
    .locator('[data-field-drop-id="line0"] .record-field-heading > :first-child')
    .evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return Math.ceil(range.getBoundingClientRect().width);
    });
  expect(labelWidth).toBeGreaterThanOrEqual(textWidth);
  expect(labelWidth).toBeLessThan(60);
});

test('label resizing in a 480 pixel group preserves the phone text segment and actual action widths', async ({
  page,
}, info) => {
  const card = await open(page, '?phone=1');
  const group = card.locator('.card-row-widget[data-widget-id="group"]');
  const boundary = group.locator('[data-field-drop-id="line0"] .widget-label-resize');
  const labelWidth = () =>
    boundary.evaluate((element) =>
      parseFloat(getComputedStyle(element).getPropertyValue('--record-label-width')),
    );
  for (let index = 0; index < 25; index++) await boundary.press('Shift+ArrowRight');
  await expect.poll(labelWidth).toBe(240);
  await group.locator('.card-row-widget__resize').press('ArrowLeft');
  await settle(page);
  expect(Math.round((await group.boundingBox())!.width)).toBe(480);
  await expect.poll(labelWidth).toBeLessThan(240);
  const phone = group.locator('[data-field-drop-id="phone"]');
  await expect
    .poll(() =>
      phone.evaluate((element) => {
        const control = element.querySelector('.phone-control')!.getBoundingClientRect();
        return control.right - element.getBoundingClientRect().right;
      }),
    )
    .toBeLessThanOrEqual(1);
  await expect
    .poll(() =>
      phone.evaluate((element) => {
        const input = element.querySelector('.phone-control__number')!.getBoundingClientRect();
        const actions = element.querySelector('.phone-control__actions')!.getBoundingClientRect();
        return input.right - actions.left;
      }),
    )
    .toBeLessThanOrEqual(1);
  await group.locator('.card-row-widget__resize').press('ArrowRight');
  await expect.poll(labelWidth).toBe(240);
  await group.locator('.card-row-widget__resize').press('ArrowLeft');
  await expect.poll(labelWidth).toBeLessThan(240);
  for (let index = 0; index < 25; index++) await boundary.press('Shift+ArrowRight');
  const dimensions = await phone.evaluate((element) => {
    const input = element.querySelector<HTMLInputElement>('.phone-control__number')!;
    const style = getComputedStyle(input);
    const control = element.querySelector('.phone-control')!.getBoundingClientRect();
    const container = element.getBoundingClientRect();
    return {
      text:
        input.getBoundingClientRect().width -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight) -
        parseFloat(style.borderLeftWidth) -
        parseFloat(style.borderRightWidth),
      minWidth: style.minWidth,
      inputWidth: style.width,
      rectWidth: input.getBoundingClientRect().width,
      offsetWidth: input.offsetWidth,
      clientWidth: input.clientWidth,
      borders: [style.borderLeftWidth, style.borderRightWidth],
      boxSizing: style.boxSizing,
      textMinimum: style.getPropertyValue('--field-text-min-width'),
      padding: [style.paddingLeft, style.paddingRight],
      right: control.right,
      available: container.right,
      label: parseFloat(getComputedStyle(element).getPropertyValue('--record-label-width')),
    };
  });
  await info.attach('phone-label-geometry', {
    body: JSON.stringify(dimensions, null, 2),
    contentType: 'application/json',
  });
  expect(dimensions.text).toBeGreaterThanOrEqual(160);
  expect(dimensions.right).toBeLessThanOrEqual(dimensions.available + 1);
  expect(dimensions.label).toBeLessThan(240);
  await page.screenshot({ path: info.outputPath('group-480-phone-label-limit.png') });
});

test('a dragged group preserves each field box and inherited spacing in the ghost', async ({
  page,
}, info) => {
  const card = await open(page);
  const group = card.locator('.card-row-widget[data-widget-id="group"]');
  const geometry = (root: Locator) =>
    root.evaluate((element) => {
      const origin = element.getBoundingClientRect();
      return Array.from(
        element.querySelectorAll(
          '.record-field-placement, .record-field-shell, .record-field-heading > :first-child',
        ),
      )
        .filter((item) => item.getBoundingClientRect().height > 0)
        .map((item) => {
          const box = item.getBoundingClientRect();
          return {
            x: Math.round(box.x - origin.x),
            y: Math.round(box.y - origin.y),
            width: Math.round(box.width),
            height: Math.round(box.height),
          };
        });
    });
  const before = await geometry(group);
  const order = () =>
    ids(card.locator('[data-card-row="collections-row"] > .card-row-widget'), 'data-widget-id');
  await start(page, group.locator('.card-row-widget__drag'));
  await expect(page.locator('.card-layout-drag-ghost')).toHaveCount(1);
  expect(await geometry(page.locator('.card-layout-drag-ghost'))).toEqual(before);
  await point(page, card.locator('.card-row-widget[data-widget-id="items"]'));
  await expect.poll(order).toEqual(['items', 'group']);
  await point(page, card.locator('.card-row-widget[data-widget-id="items"]'));
  await expect.poll(order).toEqual(['group', 'items']);
  await point(page, card.locator('.card-row-widget[data-widget-id="other-group"]'));
  await expect(
    card.locator('[data-card-row="other-group-row"] > .card-row-widget'),
  ).toHaveAttribute('data-widget-id', 'group');
  await page.screenshot({ path: info.outputPath('group-preview-spacing.png') });
  await page.mouse.up();
  await start(page, group.locator('.card-row-widget__drag'));
  await point(page, card.locator('.card-row-widget[data-widget-id="other-group"]'));
  await page.mouse.up();
  await expect.poll(order).toEqual(['group', 'items']);
});

for (const cancel of [false, true]) {
  test(`moving across a group placeholder's hidden fields ${cancel ? 'still allows Escape to restore the document' : 'keeps the swap when dropped'}`, async ({
    page,
  }) => {
    const card = await open(page);
    const group = card.locator('.card-row-widget[data-widget-id="group"]');
    const order = () =>
      ids(card.locator('[data-card-row="collections-row"] > .card-row-widget'), 'data-widget-id');
    const original = await page.locator('[data-layout-source]').textContent();
    await start(page, group.locator('.card-row-widget__drag'));
    await point(page, card.locator('.card-row-widget[data-widget-id="items"]'));
    await expect.poll(order).toEqual(['items', 'group']);
    for (const id of ['line0', 'line2']) {
      await point(page, group.locator(`[data-field-drop-id="${id}"]`));
      await expect(page.locator('html')).toHaveAttribute('data-drag-cursor', 'grabbing');
      await expect.poll(order).toEqual(['items', 'group']);
    }
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect.poll(order).toEqual(cancel ? ['group', 'items'] : ['items', 'group']);
    if (cancel) expect(await page.locator('[data-layout-source]').textContent()).toBe(original);
  });
}

test('heading and free surface double clicks open the real field settings dialog and inputs remain editable', async ({
  page,
}) => {
  const card = await open(page);
  const widget = card.locator('.card-row-widget[data-widget-id="name"]');
  const input = widget.getByRole('textbox', { name: 'name', exact: true });
  await input.click();
  await input.fill('Обычный ввод');
  await input.dblclick();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await widget.locator('.record-field-heading > :first-child').dblclick();
  await expect(
    page.getByRole('dialog', { name: 'Редактировать поле: name', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await widget.dblclick({ position: { x: 20, y: 2 } });
  await expect(
    page.getByRole('dialog', { name: 'Редактировать поле: name', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  const owner = card.locator('.card-layout-v5__main [data-widget-id="owner"]');
  await owner.locator('.record-field-heading > :first-child').dblclick();
  await expect(
    page.getByRole('dialog', { name: 'Редактировать поле: owner', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('Обычный ввод');
});

for (const variant of ['standard', 'full']) {
  test(`the ${variant} card owns placement commands once per section`, async ({ page }) => {
    const card = await open(page);
    if (variant === 'full') await page.locator('[data-layout-variant]').click();
    const section = card.locator('[data-card-section="details"]');
    const menu = section.getByRole('button', { name: /^Меню секции/ });
    await expect(section.getByRole('button', { name: /Меню строки/ })).toHaveCount(0);
    await menu.click();
    await expect(page.getByRole('menuitem', { name: 'Добавить поле', exact: true })).toHaveCount(0);
    for (const label of [
      'Выбрать поля',
      'Создать поле',
      'Добавить группу полей',
      'Добавить мультисвязь',
      'Добавить аналитику',
      'Добавить пустую строку',
    ]) {
      await expect(page.getByRole('menuitem', { name: label, exact: true })).toHaveCount(1);
    }
    await expect(page.getByRole('menuitem', { name: /Переместить (выше|ниже)/ })).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Создать поле', exact: true }).click();
    const createDialog = page.getByRole('dialog', { name: 'Новое поле', exact: true });
    await expect(createDialog).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Выбрать поля' })).toHaveCount(0);
    const inputs = createDialog.getByRole('textbox');
    await inputs.nth(0).fill('Номер студии');
    await inputs.nth(1).fill('studioNumber');
    await createDialog.getByRole('button', { name: /^(Save|Сохранить)$/ }).click();
    await expect(createDialog).toBeHidden();
    const source = JSON.parse((await page.locator('[data-layout-source]').textContent())!);
    const edited = variant === 'full' ? source.fullLayout : source;
    const details = edited.tabs.find((item: { id: string }) => item.id === 'details');
    expect(details.widgets).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'studioNumber' })]),
    );
    await menu.click();
    const rows = section.locator('[data-card-row]');
    const before = details.rows.length;
    await expect(rows).toHaveCount(before);
    await page.getByRole('menuitem', { name: 'Добавить пустую строку', exact: true }).click();
    await expect(rows).toHaveCount(before + 1);
    await menu.click();
    const remove = page.getByRole('menuitem', { name: 'Удалить пустую строку', exact: true });
    if (await remove.getAttribute('aria-haspopup')) {
      await remove.hover();
      await page
        .getByRole('menuitem', { name: /^Строка \d+$/ })
        .last()
        .click();
    } else await remove.click();
    await expect(rows).toHaveCount(before);
  });
}

test.describe('card drag pointer ownership', () => {
  test.use({ hasTouch: true });

  test('a foreign touch cancel keeps the mouse swap, while rejected releases and owned cancels restore the draft', async ({
    page,
  }) => {
    const card = await open(page);
    const row = card.locator('[data-card-row="details-row"]');
    const name = row.locator('.card-row-widget[data-widget-id="name"]');
    const quantity = row.locator('.card-row-widget[data-widget-id="quantity"]');
    const handle = name.locator('.record-field-heading > :first-child');
    const input = name.getByRole('textbox', { name: 'name', exact: true });
    const saved = page.locator('[data-layout-source]');
    const ghost = page.locator('.card-layout-drag-ghost');
    const order = () => ids(row.locator('.card-row-widget'), 'data-widget-id');
    await input.fill('Черновик при отмене переноса');
    const initial = await saved.textContent();
    const outside = (await page.locator('[data-layout-drag-cases]').boundingBox())!;
    const foreign = {
      x: Math.round(outside.x + outside.width / 2),
      y: Math.round(outside.y + outside.height / 2),
    };
    const cdp = await page.context().newCDPSession(page);
    const touch = (
      type: 'touchStart' | 'touchMove' | 'touchCancel',
      point?: { x: number; y: number },
    ) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });

    await start(page, handle);
    await point(page, quantity);
    await expect.poll(order).toEqual(['quantity', 'name', 'unit']);
    await touch('touchStart', foreign);
    await touch('touchCancel');
    await expect(ghost).toHaveCount(1);
    expect(await order()).toEqual(['quantity', 'name', 'unit']);
    await page.mouse.move(foreign.x, foreign.y);
    await page.mouse.up();
    await expect.poll(order).toEqual(['name', 'quantity', 'unit']);
    expect(await saved.textContent()).toBe(initial);

    await settle(page);
    const from = (await handle.boundingBox())!;
    const to = (await quantity.boundingBox())!;
    await touch('touchStart', {
      x: Math.round(from.x + from.width / 2),
      y: Math.round(from.y + from.height / 2),
    });
    await touch('touchMove', {
      x: Math.round(to.x + to.width / 2),
      y: Math.round(to.y + Math.min(to.height / 2, 18)),
    });
    await expect.poll(order).toEqual(['quantity', 'name', 'unit']);
    await touch('touchCancel');
    await expect.poll(order).toEqual(['name', 'quantity', 'unit']);
    await expect(ghost).toHaveCount(0);
    expect(await saved.textContent()).toBe(initial);

    await settle(page);
    await start(page, handle);
    await point(page, quantity);
    await page.mouse.up();
    await expect.poll(order).toEqual(['quantity', 'name', 'unit']);
    await expect(ghost).toHaveCount(0);
    await expect(input).toHaveValue('Черновик при отмене переноса');
    expect(await saved.textContent()).not.toBe(initial);
  });
});

test('a tall displaced section does not swap back while the pointer continues through its overlap', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const card = await open(page);
  const first = card.locator('[data-card-section="details"]');
  const second = card.locator('[data-card-section="collections"]');
  const order = () => ids(card.locator('[data-card-section]'), 'data-card-section');
  const original = await order();
  await start(page, first.getByRole('button', { name: 'Переместить секцию Поля', exact: true }));
  const heading = (await second.locator('.card-layout-v5__section-heading').boundingBox())!;
  const x = heading.x + heading.width / 2;
  const y = heading.y + 4;
  await page.mouse.move(x, y);
  await expect.poll(order).toEqual(['collections', 'details', ...original.slice(2)]);
  const displaced = (await second.boundingBox())!;
  expect(displaced.y + displaced.height / 2).toBeGreaterThan(y + 3);
  await page.mouse.move(x, y + 3);
  expect(await order()).toEqual(['collections', 'details', ...original.slice(2)]);
  await page.mouse.move(x, y - 5);
  await expect.poll(order).toEqual(original);
  await page.keyboard.press('Escape');
  await page.mouse.up();
});

test('dashboard tabs use the shared horizontal drag and keep the selected tab through cancellation', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-layout.html?boardTabs`);
  const board = page.locator('[data-board-sort-fixture]');
  const tabs = (name: string) => board.getByRole('tab', { name, exact: true });
  const first = tabs('First');
  const third = tabs('Third');
  const destination = (await third.boundingBox())!;
  const x = destination.x + destination.width - 3;
  const y = destination.y + destination.height / 2;
  const output = board.locator('output');

  await start(page, first);
  await page.mouse.move(x, y, { steps: 10 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(output).toHaveText('First,Second,Third');

  await start(page, first);
  await page.mouse.move(x, y, { steps: 10 });
  await page.mouse.up();
  await expect(output).toHaveText('Second,Third,First');
  await expect(board.getByRole('tab', { name: 'First' })).toHaveAttribute('aria-selected', 'true');
});
