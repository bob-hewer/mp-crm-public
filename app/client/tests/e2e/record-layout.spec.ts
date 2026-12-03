import { test, expect, type Page } from '@playwright/test';
import { layoutSchema, type LayoutDocument } from '../../src/core/layouts/contracts';
import { cardTitleLayout } from '../../src/core/layouts/widget-layout';
const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
const errors = new WeakMap<Page, string[]>();
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
async function openSection(page: Page, id?: string) {
  const heading = id
    ? page.locator(`.record-section-heading[data-card-section="${id}"]`)
    : page.locator('.record-section-heading[data-card-section]').first();
  if ((await heading.getAttribute('aria-expanded')) === 'false') await heading.click();
  await expect(heading).toHaveAttribute('aria-expanded', 'true');
}
async function geometry(page: Page) {
  return page
    .locator('.record-card-section .widget-canvas')
    .first()
    .evaluate((grid) => {
      const origin = grid.getBoundingClientRect();
      return [...grid.querySelectorAll<HTMLElement>(':scope > .record-widget')].map((widget) => {
        const box = widget.getBoundingClientRect();
        const heading = widget
          .querySelector('.record-field-heading > :first-child')
          ?.getBoundingClientRect();
        const value = widget
          .querySelector('.record-value,.record-control')
          ?.getBoundingClientRect();
        return {
          id: widget.dataset.widgetId,
          x: box.x - origin.x,
          y: box.y - origin.y,
          documentX: box.x + window.scrollX,
          documentY: box.y + window.scrollY,
          width: box.width,
          height: box.height,
          headingY: heading ? heading.y - box.y : null,
          valueY: value ? value.y - box.y : null,
        };
      });
    });
}
function stable(
  before: Awaited<ReturnType<typeof geometry>>,
  after: Awaited<ReturnType<typeof geometry>>,
) {
  expect(after.map((item) => item.id)).toEqual(before.map((item) => item.id));
  for (const [index, row] of before.entries())
    for (const key of [
      'x',
      'y',
      'documentX',
      'documentY',
      'width',
      'height',
      'headingY',
      'valueY',
    ] as const) {
      const old = row[key],
        next = after[index]![key];
      if (typeof old === 'number' && typeof next === 'number')
        expect(Math.abs(old - next), `${row.id}.${key}`).toBeLessThanOrEqual(0.5);
    }
}
test.beforeEach(async ({ page }) => {
  const captured: string[] = [];
  errors.set(page, captured);
  page.on('pageerror', (error) => captured.push(error.message));
  await page.route('**/api/**', async (route) => {
    captured.push(`Unexpected fixture network request: ${new URL(route.request().url()).pathname}`);
    await route.abort();
  });
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(`${fixture}/tests/fixtures/field-geometry.html`);
  await expect(page.locator('.record-widget').first()).toBeVisible();
  await openSection(page);
  await page.evaluate(() => document.fonts.ready);
});
test.afterEach(async ({ page }) => {
  expect(errors.get(page), 'unhandled browser errors').toEqual([]);
});
test('record fields follow their contents even with explicit heights in a saved layout', async ({
  page,
}) => {
  await page.locator('#geometry-layout').click();
  const name = page.locator('[data-field-key="name"] input');
  const rows = page.locator('[data-widget-id="geometry-4"] [data-collection-row]:visible');
  const widget = page.locator('[data-widget-id="geometry-4"]');
  const initial = (await widget.boundingBox())!.height;
  const before = await geometry(page);
  await name.click();
  stable(before, await geometry(page));
  await name.fill('Edited draft');
  await name.press('Escape');
  await page.locator('#many').click();
  await expect(rows).toHaveCount(30);
  expect((await widget.boundingBox())!.height).toBeGreaterThan(initial);
  const add = widget.getByRole('textbox', { name: 'Добавить strings' });
  await add.fill('Added row');
  await add.press('Enter');
  await expect(rows).toHaveCount(31);
});

test('a field group shows all configured editors at their natural height', async ({ page }) => {
  await page.locator('#geometry-layout').click();
  const group = page.locator('[data-widget-id="geometry-group"]');
  const rows = group.locator('.record-field-placement:visible');
  await expect(rows).toHaveCount(5);
  const boxes = await rows.evaluateAll((items) =>
    items.map((item) => item.getBoundingClientRect().toJSON()),
  );
  for (const [index, box] of boxes.entries()) {
    expect(box.height).toBeGreaterThanOrEqual(32);
    if (index) expect(box.top).toBeGreaterThanOrEqual(boxes[index - 1]!.bottom);
  }
  expect(boxes.at(-1)!.bottom).toBeLessThanOrEqual(
    await group.evaluate((e) => e.getBoundingClientRect().bottom),
  );
  await expect(group.locator('.widget-surface__expand')).toHaveCount(0);
});

test('inline compact fields and every read-only field reuse native md invisible inputs', async ({
  page,
}) => {
  await page.locator('#geometry-layout').click();
  const before = await geometry(page);
  await page.locator('#read-only-fields').click();
  for (const key of ['name', 'duration', 'strings', 'total']) {
    const input = page.locator(`[data-field-key="${key}"] input`).first();
    await expect(input).toHaveAttribute('readonly', '');
    await expect(input).toHaveCSS('height', '32px');
    await expect(input).toHaveClass(/bg-transparent/);
    await expect(input).not.toHaveClass(/ring-inset/);
  }
  await expect(page.locator('[data-field-key="status"] .option-pill')).toHaveText('Paid');
  expect((await geometry(page)).map((item) => item.x)).toEqual(before.map((item) => item.x));
  await page.locator('#read-only-fields').click();
  const input = page.locator('[data-field-key="name"] input');
  await input.evaluate((element) => element.setAttribute('data-same-editor', 'true'));
  await page.locator('#projection').click();
  await expect(page.locator('[data-widget-id="geometry-0"]')).toBeVisible();
  await expect(input).toHaveAttribute('data-same-editor', 'true');
  await expect(input).toHaveCSS('height', '32px');
  await input.click();
  await expect(input).toHaveClass(/ring-inset/);
  await expect(page.locator('[data-widget-id="geometry-0"]')).toBeVisible();
});
test('record fields keep width controls and use their contents for height', async ({ page }) => {
  await page.locator('#geometry-layout').click();
  const widget = page.locator('[data-widget-id="geometry-1"]');
  const select = widget.getByRole('button', { name: 'status: Paid', exact: true });
  await select.evaluate((element) => element.setAttribute('data-same-editor', 'true'));
  await page.locator('#toggle-customize').click();
  await expect(widget.locator('.widget-resize-edge--right')).toBeAttached();
  await expect(widget.locator('.widget-resize-edge--bottom, .widget-resize-handle')).toHaveCount(0);
  await expect(select).toHaveAttribute('data-same-editor', 'true');
});

test('nullable boolean selects contain only meaningful options and clear inside the control', async ({
  page,
}) => {
  await page.locator('#geometry-layout').click();
  const field = page.locator('[data-field-key="allDay"]');
  const select = field.getByRole('combobox');
  await select.click();
  await expect(page.getByRole('option')).toHaveCount(2);
  await page.keyboard.press('Escape');
  const clear = field.locator('[data-clear-value]');
  await expect(clear).toBeVisible();
  const selectBox = (await select.boundingBox())!;
  const clearBox = (await clear.boundingBox())!;
  expect(clearBox.x).toBeGreaterThan(selectBox.x);
  expect(clearBox.x + clearBox.width).toBeLessThanOrEqual(selectBox.x + selectBox.width);
  await clear.click();
  await expect(select).toHaveText('');
  await page.locator('#boolean-checkbox').click();
  await expect(field.getByRole('checkbox')).toHaveAttribute('aria-checked', 'false');
  await expect(field.locator('[data-clear-value]')).toHaveCount(0);
  await field.getByRole('checkbox').click();
  await expect(field.getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
  await page.locator('#boolean-switch').click();
  await expect(field.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
});
test('checkboxes and switches are centered in the existing md control row', async ({ page }) => {
  await page.locator('#geometry-layout').click();
  const field = page.locator('[data-field-key="allDay"]');
  for (const mode of ['checkbox', 'switch'] as const) {
    await page.locator(`#boolean-${mode}`).click();
    for (const readOnly of [false, true]) {
      if (readOnly) await page.locator('#read-only-fields').click();
      const row = (await field.locator('.boolean-control').boundingBox())!;
      const control = (await field.getByRole(mode).boundingBox())!;
      const label = (await field.locator('.record-field-heading > :first-child').boundingBox())!;
      expect(row.height).toBe(32);
      const inputPadding = await page
        .locator('[data-field-key="name"] input')
        .evaluate((input) => parseFloat(getComputedStyle(input).paddingLeft));
      expect(control.x - row.x).toBe(inputPadding);
      expect(Math.abs(control.y + control.height / 2 - row.y - row.height / 2)).toBeLessThanOrEqual(
        0.5,
      );
      expect(
        Math.abs(control.y + control.height / 2 - label.y - label.height / 2),
      ).toBeLessThanOrEqual(0.5);
      if (readOnly) await page.locator('#read-only-fields').click();
    }
  }
});
test('layout publication omits projection revisions without changing the editing draft', async ({
  page,
}) => {
  await page.locator('#authoring').click();
  const apply = page.getByRole('button', { name: 'Сохранить', exact: true });
  await expect(apply).toBeEnabled();
  await page.locator('#geometry-layout').click();
  await page.locator('#projected-layout').click();
  const draft = await page.getByLabel('Authoring layout').textContent();
  expect(draft).toContain('runtime-layout-revision');
  await apply.click();
  await expect(apply).toHaveCount(0);
  const saved = await page.evaluate(() =>
    JSON.parse(sessionStorage.getItem('geometry-authoring')!),
  );
  const detail = layoutSchema.parse(
    saved.bundle.layouts.find((layout: LayoutDocument) => layout.kind === 'detail'),
  );
  for (const document of [detail, ...(detail.legacyLayouts ?? [])]) {
    expect(document).not.toHaveProperty('revision');
    expect(document).not.toHaveProperty('policyRevision');
  }
  expect(JSON.stringify(detail.tabs)).toContain('geometry-1');
  expect(await page.getByLabel('Authoring layout').textContent()).toBe(draft);
});
test('schedule padding focuses the matching segment and keeps the picker open', async ({
  page,
}) => {
  await page.locator('#schedule-demo').click();
  const bases = page
    .locator('#schedule-fields [data-slot="base"]')
    .filter({ has: page.getByRole('spinbutton') });
  await bases.nth(1).click({ position: { x: 2, y: 4 } });
  const hour = page.getByRole('button', { name: '08', exact: true }).first();
  await expect(hour).toBeVisible();
  await hour.click();
  await expect(hour).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await bases.nth(0).click({ position: { x: 2, y: 4 } });
  const today = page.getByRole('button', { name: /Сегодня|Today/ });
  await expect(today).toBeVisible();
  await today.click();
  await expect
    .poll(() =>
      page.evaluate(
        () => JSON.parse(sessionStorage.getItem('geometry-last-patch') ?? '{}').values?.start,
      ),
    )
    .toBeTruthy();
  await expect(
    page.locator('#schedule-fields').getByRole('button', { name: /Сохранить|Save/ }),
  ).toHaveCount(0);
});
test('global save publishes a new field definition and its main block placement together', async ({
  page,
}) => {
  await page.locator('#authoring').click();
  await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Настройки основного блока' }).click();
  await page.getByRole('menuitem', { name: 'Создать поле' }).click();
  const panel = page.getByRole('dialog');
  const inputs = panel.getByRole('textbox');
  await inputs.nth(0).fill('Recording room');
  await inputs.nth(1).fill('recordingRoom');
  await panel.getByRole('button', { name: /^(Save|Сохранить)$/ }).click();
  await expect(panel).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('geometry-authoring'))).toBeNull();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const bundle = JSON.parse(sessionStorage.getItem('geometry-authoring') ?? '{}').bundle;
        const detail = bundle?.layouts.find((layout: LayoutDocument) => layout.kind === 'detail');
        return [
          bundle?.entities[0].fields.recordingRoom?.type,
          detail?.main?.children?.some(
            (field: { field?: string }) => field.field === 'recordingRoom',
          ),
        ];
      }),
    )
    .toEqual(['short_text', true]);
});
test('field settings and layout edits publish as one global draft', async ({ page }) => {
  await page.locator('#authoring').click();
  await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  await page.locator('#geometry-layout').click();
  const layoutDraft = await page.getByLabel('Authoring layout').textContent();
  await page.getByRole('button', { name: 'Меню виджета allDay', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настройки поля', exact: true }).click();
  const modal = page.getByRole('dialog');
  const presentation = modal
    .locator('label')
    .filter({ hasText: 'Отображение' })
    .getByRole('combobox');
  await presentation.click();
  await page.getByRole('option', { name: 'Чекбокс', exact: true }).click();
  await expect(
    modal.getByRole('checkbox', { name: 'Допускает пустое значение', exact: true }),
  ).toBeDisabled();
  await modal.getByRole('checkbox', { name: 'allDay', exact: true }).click();
  await modal.getByRole('button', { name: /^(Save|Сохранить)$/ }).click();
  await expect(modal).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('geometry-authoring'))).toBeNull();
  expect(await page.getByLabel('Authoring layout').textContent()).toBe(layoutDraft);
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('geometry-authoring')))
    .not.toBeNull();
  const applied = await page.evaluate(() =>
    JSON.parse(sessionStorage.getItem('geometry-authoring')!),
  );
  expect(JSON.stringify(applied.bundle.layouts)).toContain('geometry-1');
  expect(applied.bundle.entities[0].fields.allDay).toMatchObject({
    config: { displayMode: 'checkbox', nullable: false },
    defaultValue: true,
    required: true,
  });
});
test('failed global publication retains the field settings for retry', async ({ page }) => {
  await page.locator('#authoring').click();
  await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  await page.locator('#geometry-layout').click();
  await page.getByRole('button', { name: 'Меню виджета allDay', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настройки поля', exact: true }).click();
  const modal = page.getByRole('dialog');
  await modal.locator('label').filter({ hasText: 'Отображение' }).getByRole('combobox').click();
  await page.getByRole('option', { name: 'Переключатель', exact: true }).click();
  await page.evaluate(() =>
    sessionStorage.setItem('geometry-publication-error', 'Field publication failed'),
  );
  await modal.getByRole('button', { name: /^(Save|Сохранить)$/ }).click();
  await expect(modal).toHaveCount(0);
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Не удалось сохранить изменения');
  expect(await page.evaluate(() => sessionStorage.getItem('geometry-authoring'))).toBeNull();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('geometry-authoring')))
    .not.toBeNull();
  const saved = await page.evaluate(
    () =>
      JSON.parse(sessionStorage.getItem('geometry-authoring')!).bundle.entities[0].fields.allDay,
  );
  expect(saved.config).toEqual({ displayMode: 'switch', nullable: false });
});
test('layout borders show resize cursors on the actual pointer target only while customizing', async ({
  page,
}) => {
  await page.locator('#geometry-layout').click();
  const widget = page.locator('[data-widget-id="geometry-1"]');
  await expect(widget.locator('.widget-resize-edge')).toHaveCount(0);
  await page.locator('#toggle-customize').click();
  const box = (await widget.boundingBox())!;
  for (const [x, y, cursor] of [
    [box.x + 1, box.y + box.height / 2, 'ew-resize'],
    [box.x + box.width - 1, box.y + box.height / 2, 'ew-resize'],
  ] as const) {
    await page.mouse.move(x, y);
    const actual = await page.evaluate(
      ({ x, y }) => {
        const target = document.elementFromPoint(x, y)!;
        return { cursor: getComputedStyle(target).cursor, resize: target.className };
      },
      { x, y },
    );
    expect(actual.resize).toContain('widget-resize');
    expect(actual.cursor).toBe(cursor);
  }
  await page.locator('#toggle-customize').click();
  await expect(widget.locator('.widget-resize-edge')).toHaveCount(0);
});
test('standalone stacked headings match group titles while inline labels keep their weight', async ({
  page,
}) => {
  await page.locator('#geometry-layout').click();
  const heading = '.record-field-heading > :first-child';
  await expect(page.locator('[data-widget-id="geometry-group"] .record-group-title')).toHaveCSS(
    'font-weight',
    '600',
  );
  await expect(page.locator(`[data-widget-id="geometry-1"] ${heading}`)).toHaveCSS(
    'font-weight',
    '600',
  );
  await expect(page.locator(`[data-widget-id="geometry-4"] ${heading}`)).toHaveCSS(
    'font-weight',
    '600',
  );
  await expect(page.locator(`[data-widget-id="geometry-0"] ${heading}`)).toHaveCSS(
    'font-weight',
    '500',
  );
  await expect(page.locator(`[data-widget-id="geometry-group"] ${heading}`).first()).toHaveCSS(
    'font-weight',
    '500',
  );
  const groupTitle = page.locator('[data-widget-id="geometry-group"] .record-group-title');
  const typography = (element: Element) => {
    const style = getComputedStyle(element);
    return Object.fromEntries(
      [
        'font-family',
        'font-size',
        'font-weight',
        'font-style',
        'line-height',
        'letter-spacing',
        'color',
      ].map((key) => [key, style.getPropertyValue(key)]),
    );
  };
  const expected = await groupTitle.evaluate(typography);
  for (const id of ['geometry-1', 'geometry-4']) {
    const widget = page.locator(`[data-widget-id="${id}"]`);
    const title = widget.locator(heading);
    expect(await title.evaluate(typography)).toEqual(expected);
    const box = (await widget.boundingBox())!;
    const label = (await title.boundingBox())!;
    const groupBox = (await page.locator('[data-widget-id="geometry-group"]').boundingBox())!;
    const groupLabel = (await groupTitle.boundingBox())!;
    expect(label.x - box.x).toBe(groupLabel.x - groupBox.x);
    expect(label.y - box.y).toBe(groupLabel.y - groupBox.y);
  }
});
test('groups drag from their title while keeping their field editors', async ({ page }) => {
  await page.locator('#geometry-layout').click();
  await page.locator('#toggle-customize').click();
  const group = page.locator('[data-widget-id="geometry-group"]');
  const field = group.locator('[data-field-key="allDay"] [role="combobox"]');
  await field.evaluate((control) => control.setAttribute('data-same-editor', 'true'));
  const title = (await group.locator('.record-group-title').boundingBox())!;
  await page.mouse.move(title.x + 30, title.y + title.height / 2);
  await page.mouse.down();
  await page.mouse.move(title.x + 30, title.y + title.height / 2 + 108, { steps: 8 });
  await page.mouse.up();
  await expect(group).toHaveCSS('grid-row', '3');
  await expect(field).toHaveAttribute('data-same-editor', 'true');
});
test('days suffix follows the typed value inside the same full-width native input', async ({
  page,
}) => {
  await page.locator('#days-duration-toggle').click();
  const field = page.locator('#days-duration');
  const input = field.locator('input');
  const before = (await input.boundingBox())!;
  const unit = field.locator('[data-duration-unit]');
  const initial = (await unit.boundingBox())!;
  await expect(input).toHaveValue('1');
  for (const value of ['12', '123']) {
    await input.fill(value);
    await expect(input).toHaveValue(value);
    const number = (await field.locator('[data-duration-number]').boundingBox())!;
    const suffix = (await unit.boundingBox())!;
    expect(suffix.x - number.x - number.width).toBe(4);
    expect(suffix.x).toBeGreaterThan(initial.x);
    expect((await input.boundingBox())!.width).toBe(before.width);
  }
  await input.fill('');
  await page.locator('#days-duration-toggle').focus();
  await expect(unit).toHaveCount(0);
});
test('layout editing drags from free space and removes placements through vertical-dot menus', async ({
  page,
}) => {
  await page.locator('#authoring').click();
  await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  await page.locator('#geometry-layout').click();
  const widget = page.locator('[data-widget-id="geometry-1"]');
  const handle = widget.locator('.widget-move-handle');
  await page.mouse.move(0, 0);
  await expect(handle).toHaveCSS('opacity', '0');
  await widget.hover();
  await expect(handle).toHaveCSS('opacity', '1');
  await expect(handle).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const label = await widget.locator('.record-field-heading > :first-child').boundingBox();
  const grip = await handle.boundingBox();
  expect(grip!.x + grip!.width).toBeLessThanOrEqual(label!.x);
  await expect(widget.locator('.widget-resize-edge--left')).toHaveCSS('cursor', 'ew-resize');
  await expect(widget.locator('.widget-resize-edge--top')).toHaveCount(0);
  const originalY = (await authored(page)).tabs![0]!.widgets.find((w) => w.id === 'geometry-1')!.y;
  const box = await widget.boundingBox();
  await page.mouse.move(box!.x + 7, box!.y + box!.height - 8);
  await page.mouse.down();
  await page.mouse.move(box!.x + 7, box!.y + box!.height - 8 + 108, { steps: 4 });
  await page.mouse.up();
  await expect
    .poll(
      async () => (await authored(page)).tabs![0]!.widgets.find((w) => w.id === 'geometry-1')!.y,
    )
    .not.toBe(originalY);
  const removed = page.locator('[data-widget-id="geometry-4"]');
  await removed.hover();
  await removed.getByRole('button', { name: 'Меню виджета strings', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Удалить виджет', exact: true }).click();
  await expect(removed).toHaveCount(0);
  await page.locator('#many-tabs').click();
  await page.getByRole('button', { name: 'Меню секции Длинная секция 1', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Удалить секцию', exact: true }).click();
  await page
    .getByRole('dialog', {
      name: 'Удалить секцию и её размещения? Поля и данные записи сохранятся.',
      exact: true,
    })
    .getByRole('button', { name: /^(Подтвердить|Confirm)$/, exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'Меню секции Длинная секция 1', exact: true }),
  ).toHaveCount(0);
});
test('field reordering uses the entire group including its grip lane and remains stable', async ({
  page,
}) => {
  await page.locator('#geometry-layout').click();
  await page.locator('#toggle-customize').click();
  await page.locator('#projection').click();
  for (const [index, container] of [
    page.locator('.record-card-left .record-widget--fixed'),
    page.locator('[data-widget-id="geometry-group"]'),
  ].entries()) {
    const rows = container.locator('[data-field-drop-id]:visible');
    const id = await rows.first().getAttribute('data-widget-id');
    const initialOrder = await rows.evaluateAll((items) =>
      items.map((item) => (item as HTMLElement).dataset.widgetId),
    );
    const handle = rows.first().locator('.field-move-handle');
    await handle.hover();
    const grip = (await handle.boundingBox())!;
    const label = (await rows
      .first()
      .locator('.record-field-heading > :first-child')
      .boundingBox())!;
    const icon = (await handle.locator('svg').boundingBox())!;
    expect(icon.width).toBe(14);
    expect(Math.abs(icon.y + icon.height / 2 - label.y - label.height / 2)).toBeLessThanOrEqual(
      0.5,
    );
    const second = (await rows.nth(1).boundingBox())!;
    const x = grip.x + grip.width / 2;
    const y = second.y + second.height - 2;
    await page.mouse.move(x, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 12 });
    const moved = container.locator(`[data-field-drop-id="${id}"]`);
    await expect(moved).toBeVisible();
    const previewOrder = await rows.evaluateAll((items) =>
      items.map((item) => (item as HTMLElement).dataset.widgetId),
    );
    expect(previewOrder).not.toEqual(initialOrder);
    for (const offset of [1, -1, 0, 1, 0]) {
      await page.mouse.move(x + offset, y + offset);
      await expect(moved).toBeVisible();
      expect(
        await rows.evaluateAll((items) =>
          items.map((item) => (item as HTMLElement).dataset.widgetId),
        ),
      ).toEqual(previewOrder);
    }
    await page.mouse.up();
    expect(
      await rows.evaluateAll((items) =>
        items.map((item) => (item as HTMLElement).dataset.widgetId),
      ),
    ).toEqual(previewOrder);
    if (index === 0) await page.locator('#projection').click();
  }
});
test('hover separators resize one inline label or every label in its group and publish their widths', async ({
  page,
}) => {
  await page.locator('#geometry-layout').click();
  await expect(page.locator('.widget-label-resize')).toHaveCount(0);
  await page.locator('#authoring').click();
  const apply = page.getByRole('button', { name: 'Сохранить', exact: true });
  await expect(apply).toBeEnabled();
  await page.locator('#geometry-layout').click();
  await page.locator('#projection').click();
  const standalone = page.locator('[data-widget-id="geometry-1"]');
  const group = page.locator('[data-widget-id="geometry-group"]');
  const main = page.locator('.record-card-left .record-widget--fixed');
  async function resize(
    container: typeof standalone,
    delta: number,
    expected: number,
    cancel = false,
  ) {
    const handle = container.locator('.widget-label-resize').first();
    await handle.hover();
    await expect(handle).toHaveCSS('opacity', '1');
    const box = (await handle.boundingBox())!;
    const row = (await handle.locator('..').boundingBox())!;
    expect(box.y).toBeGreaterThan(row.y);
    expect(box.y + box.height).toBeLessThan(row.y + row.height);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    expect(
      await page.evaluate(({ x, y }) => getComputedStyle(document.elementFromPoint(x, y)!).cursor, {
        x,
        y,
      }),
    ).toBe('ew-resize');
    await page.mouse.move(x, y);
    await page.mouse.down();
    await expect(page.locator('.widget-drag-ghost')).toHaveText(/\d+ px/);
    await page.mouse.move(x + delta, y, { steps: 6 });
    await expect(page.locator('.widget-drag-ghost')).toHaveText(`${expected} px`);
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(page.locator('.widget-drag-ghost')).toHaveCount(0);
  }
  const heading = '.record-field-heading > :first-child';
  await page.mouse.move(0, 0);
  await expect(standalone.locator('.widget-label-resize')).toHaveCSS('opacity', '0');
  await resize(standalone, 37, 197);
  await expect(standalone.locator(heading)).toHaveCSS('width', '197px');
  await expect(group.locator(heading).first()).toHaveCSS('width', '160px');
  await resize(group, 24, 184);
  for (const label of await group.locator(`${heading}:visible`).all())
    await expect(label).toHaveCSS('width', '184px');
  await expect(standalone.locator(heading)).toHaveCSS('width', '197px');
  await resize(main, 20, 180);
  for (const label of await main.locator(heading).all())
    await expect(label).toHaveCSS('width', '180px');
  await resize(standalone, 15, 212, true);
  await expect(standalone.locator(heading)).toHaveCSS('width', '197px');
  await apply.click();
  await expect(apply).toHaveCount(0);
  const saved = await page.evaluate(() =>
    JSON.parse(sessionStorage.getItem('geometry-authoring')!),
  );
  const layout = layoutSchema.parse(
    saved.bundle.layouts.find((item: LayoutDocument) => item.kind === 'detail'),
  );
  const geometryTab = layout.tabs!.find((tab) => tab.id === 'geometry-tab')!;
  expect(geometryTab.widgets.find((widget) => widget.id === 'geometry-1')!.labelWidth).toBe(197);
  expect(geometryTab.widgets.find((widget) => widget.id === 'geometry-group')!.labelWidth).toBe(
    184,
  );
  expect(layout.main!.labelWidth).toBe(180);
  await expect(page.locator('.widget-label-resize')).toHaveCount(0);
});
test('single click, Escape, Enter and blur share one compact/full title editor and the versioned record writer', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  await page.locator('.record-table-link').first().click();
  const pane = page.getByRole('complementary', { name: 'Карточка записи', exact: true });
  await expect(pane.getByRole('button', { name: 'Изменить', exact: true })).toHaveCount(0);
  const title = pane.locator('.record-title-field');
  const input = title.getByRole('textbox');
  await expect(input).toBeVisible();
  await expect(title.locator('form')).toHaveAttribute('data-focused', 'false');
  await input.click();
  await expect(input).toBeFocused();
  await expect(title.locator('form')).toHaveAttribute('data-focused', 'true');
  await input.fill('Cancelled title');
  await expect(page.locator('.record-table-link').first()).toHaveText('Проверка контекста');
  await input.press('Escape');
  await expect(title.locator('form')).toHaveAttribute('data-focused', 'false');
  await expect(input).not.toBeFocused();
  await expect(input).toHaveValue('Проверка контекста');
  await expect(pane.getByRole('button', { name: 'Сохранить', exact: true })).toHaveCount(0);
  await input.click();
  await expect(input).toHaveValue('Проверка контекста');
  await input.fill('Saved with Enter');
  await input.press('Enter');
  await expect(title.locator('form')).toHaveAttribute('data-focused', 'false');
  await expect(input).toHaveValue('Saved with Enter');
  await expect(input).not.toBeFocused();
  await expect(pane.getByRole('button', { name: 'Сохранить', exact: true })).toHaveCount(0);
  await expect(page.locator('.record-table-link').first()).toHaveText('Saved with Enter');
  await pane.getByRole('button', { name: 'Полная карточка', exact: true }).click();
  await expect(input).toHaveValue('Saved with Enter');
  await expect(input).toHaveCount(1);
  await input.click();
  await input.fill('Saved in full card');
  await input.press('Enter');
  await expect(page.locator('.record-table-link').first()).toHaveText('Saved in full card');
  await pane.getByRole('button', { name: 'Сокращённая карточка', exact: true }).click();
  await expect(input).toHaveValue('Saved in full card');
  await input.click();
  await input.fill('Saved on blur');
  await pane.getByRole('button', { name: 'Полная карточка', exact: true }).click();
  await expect(input).toHaveValue('Saved on blur');
  await expect(pane.getByRole('button', { name: 'Сохранить', exact: true })).toHaveCount(0);
  await expect(page.locator('.record-table-link').first()).toHaveText('Saved on blur');
});
test('md ghost text, select and segmented date controls keep read/edit geometry and cancel drafts', async ({
  page,
}) => {
  const field = page.locator('[data-field-key="name"]');
  const read = await field.locator('input').boundingBox();
  await expect(field.locator('input')).toHaveClass(/bg-transparent/);
  await field.locator('input').click();
  await expect(field.locator('input')).toBeFocused();
  await expect(field.locator('input')).toHaveCSS('height', '32px');
  await expect(field.locator('input')).toHaveClass(/ring-inset/);
  const edit = await field.locator('input').boundingBox();
  expect(edit!.y).toBe(read!.y);
  expect(edit!.height).toBe(read!.height);
  await field.locator('input').press('Escape');
  const status = page.locator('[data-field-key="status"]');
  const selectBefore = await status
    .getByRole('button', { name: 'status: Paid', exact: true })
    .boundingBox();
  await status.locator('.record-field-heading').click();
  await expect(status.getByRole('button', { name: 'status: Paid', exact: true })).not.toBeFocused();
  await status.getByRole('button', { name: 'status: Paid', exact: true }).focus();
  const select = status.getByRole('button', { name: 'status: Paid', exact: true });
  await expect(select).toBeFocused();
  expect((await select.boundingBox())!.height).toBe(selectBefore!.height);
  await expect(select).toHaveClass(/py-1.5/);
  await expect(status.locator('form')).toHaveAttribute('data-focused', 'true');
  await select.press('Escape');
  await expect(status.locator('form')).toHaveAttribute('data-focused', 'false');
  const date = page.locator('[data-field-key="start"]');
  await date.getByRole('spinbutton').first().click();
  await expect(date.getByRole('button', { name: 'Календарь', exact: true })).toBeVisible();
  const segment = date.getByRole('spinbutton').first();
  await expect(segment).toBeFocused();
  await segment.press('Escape');
  await expect(date.locator('[data-slot="base"]').first()).toHaveClass(/bg-transparent/);
  const notes = page.locator('[data-field-key="notes"]');
  await notes.locator('textarea').click();
  await expect(notes.locator('textarea')).toBeFocused();
  await notes.locator('textarea').fill('Short draft');
  await notes.locator('textarea').press('Escape');
  await notes.locator('textarea').click();
  await expect(notes.locator('textarea')).toHaveValue('First line\nSecond line');
});
test('relation chips open inline search and use the target object color', async ({ page }) => {
  await page.locator('#chips-demo').click();
  const field = page.locator('[data-field-key="items"]');
  const chip = field.locator('.collection-chips > span').first();
  await expect(chip.getByRole('link', { name: 'Contact 1' })).toBeVisible();
  await expect(chip.getByRole('button')).toBeVisible();
  await expect
    .poll(() =>
      chip.evaluate((el) => getComputedStyle(el).getPropertyValue('--relation-color').trim()),
    )
    .toBe('#18181b');
  await field.getByRole('combobox').click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(field.getByRole('combobox')).toBeFocused();
  await page.getByRole('option', { name: 'Contact 3' }).click();
  await expect(field.locator('.collection-chips')).toContainText('Contact 3');
  const control = field.locator('.relation-chip-input');
  const wrapped = await control.evaluate((node) => {
    const chips = [...node.querySelectorAll('.collection-chips > span')];
    (node as HTMLElement).style.width = '85px';
    const box = node.getBoundingClientRect();
    const rows = chips.map((chip) => chip.getBoundingClientRect());
    return (
      rows.length >= 3 &&
      rows[2]!.top > rows[0]!.top &&
      rows.every(
        (row) => row.top >= box.top && row.bottom <= box.bottom && row.right <= box.right + 1,
      )
    );
  });
  expect(wrapped).toBe(true);
});
test('relation links stay navigable and Escape restores the original selection', async ({
  page,
}) => {
  const field = page.locator('[data-field-key="assignee"]');
  await expect(field.getByRole('link', { name: 'Contact 1', exact: true })).toHaveAttribute(
    'href',
    '/records/Contact?record=00000000-0000-4000-8000-000000000002',
  );
  await expect(field.locator('input[readonly]')).toHaveCount(0);
  await expect(field.getByRole('button', { name: 'Убрать связь', exact: true })).toHaveCount(0);
  // The visible record label is a real link; focus the native input's padding.
  await field.getByRole('combobox').click({ position: { x: 2, y: 16 } });
  await expect(field.getByRole('combobox')).toBeFocused();
  await expect(field.getByRole('combobox')).toHaveValue('Contact 1');
  await field.getByRole('button', { name: 'Убрать связь', exact: true }).click();
  const search = field.getByRole('combobox');
  await search.click();
  await expect(search).toHaveClass(/ring-inset/);
  await search.fill('Unselected draft');
  await search.press('Escape');
  await search.press('Escape');
  await expect(field.getByRole('link', { name: 'Contact 1', exact: true })).toBeVisible();
  await expect(field.getByRole('combobox')).toHaveValue('Contact 1');
});

test('only the active input changes variant in collections and segmented controls', async ({
  page,
}) => {
  const array = page.locator('[data-field-key="strings"]');
  const inputs = array.locator('input');
  await inputs.nth(1).click();
  await expect(inputs.nth(1)).toHaveClass(/ring-inset/);
  await expect(inputs.nth(0)).toHaveClass(/bg-transparent/);
  await expect(inputs.nth(2)).toHaveClass(/bg-transparent/);
  await inputs.nth(1).fill('Changed second row');
  await inputs.nth(1).press('Escape');
  await expect(inputs.nth(1)).toHaveValue('Element 2');

  const relations = page.locator('[data-field-key="items"]');
  await expect(relations.getByRole('link', { name: 'Contact 1', exact: true })).toBeVisible();
  await expect(relations.getByRole('link', { name: 'Contact 2', exact: true })).toBeVisible();
  const search = relations.getByRole('combobox').last();
  await search.click();
  await expect(search).toHaveClass(/ring-inset/);
  await expect(relations.locator('input')).toHaveCount(3);
  await search.press('Escape');
  await search.press('Escape');

  const date = page.locator('[data-field-key="start"]');
  const month = date.locator('[data-segment="month"]');
  await month.click();
  await expect(month).toBeFocused();
  await expect(date.locator('[role="group"]')).toHaveClass(/ring-inset/);
  await month.press('Escape');
  await expect(date.locator('[role="group"]')).toHaveClass(/bg-transparent/);
  const duration = page.locator('[data-field-key="duration"]');
  const minute = duration.locator('[data-segment="minute"]');
  await minute.click();
  await expect(minute).toBeFocused();
  await expect(duration.locator('[role="group"]')).toHaveClass(/ring-inset/);
  await minute.press('Escape');
  await expect(duration.locator('[role="group"]')).toHaveClass(/bg-transparent/);
});

test('native focus rings fit inside widget and collection clipping boundaries', async ({
  page,
}) => {
  const clipped = async (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((input) => {
        const box = input.getBoundingClientRect();
        const violations: string[] = [];
        for (let ancestor = input.parentElement; ancestor; ancestor = ancestor.parentElement) {
          const style = getComputedStyle(ancestor);
          const clipX = /auto|scroll|hidden|clip/.test(style.overflowX);
          const clipY = /auto|scroll|hidden|clip/.test(style.overflowY);
          const bounds = ancestor.getBoundingClientRect();
          if (
            (clipX && (box.left - 3 < bounds.left || box.right + 3 > bounds.right)) ||
            (clipY && (box.top - 3 < bounds.top || box.bottom + 3 > bounds.bottom))
          )
            violations.push(ancestor.className);
        }
        return violations;
      });
  for (const selector of ['[data-field-key="name"] input', '[data-field-key="strings"] input']) {
    const input = page.locator(selector).first();
    await input.click();
    expect(await clipped(selector)).toEqual([]);
    await input.press('Escape');
  }
  await expect(page.locator('[data-field-key="name"] .widget-surface__expand')).toHaveCount(0);
});

test('copy is a small hover trailing action and clearing an existing row removes it only on blur', async ({
  page,
}) => {
  const array = page.locator('[data-field-key="strings"]');
  const copy = array.locator('[data-copy-value]').first();
  await expect(copy).toHaveCSS('opacity', '0');
  await array.locator('input').first().hover();
  await expect(copy).toHaveCSS('opacity', '1');
  expect((await copy.boundingBox())!.height).toBe(24);
  await array.locator('input').first().click();
  const clear = array.locator('[data-clear-value]');
  await expect(clear).toHaveCount(1);
  expect(await clear.evaluate((e) => Boolean(e.closest('[data-slot="trailing"]')))).toBe(true);
  await clear.click();
  await expect(array.locator('input').first()).toHaveValue('');
  await expect(array.locator('[data-collection-row]')).toHaveCount(2);
  await array.locator('input').nth(1).click();
  await expect(array.locator('[data-collection-row]')).toHaveCount(1);
  await expect(array.locator('input').first()).toHaveValue('Element 2');
  await expect(array.locator('input').first()).toBeFocused();
  await expect(array.locator('input').first()).toHaveClass(/ring-inset/);
  const addition = array.getByRole('textbox', { name: 'Добавить strings' });
  await addition.click();
  await page.locator('[data-field-key="name"] input').click();
  await expect(addition).toBeVisible();
  await expect(addition).toHaveValue('');
});

test('collections grow to show every row and retain the addition editor across presentations', async ({
  page,
}) => {
  await page.locator('#many').click();
  const widget = page
    .locator('.record-widget')
    .filter({ has: page.locator('[data-field-key="strings"]') });
  const rows = widget.locator('[data-collection-row]:visible');
  const input = widget.getByRole('textbox', { name: 'Добавить strings' });
  await expect(rows).toHaveCount(30);
  await input.fill('Unadded draft');
  await page.locator('#projection').click();
  await expect(rows).toHaveCount(30);
  await expect(input).toHaveValue('Unadded draft');
  await expect(widget.locator('.widget-surface__expand')).toHaveCount(0);
});

test('native rich editor stays mounted, cancels text, and lets its slash menu consume Enter', async ({
  page,
}) => {
  const field = page.locator('[data-field-key="body"]');
  const editor = field.locator('[contenteditable="true"]');
  await expect(editor).toHaveText('Saved note');
  await editor.fill('Rich draft');
  await editor.press('Escape');
  await expect(editor).toHaveText('Saved note');
  await expect(editor).not.toBeFocused();
  await editor.fill('/');
  await expect(page.getByRole('listbox')).toBeVisible();
  await editor.press('Enter');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await editor.press('Escape');
  await expect(editor).toHaveText('Saved note');
  await expect(editor).toHaveCount(1);
  await expect(page.getByRole('alert')).toHaveCount(0);
});
async function authored(page: Page): Promise<LayoutDocument> {
  return layoutSchema.parse(JSON.parse(await page.getByLabel('Authoring layout').innerText()));
}
async function sectionCommand(page: Page, command: string, id?: string) {
  const header = id
    ? page.locator(`[data-card-section="${id}"]`)
    : page.locator('[data-card-section]').first();
  await header.getByRole('button', { name: /^Меню секции/ }).click();
  await page.getByRole('menuitem', { name: command, exact: true }).click();
}
async function openGroupPicker(page: Page) {
  await sectionCommand(page, 'Добавить группу полей');
}
async function removeFieldPlacement(page: Page, key: string) {
  await page.getByRole('button', { name: `Меню виджета ${key}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Удалить виджет', exact: true }).click();
}
test('adds different widgets in succession and keeps primary fields visible after publication', async ({
  page,
}) => {
  await page.route('**/api/notifications/favorites/**', (route) =>
    route.fulfill({ json: { enabled: false } }),
  );
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  await page.getByRole('button', { name: 'Режим редактора' }).click();
  await page.locator('.record-table-link').first().click();
  const primary = page.locator('.record-widget--fixed');
  await primary.getByRole('button', { name: 'Настройки основного блока' }).click();
  await page.getByRole('menuitem', { name: 'Выбрать поля' }).click();
  await page.getByRole('checkbox', { name: 'status', exact: true }).check();
  await page
    .getByRole('dialog', { name: 'Выбрать поля' })
    .getByRole('button', { name: 'Применить' })
    .click();
  await expect(
    page.getByRole('button', { name: 'Назад к карточке', exact: true }),
  ).not.toBeVisible();
  await primary.getByRole('button', { name: 'status: В работе' }).click();
  await expect(page.getByRole('menuitem', { name: 'Готово' })).toBeVisible();
  await page.keyboard.press('Escape');
  await sectionCommand(page, 'Добавить группу полей');
  await page.getByRole('button', { name: 'Добавить пустую группу' }).click();
  await sectionCommand(page, 'Добавить поле');
  await page.getByRole('button', { name: 'start', exact: true }).click();
  await page.getByRole('button', { name: 'Закрыть настройки виджета' }).click();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(primary.locator('.record-field-placement[data-field-key="status"]')).toBeVisible();
  await page.reload();
  await page.locator('.record-table-link').first().click();
  await expect(primary.locator('.record-field-placement[data-field-key="status"]')).toBeVisible();
  await expect(page.locator('.record-section-heading[data-card-section]')).toHaveCount(1);
  await page.locator('.record-section-heading[data-card-section]').click();
  await expect(
    page.locator('.record-card-section .record-widget[data-field-key="start"]'),
  ).toBeVisible();
});

test('global editor shows actions before opening a card and cancels its unsaved sections', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1100 });
  await page.route('**/api/notifications/favorites/**', (route) =>
    route.fulfill({ json: { enabled: false } }),
  );
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const toggle = page.getByRole('button', { name: 'Режим редактора' });
  await toggle.click();
  const cancel = page.getByRole('button', { name: 'Отмена', exact: true });
  await expect(cancel).toBeVisible();
  await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeVisible();
  await page.locator('.record-table-link').first().click();
  const pane = page.getByRole('complementary', { name: 'Карточка записи', exact: true });
  await openGroupPicker(page);
  await page.getByRole('button', { name: 'Добавить пустую группу', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const group = pane.locator('.record-card-section .record-widget').last();
  const id = await group.getAttribute('data-widget-id');
  await cancel.click();
  await expect(pane.locator(`[data-widget-id="${id}"]`)).toHaveCount(0);
});
test('zone buttons add multi-field widgets and vertical sections, and one pointer owner transfers the whole group', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 4000 });
  await page.locator('#authoring').click();
  await expect(page.getByRole('button', { name: 'Настройки основного блока' })).toBeVisible();
  for (const key of ['status', 'allDay', 'duration']) await removeFieldPlacement(page, key);
  await openGroupPicker(page);
  await page.getByRole('button', { name: 'Выбрать поля', exact: true }).click();
  for (const key of ['status', 'allDay', 'duration'])
    await page.getByRole('checkbox', { name: key, exact: true }).check();
  await page
    .getByRole('dialog', { name: 'Выбрать поля' })
    .getByRole('button', { name: 'Применить' })
    .click();
  await page.getByRole('button', { name: 'Добавить группу из 3 полей' }).click();
  await page.keyboard.press('Escape');
  const original = await authored(page);
  const created = original.tabs![0]!.widgets.find((item) => item.kind === 'group')!;
  expect(created.children!.map((item) => item.field)).toEqual(['status', 'allDay', 'duration']);
  await page.getByRole('button', { name: 'Добавить секцию' }).click();
  await page.getByRole('button', { name: 'Добавить секцию' }).click();
  const added = (await authored(page)).tabs!.map((tab) => tab.id);
  const section = page.locator(`[data-card-section="${added[2]}"]`);
  await section.getByRole('textbox').fill('Контакты');
  await section.getByRole('textbox').press('Tab');
  expect((await authored(page)).tabs![2]!.title).toBe('Контакты');
  await section
    .locator('[draggable="true"]')
    .dragTo(page.locator(`[data-card-section="${added[1]}"]`));
  expect((await authored(page)).tabs!.map((tab) => tab.id)).toEqual([added[0], added[2], added[1]]);
  const group = page.locator(`[data-widget-id="${created.id}"]`);
  const handle = group.getByRole('button', {
    name: 'Переместить виджет Группа полей',
    exact: true,
  });
  await handle.hover();
  const from = await handle.boundingBox();
  const left = await page.locator('.record-card-left').boundingBox();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
  await page.mouse.down();
  await page.mouse.move(left!.x + left!.width / 2, left!.y + left!.height - 3, { steps: 12 });
  await page.mouse.up();
  await expect
    .poll(async () => (await authored(page)).leftWidgets?.map((item) => item.id))
    .toEqual([created.id]);
  const moved = (await authored(page)).leftWidgets![0]!;
  expect(moved.children).toEqual(created.children);
  expect([moved.width, moved.height]).toEqual([created.width, created.height]);
  await handle.hover();
  const back = await handle.boundingBox();
  await page.mouse.move(back!.x + back!.width / 2, back!.y + back!.height / 2);
  await page.mouse.down();
  const destination = page.locator(`[data-widget-region="${added[1]}"]`);
  const box = await destination.boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + Math.min(12, box!.height / 2));
  await page.mouse.up();
  const transferred = (await authored(page)).tabs!.find((item) => item.id === added[1])!
    .widgets[0]!;
  expect(transferred.id).toBe(created.id);
  expect(transferred.children).toEqual(created.children);
  expect([transferred.width, transferred.height]).toEqual([created.width, created.height]);
  expect((await authored(page)).leftWidgets).toEqual([]);
  const saved = cardTitleLayout(await authored(page), 'name');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByRole('button', { name: 'Сохранить' })).toHaveCount(0);
  await page.reload();
  expect(await authored(page)).toEqual(saved);
});
test('pointer movement swaps occupied fields without exposing fixed-size controls', async ({
  page,
}) => {
  await page.locator('#authoring').click();
  await expect(page.getByRole('button', { name: 'Сохранить' })).toBeEnabled();
  const initial = await authored(page);
  const name = initial.tabs![0]!.widgets.find((item) => item.field === 'name')!;
  const status = initial.tabs![0]!.widgets.find((item) => item.field === 'status')!;
  const handle = page.getByRole('button', { name: 'Переместить виджет name', exact: true });
  await handle.hover();
  const start = await handle.boundingBox();
  const column = await page
    .locator('.record-card-section > .widget-canvas')
    .first()
    .evaluate((element) => (element.clientWidth + 8) / 12);
  await page.mouse.move(start!.x + start!.width / 2, start!.y + start!.height / 2);
  await page.mouse.down();
  await page.mouse.move(start!.x + start!.width / 2 + 3 * column, start!.y + start!.height / 2, {
    steps: 12,
  });
  const preview = page.locator(`[data-widget-id="${name.id}"]`);
  await expect(preview).toHaveCSS('grid-column-start', '4');
  await page.mouse.up();
  const moved = (await authored(page)).tabs![0]!.widgets;
  expect(moved.find((item) => item.id === name.id)!.x).toBe(status.x);
  expect(moved.find((item) => item.id === status.id)!.x).toBe(name.x);
  await expect(preview.getByRole('button', { name: 'Изменить ширину виджета' })).toHaveCount(0);
  await expect(preview.getByRole('button', { name: 'Изменить высоту виджета' })).toHaveCount(0);
  expect((await authored(page)).tabs![0]!.widgets).toEqual(moved);
});
test('empty group has a working picker and stable pointer targets, then publishes the same identities', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 3000 });
  await page.locator('#authoring').click();
  await page.locator('#projection').click();
  await expect(page.getByRole('button', { name: 'Сохранить' })).toBeEnabled();
  await removeFieldPlacement(page, 'status');
  await openGroupPicker(page);
  await page.getByRole('button', { name: 'Добавить пустую группу' }).click();
  const created = (await authored(page)).tabs![0]!.widgets.find((item) => item.kind === 'group')!;
  expect(created.children).toEqual([]);
  await page.keyboard.press('Escape');
  const group = page.locator(`[data-widget-id="${created.id}"]`);
  await group.getByRole('button', { name: 'Меню виджета Группа полей', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Выбрать поля', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'status', exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'status', exact: true }).check();
  await page
    .getByRole('dialog', { name: 'Выбрать поля' })
    .getByRole('button', { name: 'Применить' })
    .click();
  const statusId = (await authored(page)).tabs![0]!.widgets.find((item) => item.id === created.id)!
    .children![0]!.id;
  await expect(
    page.getByRole('button', { name: 'Закрыть настройки виджета', exact: true }),
  ).not.toBeVisible();
  const handle = group.getByRole('button', { name: 'Переместить поле status' });
  await handle.hover();
  const target = await page.locator('.record-card-left [data-group-drop-id]').first().boundingBox();
  const from = await handle.boundingBox();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
  await page.mouse.down();
  await page.mouse.move(target!.x + target!.width / 2, target!.y + target!.height - 4, {
    steps: 12,
  });
  await page.mouse.up();
  await expect.poll(async () => (await authored(page)).main!.children!.at(-1)?.id).toBe(statusId);
  await expect(group.getByText('Перетащите поле сюда или добавьте из списка')).toBeVisible();
  await page.evaluate(() =>
    Promise.allSettled(document.getAnimations().map((animation) => animation.finished)),
  );
  const empty = group.locator('.record-field-group');
  const backHandle = page
    .locator(`[data-widget-id="${statusId}"]`)
    .getByRole('button', { name: 'Переместить поле status' });
  await backHandle.hover();
  const original = await empty.boundingBox();
  const back = await backHandle.boundingBox();
  await page.mouse.move(back!.x + back!.width / 2, back!.y + back!.height / 2);
  await page.mouse.down();
  const point = { x: original!.x + original!.width / 2, y: original!.y + original!.height / 2 };
  await page.mouse.move(point.x, point.y, { steps: 12 });
  await expect(group.locator(`[data-widget-id="${statusId}"]`)).toBeVisible();
  for (const offset of [1, -1, 0]) {
    await page.mouse.move(point.x + offset, point.y + offset);
    const during = await empty.boundingBox();
    expect(Math.abs(during!.y - original!.y)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(during!.height - original!.height)).toBeLessThanOrEqual(0.5);
    await expect(group.locator(`[data-widget-id="${statusId}"]`)).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await page.mouse.up();
  expect((await authored(page)).main!.children!.at(-1)?.id).toBe(statusId);
  // Repeat and commit; the existing placement moves without a new identity.
  await backHandle.hover();
  const retry = await backHandle.boundingBox();
  await page.mouse.move(retry!.x + retry!.width / 2, retry!.y + retry!.height / 2);
  await page.mouse.down();
  await page.mouse.move(point.x, point.y, { steps: 12 });
  await page.mouse.up();
  await expect
    .poll(async () =>
      (await authored(page))
        .tabs![0]!.widgets.find((item) => item.id === created.id)!
        .children!.map((item) => item.id),
    )
    .toEqual([statusId]);
  const saved = cardTitleLayout(await authored(page), 'name');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByRole('button', { name: 'Сохранить' })).toHaveCount(0);
  const requests: string[] = JSON.parse(
    await page.getByLabel('Configuration requests').innerText(),
  );
  expect(requests.filter((path) => path.endsWith('/plan'))).toHaveLength(1);
  expect(requests.filter((path) => path.endsWith('/publish'))).toHaveLength(1);
  expect(requests.some((path) => path.includes('/records/'))).toBe(false);
  await page.reload();
  expect(await authored(page)).toEqual(saved);
  await expect(page.getByRole('button', { name: 'Добавить поля в Группа' })).toHaveCount(0);
});
test('conditional visibility and editing preserve the draft across projections', async ({
  page,
}) => {
  await page.locator('#field-rules').click();
  await page.locator('#toggle-mode').click();
  const name = page.locator('[data-field-key="name"]').getByRole('textbox');
  await name.fill('Visible');
  await name.press('Tab');
  const duration = page.locator('[data-field-key="duration"]');
  const hour = duration.locator('[data-segment="hour"]');
  await hour.click();
  await hour.press('3');
  await expect(hour).toHaveText('03');
  await name.fill('Stable text');
  await expect(duration).toBeHidden();
  await expect(hour).toHaveCount(0);
  await page.locator('#projection').click();
  await expect(duration).toHaveCount(1);
  const section = page.locator('.record-section-heading[data-card-section]').first();
  await expect(section).toHaveAttribute('aria-expanded', 'true');
  await section.click();
  await expect(section).toHaveAttribute('aria-expanded', 'false');
  await page.locator('#validate').click();
  await expect(page.getByRole('status', { name: 'Ошибки формы' })).toContainText(
    'duration — Поле недоступно для ручного изменения',
  );
  await expect(section).toHaveAttribute('aria-expanded', 'true');
  await expect(duration).toBeVisible();
  await expect(duration.locator('input[readonly]')).toBeVisible();
  await name.fill('Visible');
  await expect(hour).toBeVisible();
  await expect(hour).toHaveText('03');
  await page.locator('#projection').click();
  await expect(hour).toHaveText('03');
  await expect(duration).toHaveCount(1);
});
test('field columns stay aligned when grid rows grow across read and edit modes', async ({
  page,
}) => {
  const columns = async () =>
    (await geometry(page))
      .filter((w) => w.id !== 'widget-0')
      .map(({ id, x, width }) => ({ id, x, width }));
  const before = await columns();
  await page.locator('.record-widget').first().hover();
  expect(await columns()).toEqual(before);
  await page.locator('#empty').click();
  await expect(page.locator('[data-field-key="strings"] .collection-editor__row')).toHaveCount(1);
  await page.locator('#many').click();
  await expect(page.locator('[data-field-key="strings"] .collection-editor__row')).toHaveCount(31);
  expect(await columns()).toEqual(before);
  await page.locator('#toggle-mode').click();
  await expect(page.locator('.record-form .record-title-field')).toBeVisible();
  expect(await columns()).toEqual(before);
  await page.locator('#toggle-customize').click();
  await expect(page.locator('.widget-resize-edge--right').first()).toBeVisible();
  expect(await columns()).toEqual(before);
});
test('inline collection draft keeps one editor across section collapse and presentation changes', async ({
  page,
}) => {
  await page.locator('#many-tabs').click();
  await openSection(page, 'extra-1');
  await page.locator('#many').click();
  const collection = page
    .locator('.record-widget')
    .filter({ has: page.locator('[data-field-key="strings"]') });
  const id = await collection.getAttribute('data-widget-id');
  await collection.getByRole('textbox', { name: 'Добавить strings' }).click();
  // The locator follows the stable widget ID after its view content changes.
  const widget = page.locator(`[data-widget-id="${id}"]`);
  const input = widget.getByRole('textbox', { name: 'Добавить strings' });
  await input.evaluate((element) => element.setAttribute('data-same-editor', 'true'));
  await input.fill('Unadded value');
  const section = page.locator('.record-section-heading[data-card-section="extra-1"]');
  const panel = page.locator('.record-card-section[data-widget-region="extra-1"]');
  await section.click();
  await expect(section).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toBeHidden();
  await expect(panel.locator('[data-same-editor]')).toHaveCount(1);
  await expect(page.locator('[data-card-section="tab-0"]')).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await section.click();
  await expect(input).toHaveValue('Unadded value');
  await expect(input).toHaveAttribute('data-same-editor', 'true');
  await expect(input).toHaveCount(1);
  await page.locator('#projection').click();
  await expect(input).toHaveValue('Unadded value');
  await expect(input).toHaveAttribute('data-same-editor', 'true');
  await page.locator('#projection').click();
  await expect(input).toHaveValue('Unadded value');
  await expect(input).toHaveAttribute('data-same-editor', 'true');
});
test('mobile labels stay above values as collections grow', async ({ page }) => {
  await page.locator('#mobile').click();
  const collection = page
    .locator('.record-widget')
    .filter({ has: page.locator('[data-field-key="strings"]') });
  const initial = await collection.boundingBox();
  await page.locator('#many').click();
  await expect
    .poll(async () => (await collection.boundingBox())!.height)
    .toBeGreaterThan(initial!.height);
  await expect(collection.getByRole('button', { name: /^Показать ещё \d+$/ })).toHaveCount(0);
  const heading = await collection.locator('.record-field-heading').boundingBox();
  const value = await collection.locator('.record-control').boundingBox();
  expect(value!.y).toBeGreaterThanOrEqual(heading!.y + heading!.height);
  await expect(page.locator('.widget-layout').getByRole('tablist')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('docked pane shrinks the list, resizes with keyboard, and preserves one dirty session across projections', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const table = page.locator('.records-split__list');
  await expect(table.locator('table')).toBeVisible();
  const initial = await table.boundingBox();
  await page.locator('.record-table-link').first().click();
  const pane = page.getByRole('complementary', { name: 'Карточка записи', exact: true });
  await expect(pane).toBeVisible();
  expect((await table.boundingBox())!.width).toBeLessThan(initial!.width);
  expect(await page.locator('[data-slot="overlay"]').count()).toBe(0);
  const separator = pane.getByRole('separator');
  const width = (await pane.boundingBox())!.width;
  await separator.press('ArrowLeft');
  await expect.poll(async () => (await pane.boundingBox())!.width).toBe(width + 16);
  await expect(pane.getByRole('button', { name: 'Изменить', exact: true })).toHaveCount(0);
  await pane.locator('.record-title-field textarea').click();
  await pane.locator('.record-title-field textarea').fill('Draft remains');
  await pane.getByRole('button', { name: 'Полная карточка', exact: true }).click();
  await expect(pane).toHaveClass(/docked-record-pane--full/);
  await expect(pane.locator('.record-title-field textarea')).toHaveValue('Draft remains');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await pane.getByRole('button', { name: 'Сокращённая карточка', exact: true }).click();
  await expect(pane.locator('.record-title-field textarea')).toHaveValue('Draft remains');
  await expect(table.locator('table')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('one-column widgets retain a full editor and snap without moving neighbours', async ({
  page,
}) => {
  const before = await geometry(page);
  await page.locator('#toggle-customize').click();
  const handle = page.locator('.widget-resize-edge--right').first();
  await handle.press('Shift+ArrowLeft');
  await handle.press('Shift+ArrowLeft');
  const resized = await geometry(page);
  const gridWidth = await page
    .locator('.record-card-section > .widget-canvas')
    .first()
    .evaluate((element) => element.clientWidth);
  expect(Math.abs(resized[0]!.width - (gridWidth - 11 * 8) / 12)).toBeLessThan(0.5);
  expect(resized.slice(1).map(({ id, x, width }) => ({ id, x, width }))).toEqual(
    before.slice(1).map(({ id, x, width }) => ({ id, x, width })),
  );
  await page.locator('#toggle-customize').click();
  const editor = page
    .locator('.record-card-section > .widget-canvas > .record-widget')
    .first()
    .getByRole('textbox');
  const readGeometry = await geometry(page);
  await editor.click();
  await expect(editor).toBeEditable();
  await editor.fill('Narrow field draft');
  await editor.press('Escape');
  await expect(editor).toHaveValue('Stable text');
  stable(readGeometry, await geometry(page));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('manual interaction panel reserves a separate readable column at narrow and wide desktop sizes', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  await page.locator('.record-table-link').first().click();
  const pane = page.getByRole('complementary', { name: 'Карточка записи', exact: true });
  await pane.getByRole('button', { name: 'Полная карточка', exact: true }).click();
  await pane.getByRole('button', { name: 'Открыть или закрыть панель взаимодействия' }).click();
  const interaction = page.getByRole('complementary', { name: 'Панель карточки', exact: true });
  for (const width of [1280, 1440, 1920, 2560]) {
    await page.setViewportSize({ width, height: 1100 });
    await expect(interaction).toBeVisible();
    await expect
      .poll(() => pane.locator('.record-card-center').evaluate((element) => element.clientWidth))
      .toBeGreaterThanOrEqual(400);
    await expect
      .poll(async () => {
        const main = (await pane.locator('.record-card-left').boundingBox())!;
        const center = (await pane.locator('.record-card-center').boundingBox())!;
        return Math.abs(main.width - center.width);
      })
      .toBeLessThanOrEqual(0.5);
    await expect
      .poll(async () => {
        const card = (await pane.boundingBox())!;
        const discussion = (await interaction.boundingBox())!;
        return card.x + card.width - discussion.x;
      })
      .toBeLessThanOrEqual(0.5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
  await page.setViewportSize({ width: 1280, height: 1100 });
  await pane.getByRole('button', { name: 'Открыть или закрыть панель взаимодействия' }).click();
  await expect(interaction).toBeHidden();
  await page.setViewportSize({ width: 2560, height: 1100 });
  await expect(interaction).toBeHidden();
});
for (const presentation of ['full', 'compact', 'mobile'] as const) {
  test(`${presentation} card sections start collapsed and expand independently with the keyboard`, async ({
    page,
  }) => {
    await page.reload();
    await page.locator('#many-tabs').click();
    if (presentation === 'compact') await page.locator('#projection').click();
    if (presentation === 'mobile') await page.locator('#mobile').click();
    const card = page.locator('.widget-layout');
    const headings = card.locator('.record-section-heading[data-card-section]');
    await expect(headings).toHaveCount(3);
    await expect(card.getByRole('tablist')).toHaveCount(0);
    await expect(card.getByRole('tab')).toHaveCount(0);
    await expect(card.getByRole('tabpanel')).toHaveCount(0);
    await expect(card.locator('.record-card-section:visible')).toHaveCount(0);
    for (const heading of await headings.all())
      await expect(heading).toHaveAttribute('aria-expanded', 'false');

    const notes = card.locator('[data-card-section="extra-0"]');
    const collection = card.locator('[data-card-section="extra-1"]');
    await notes.press('Enter');
    await expect(notes).toHaveAttribute('aria-expanded', 'true');
    await expect(card.locator('[data-field-key="notes"] textarea')).toBeVisible();
    const notesPanel = card.locator('.record-card-section[data-widget-region="extra-0"]');
    await expect(notesPanel).toHaveAttribute('role', 'region');
    await expect(notesPanel).toHaveAttribute('id', (await notes.getAttribute('aria-controls'))!);
    await collection.press('Space');
    await expect(collection).toHaveAttribute('aria-expanded', 'true');
    await expect(card.getByRole('textbox', { name: 'Добавить strings' })).toBeVisible();
    await expect(notesPanel).toBeVisible();
    await notes.press('Space');
    await expect(notes).toHaveAttribute('aria-expanded', 'false');
    await expect(notesPanel).toBeHidden();
    await expect(collection).toHaveAttribute('aria-expanded', 'true');
    await expect(card.getByRole('textbox', { name: 'Добавить strings' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}

test('full main fields use grid headings and compact labels retain 160px without a reserved action column', async ({
  page,
}) => {
  const rows = page.locator('.record-card-left .record-field-shell');
  await expect(rows).toHaveCount(4);
  async function labelsAndValues() {
    const sizes = await rows.evaluateAll((elements) =>
      elements.map((element) => {
        const label = element.querySelector('.record-field-heading > :first-child')!;
        const value = element.querySelector('.record-value,.record-control')!;
        return {
          label: label.getBoundingClientRect().width,
          labelScroll: label.scrollWidth,
          value: value.getBoundingClientRect().width,
        };
      }),
    );
    for (const size of sizes) {
      expect(size.label).toBe(160);
      expect(size.labelScroll).toBe(160);
      expect(size.value).toBeGreaterThan(150);
    }
  }
  for (const row of await rows.all()) {
    const heading = (await row.locator('.record-field-heading').boundingBox())!;
    const value = (await row.locator('.record-value,.record-control').boundingBox())!;
    expect(heading.y + heading.height).toBeLessThanOrEqual(value.y + 0.5);
  }
  await page.locator('#projection').click();
  await labelsAndValues();
  await page.locator('#narrow').click();
  await labelsAndValues();
  await rows.first().hover();
  await labelsAndValues();
  await page.locator('#toggle-mode').click();
  await labelsAndValues();
});

test('empty task board edits its scoped fields through global cancel and save while retaining the title', async ({
  page,
}) => {
  await page.goto(fixture + '/tests/fixtures/field-geometry.html?emptyBoard');
  await page.getByRole('button', { name: 'Добавить задачу' }).click();
  const title = page.locator('form input').first();
  await title.fill('Keep this draft');
  for (const action of ['Отмена', 'Сохранить']) {
    await page.getByRole('button', { name: 'Edit layout' }).click();
    await page.getByRole('button', { name: 'Настроить поля задачи' }).click();
    await page.getByRole('button', { name: 'Создать поле', exact: true }).click();
    const panel = page.getByRole('dialog');
    await panel.getByRole('textbox').nth(0).fill('Recording room');
    await panel.getByRole('textbox').nth(1).fill('recordingRoom');
    await panel.getByLabel('Область видимости поля').click();
    await page.getByRole('option', { name: 'Эта доска' }).click();
    await panel.getByRole('button', { name: /^(Save|Сохранить)$/ }).click();
    await expect(panel).toHaveCount(0);
    await page.getByRole('button', { name: action, exact: true }).click();
    await expect(page.getByRole('button', { name: 'Edit layout' })).toBeVisible();
    await expect(title).toHaveValue('Keep this draft');
    expect(await page.evaluate(() => sessionStorage.getItem('fixture-task-request'))).toBeNull();
    if (action === 'Отмена')
      expect(await page.evaluate(() => sessionStorage.getItem('geometry-authoring'))).toBeNull();
  }
  const snapshot = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem('geometry-authoring')!).bundle,
  );
  expect(snapshot.entities[0].fields.recordingRoom.type).toBe('short_text');
  expect(snapshot.layouts[0].taskFieldScopes.recordingRoom).toBe(
    'board:00000000-0000-4000-8000-000000000012',
  );
  expect(snapshot.layouts[0].main.children).toEqual(
    expect.arrayContaining([expect.objectContaining({ field: 'recordingRoom' })]),
  );
});

test('list scheduling settings persist independently for ordinary and CRM list owners', async ({
  page,
}) => {
  await page.goto(fixture + '/tests/fixtures/field-geometry.html?emptyBoard');
  for (const owner of ['list', 'crm']) {
    for (const enabled of [true, false]) {
      await page.getByRole('button', { name: owner, exact: true }).click();
      await page.getByRole('menuitem', { name: 'Настройки списка задач' }).click();
      const dialog = page.getByRole('dialog');
      const checkbox = dialog.getByRole('checkbox', {
        name: 'Автоматически рассчитывать сроки родительских задач по подзадачам',
      });
      await expect(checkbox).toHaveAttribute('aria-checked', String(!enabled));
      await checkbox.click();
      await dialog.getByRole('button', { name: 'Сохранить' }).click();
      await expect(dialog).toHaveCount(0);
      await page.reload();
    }
  }
  const flags = await page.evaluate(() =>
    Object.keys(sessionStorage)
      .filter((key) => key.startsWith('/api/task-planning/lists/'))
      .map((key) => JSON.parse(sessionStorage.getItem(key)!)),
  );
  expect(flags).toHaveLength(2);
  for (const catalog of flags)
    expect(catalog).toMatchObject({ revision: 2, autoScheduleParents: false });
});

test('sidebar previews row reordering and moving into an empty folder before publishing the tree', async ({
  page,
}) => {
  await page.goto(fixture + '/tests/fixtures/workspace-continuity.html?sidebar');
  const nav = page.getByRole('navigation', { name: 'Основная навигация' });
  const section = nav.getByRole('separator', { name: 'Production' });
  const folder = nav.getByRole('button', { name: 'Schedule', exact: true });
  const row = (n: number) =>
    nav.locator(
      '[data-navigation-row="00000000-0000-4000-8000-' + String(n).padStart(12, '0') + '"]',
    );
  await expect(section).toBeVisible();
  await expect(folder).toHaveAttribute('aria-expanded', 'false');
  await folder.click();
  await expect(nav.getByText('Папка пуста')).toBeVisible();
  await page.getByRole('button', { name: 'Режим редактора' }).click();
  await expect(nav.getByRole('button', { name: 'Действия: Schedule' })).toBeVisible();
  async function drag(source: number, target: number, fraction: number, position: string) {
    const from = (await row(source).boundingBox())!;
    const to = (await row(target).boundingBox())!;
    await page.mouse.move(from.x + 20, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 20, to.y + to.height * fraction, { steps: 12 });
    await expect(row(target)).toHaveAttribute('data-drop-position', position);
    const slot = nav.locator('.hierarchical-drop-slot');
    await expect(slot).toBeVisible();
    if (position === 'before') {
      const gap = (await slot.boundingBox())!;
      const next = (await row(target).boundingBox())!;
      expect(Math.abs(gap.y + gap.height - next.y)).toBeLessThanOrEqual(2);
      expect(Math.abs(gap.x - next.x)).toBeLessThanOrEqual(1);
    } else {
      await expect(row(target)).toHaveClass(/sidebar-navigation__item--active/);
    }
    await page.mouse.up();
  }
  await drag(5, 2, 0.15, 'before');
  await expect
    .poll(async () => (await row(5).boundingBox())!.y < (await row(2).boundingBox())!.y)
    .toBe(true);
  await drag(4, 3, 0.5, 'inside');
  await expect(nav.getByText('Папка пуста')).toHaveCount(0);
  expect((await row(4).boundingBox())!.x).toBeGreaterThan((await row(3).boundingBox())!.x);
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(nav.getByRole('button', { name: 'Действия: Schedule' })).toHaveCount(0);
  await page.reload();
  await expect(section).toBeVisible();
  if ((await folder.getAttribute('aria-expanded')) === 'false') await folder.click();
  await expect(
    nav
      .getByRole('group', { name: 'Schedule', exact: true })
      .getByRole('link', { name: 'Calendar link' }),
  ).toBeVisible();
  const archive = await nav.getByRole('link', { name: 'Archive link' }).boundingBox();
  const sessions = await nav.getByRole('link', { name: 'Sessions' }).boundingBox();
  expect(archive!.y).toBeLessThan(sessions!.y);
});

for (const [currency, display] of [
  ['RUB', /^0[.,]00\s₽$/],
  ['USD', /^\$0[.,]00$/],
  ['EUR', /^0[.,]00\s€$/],
] as const) {
  test(`editable ${currency} shows precision and symbol only outside the editor`, async ({
    page,
  }) => {
    await page.goto(`${fixture}/tests/fixtures/field-geometry.html?currency=${currency}`);
    await openSection(page);
    const input = page.locator('[data-field-key="total"]').getByRole('textbox').first();
    await expect(input).toHaveValue(display);
    await input.focus();
    await expect(input).toHaveValue('0');
    await input.blur();
    await expect(input).toHaveValue(display);
  });
}
