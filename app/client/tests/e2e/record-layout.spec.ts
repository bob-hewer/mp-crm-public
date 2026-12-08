import { test as base, expect, type Page } from '@playwright/test';
import type { LayoutDocument } from '../../src/core/layouts/contracts';
const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
const errors = new WeakMap<Page, string[]>();
const test = base.extend<{ geometryPage: Page }>({
  geometryPage: async ({ page }, use) => {
    await page.goto(`${fixture}/tests/fixtures/field-geometry.html`);
    await openSection(page);
    await page.evaluate(() => document.fonts.ready);
    await use(page);
  },
});
test.use({ viewport: { width: 1440, height: 1100 } });
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
async function openSection(page: Page, id?: string) {
  const heading = id
    ? page.locator(`[data-card-section="${id}"] .record-section-heading`)
    : page.locator('[data-card-section] .record-section-heading').first();
  if ((await heading.getAttribute('aria-expanded')) === 'false') await heading.click();
  await expect(heading).toHaveAttribute('aria-expanded', 'true');
}
async function geometry(page: Page) {
  return page
    .locator('[data-card-section]')
    .first()
    .evaluate((grid) => {
      const origin = grid.getBoundingClientRect();
      return [...grid.querySelectorAll<HTMLElement>('.card-row-widget')].map((widget) => {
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
});
test.afterEach(async ({ page }) => {
  expect(errors.get(page), 'unhandled browser errors').toEqual([]);
});
test('record fields follow their contents even with explicit heights in a saved layout', async ({
  geometryPage: page,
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
  await expect(rows).toHaveCount(5);
  expect((await widget.boundingBox())!.height).toBeGreaterThan(initial);
  await widget.getByRole('button', { name: 'Показать ещё 25' }).click();
  const expanded = page.getByRole('dialog', { name: 'Поле целиком' });
  await expect(expanded.locator('[data-collection-row]:visible')).toHaveCount(30);
  const add = expanded.getByRole('textbox', { name: 'Добавить strings' });
  await add.fill('Added row');
  await add.press('Enter');
  await expect(expanded.locator('[data-collection-row]:visible')).toHaveCount(31);
});

test('a field group shows all configured editors at their natural height', async ({
  geometryPage: page,
}) => {
  await page.locator('#geometry-layout').click();
  const group = page.locator('.card-row-widget[data-widget-id="geometry-group"]');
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
  await expect(group.getByRole('button', { name: /^Показать ещё/ })).toHaveCount(0);
});

test('inline compact fields and read-only values use native sm inputs', async ({
  geometryPage: page,
}) => {
  await page.locator('#geometry-layout').click();
  const before = await geometry(page);
  await page.locator('#read-only-fields').click();
  for (const key of ['name', 'duration', 'strings', 'total']) {
    const input = page.locator(`[data-field-key="${key}"] input`).first();
    await expect(input).toHaveAttribute('readonly', '');
    await expect(input).toHaveCSS('height', '28px');
    await expect(input).toHaveCSS('opacity', '1');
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
  await expect(input).toHaveCSS('height', '28px');
  await input.click();
  await expect(input).toHaveClass(/ring-inset/);
  await expect(page.locator('[data-widget-id="geometry-0"]')).toBeVisible();
});

test('read-only card values stay passive and keep their separate actions', async ({
  geometryPage: page,
}) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('#read-only-fields').click();

  for (const key of ['name', 'total', 'strings', 'notes', 'start']) {
    const field = page.locator(`[data-field-key="${key}"]`);
    const value = field.locator('input, textarea').first();
    await value.click({ force: true, position: { x: 8, y: 12 } });
    await expect(value, key).not.toBeFocused();
    await expect(field.locator('[data-edit-session]')).toHaveCount(0);
  }

  const body = page.locator('[data-field-key="body"]');
  const document = body.getByRole('textbox');
  await body.getByText('Saved note', { exact: true }).click();
  await expect(document).toHaveAttribute('contenteditable', 'false');
  await expect(document).not.toBeFocused();
  await expect(body.getByRole('toolbar')).toHaveCount(0);
  await expect(body.locator('[data-edit-session]')).toHaveCount(0);

  const field = page.locator('[data-field-key="name"]');
  await field.locator('[data-copy-value]').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Stable text');
  await expect(field.locator('[data-edit-session]')).toHaveCount(0);

  await page
    .context()
    .route('https://example.com/first', (route) => route.fulfill({ body: 'Link' }));
  const urls = page.locator('[data-field-key="urls"]');
  const opened = page.waitForEvent('popup');
  await urls.getByRole('link', { name: 'https://example.com/first' }).click();
  const popup = await opened;
  await expect(popup).toHaveURL('https://example.com/first');
  await popup.close();
  await expect(urls.locator('[data-edit-session]')).toHaveCount(0);
});

test('record fields keep width controls and use their contents for height', async ({
  geometryPage: page,
}) => {
  await page.locator('#geometry-layout').click();
  const widget = page.locator('[data-widget-id="geometry-1"]');
  const select = widget.locator('button[aria-expanded]').filter({ hasText: 'Paid' });
  await select.evaluate((element) => element.setAttribute('data-same-editor', 'true'));
  await page.locator('#toggle-customize').click();
  await expect(widget.getByRole('button', { name: 'Изменить ширину status' })).toBeVisible();
  await expect(widget.getByRole('button', { name: /изменить высоту/i })).toHaveCount(0);
  await expect(select).toHaveAttribute('data-same-editor', 'true');
});

test('nullable boolean selects contain only meaningful options and clear inside the control', async ({
  geometryPage: page,
}) => {
  await page.locator('#geometry-layout').click();
  const field = page.locator('[data-field-key="allDay"]');
  const select = field.locator('button[aria-expanded]');
  await select.click();
  await expect(page.getByRole('option')).toHaveCount(2);
  await page.keyboard.press('Escape');
  const clear = select.locator('[data-slot="trailingClear"]');
  await expect(clear).toBeVisible();
  await expect(clear).toHaveAttribute('aria-label', 'Очистить');
  const selectBox = (await select.boundingBox())!;
  const clearBox = (await clear.boundingBox())!;
  expect(clearBox.x).toBeGreaterThan(selectBox.x);
  expect(clearBox.x + clearBox.width).toBeLessThanOrEqual(selectBox.x + selectBox.width);
  await clear.click();
  await expect(select).not.toContainText('Нет');
  await page.locator('#boolean-checkbox').click();
  await expect(field.getByRole('checkbox')).toHaveAttribute('aria-checked', 'false');
  await expect(field.locator('[data-clear-value]')).toHaveCount(0);
  await field.getByRole('checkbox').click();
  await expect(field.getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
  await page.locator('#boolean-switch').click();
  await expect(field.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
});
test('checkboxes and switches align with sm inputs in cards', async ({ geometryPage: page }) => {
  await page.locator('#geometry-layout').click();
  const field = page.locator('[data-field-key="allDay"]');
  for (const mode of ['checkbox', 'switch'] as const) {
    await page.locator(`#boolean-${mode}`).click();
    for (const readOnly of [false, true]) {
      if (readOnly) await page.locator('#read-only-fields').click();
      const row = (await field.locator('.boolean-control').boundingBox())!;
      const control = (await field.getByRole(mode).boundingBox())!;
      const label = (await field.locator('.record-field-heading > :first-child').boundingBox())!;
      const inputGeometry = await page
        .locator('[data-field-key="name"] input')
        .evaluate((input) => ({
          height: input.getBoundingClientRect().height,
          padding: parseFloat(getComputedStyle(input).paddingLeft),
        }));
      expect(row.height).toBe(inputGeometry.height);
      expect(control.x - row.x).toBe(inputGeometry.padding);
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
  geometryPage: page,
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
  const detail = await parseLayout(
    page,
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
  geometryPage: page,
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
test('calendar range stays open for the second day and saves both dates together', async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date('2026-03-16T12:00:00Z'));
  await page.goto(`${fixture}/tests/fixtures/field-geometry.html`);
  await page.locator('#schedule-demo').click();
  const range = page.locator('#schedule-fields .field-temporal-control');
  await expect(range.getByRole('spinbutton')).toHaveCount(6);
  await range.getByRole('spinbutton').first().click();
  const first = page.locator('[data-value="2026-03-17"]').first();
  const second = page.locator('[data-value="2026-03-19"]').first();
  await expect(first).toBeVisible();
  await first.press('Enter');
  await expect(second).toBeVisible();
  const patch = () =>
    page.evaluate(() => JSON.parse(sessionStorage.getItem('geometry-last-patch') ?? 'null'));
  expect(await patch()).toBeNull();
  await second.press('Enter');
  await expect.poll(patch).toMatchObject({
    values: {
      start: expect.stringMatching(/^2026-03-17/),
      end: expect.stringMatching(/^2026-03-19/),
    },
  });
  await range.locator('[data-clear-value]').last().click();
  await expect.poll(patch).toMatchObject({
    values: { start: expect.stringMatching(/^2026-03-17/), end: null },
  });
});

test('scoped field creation preserves its staged main block placement for global save', async ({
  geometryPage: page,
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
  const scoped = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem('geometry-authoring')!).bundle,
  );
  expect(scoped.entities[0].fields.recordingRoom.type).toBe('short_text');
  expect(JSON.stringify(scoped.layouts)).not.toContain('recordingRoom');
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
test('a scoped field settings save keeps the staged layout intact until global save', async ({
  geometryPage: page,
}) => {
  await page.locator('#authoring').click();
  await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  await page.locator('#geometry-layout').click();
  const layoutDraft = await page.getByLabel('Authoring layout').textContent();
  await page.getByRole('button', { name: 'Меню виджета allDay', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настройки поля', exact: true }).click();
  const modal = page.getByRole('dialog');
  const presentation = modal.getByRole('combobox', { name: 'Отображение', exact: true });
  await presentation.click();
  await page.getByRole('option', { name: 'Чекбокс', exact: true }).click();
  await expect(
    modal.getByRole('checkbox', { name: 'Допускает пустое значение', exact: true }),
  ).toBeDisabled();
  const defaultValue = modal
    .getByRole('checkbox', { name: 'Значение по умолчанию', exact: true })
    .and(modal.locator('[role="checkbox"]:enabled'));
  await defaultValue.check();
  await modal.getByRole('button', { name: /^(Save|Сохранить)$/ }).click();
  await expect(modal).toHaveCount(0);
  const scoped = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem('geometry-authoring')!).bundle,
  );
  expect(scoped.entities[0].fields.allDay.config.displayMode).toBe('checkbox');
  expect(JSON.stringify(scoped.layouts)).not.toContain('geometry-1');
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
test('a failed scoped publication retains the field settings for retry', async ({
  geometryPage: page,
}) => {
  await page.locator('#authoring').click();
  await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toBeEnabled();
  await page.locator('#geometry-layout').click();
  await page.getByRole('button', { name: 'Меню виджета allDay', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настройки поля', exact: true }).click();
  const modal = page.getByRole('dialog');
  await modal.getByRole('combobox', { name: 'Отображение', exact: true }).click();
  await page.getByRole('option', { name: 'Переключатель', exact: true }).click();
  await page.evaluate(() =>
    sessionStorage.setItem('geometry-publication-error', 'Field publication failed'),
  );
  await modal.getByRole('button', { name: /^(Save|Сохранить)$/ }).click();
  await expect(modal.getByRole('alert')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('geometry-authoring'))).toBeNull();
  await modal.getByRole('button', { name: /^(Save|Сохранить)$/ }).click();
  await expect(modal).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('geometry-authoring')))
    .not.toBeNull();
  const saved = await page.evaluate(
    () =>
      JSON.parse(sessionStorage.getItem('geometry-authoring')!).bundle.entities[0].fields.allDay,
  );
  expect(saved.config).toEqual({ displayMode: 'switch', nullable: false });
});
test('whole-day duration keeps its unit inside one full-width native input', async ({
  geometryPage: page,
}) => {
  await page.locator('#days-duration-toggle').click();
  const field = page.locator('#days-duration');
  const input = field.locator('input');
  const before = (await input.boundingBox())!;
  const unit = field.locator('[data-slot="trailing"] [aria-hidden="true"]').first();
  await expect(input).toHaveValue('1');
  for (const value of ['12', '123']) {
    await input.fill(value);
    await expect(input).toHaveValue(value);
    const suffix = (await unit.boundingBox())!;
    expect(suffix.x).toBeGreaterThan(before.x);
    expect(suffix.x + suffix.width).toBeLessThan(before.x + before.width);
    expect((await input.boundingBox())!.width).toBe(before.width);
  }
  await input.fill('');
  await page.locator('#days-duration-toggle').focus();
  await expect(unit).toHaveCount(0);
});
test('legacy section drags reorder before the destination only on an accepted release', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/field-geometry.html?legacy-sections`);
  await page.locator('#authoring').click();
  const layout = page.getByLabel('Authoring layout');
  const order = async () =>
    (JSON.parse((await layout.textContent())!) as LayoutDocument).tabs?.map((tab) => tab.id);
  const input = page.locator('[data-card-section="legacy-0"] input');
  const handle = page.locator('[data-card-section="legacy-2"] [title="Переместить секцию"]');
  const ghost = page.locator('body > .widget-drag-ghost');
  const initial = ['legacy-0', 'legacy-1', 'legacy-2'];
  async function startSectionDrag() {
    const from = (await handle.boundingBox())!;
    const x = from.x + from.width / 2;
    await page.mouse.move(x, from.y + from.height / 2);
    await page.mouse.down();
    return x;
  }
  async function moveToHeader() {
    const to = (await input.boundingBox())!;
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    await expect(ghost).toHaveText('Third');
    expect(await order()).toEqual(initial);
  }
  await expect(handle).toBeVisible();
  await expect(handle).toHaveCSS('cursor', 'grab');
  await startSectionDrag();
  await moveToHeader();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(ghost).toHaveCount(0);
  expect(await order()).toEqual(initial);
  await startSectionDrag();
  await moveToHeader();
  await page.mouse.move(1, 1);
  await page.mouse.up();
  await expect(ghost).toHaveCount(0);
  expect(await order()).toEqual(initial);
  await page.setViewportSize({ width: 1440, height: 550 });
  await page.locator('[data-widget-region="legacy-0"]').evaluate((region) => {
    (region as HTMLElement).style.minHeight = '650px';
  });
  await handle.scrollIntoViewIfNeeded();
  const x = await startSectionDrag();
  await page.mouse.move(x, 6, { steps: 12 });
  await expect(input).toBeInViewport({ ratio: 1 });
  await moveToHeader();
  await page.mouse.up();
  await expect(ghost).toHaveCount(0);
  expect(await order()).toEqual(['legacy-2', 'legacy-0', 'legacy-1']);
});

test('main and group label columns resize independently and survive publication', async ({
  geometryPage: page,
}) => {
  await page.locator('#authoring').click();
  await page.locator('#geometry-layout').click();
  const main = page.locator('.card-layout-v5__main');
  const group = page.locator('.card-row-widget[data-widget-id="geometry-group"]');
  async function columns(container: typeof main, width: number) {
    const cells = container.locator('.record-field-shell');
    await expect.poll(() => cells.count()).toBeGreaterThan(0);
    for (const cell of await cells.all()) {
      // The grid allocates separate tracks for the caption and its field editor.
      await expect
        .poll(() =>
          cell.evaluate((row) =>
            getComputedStyle(row).gridTemplateColumns.split(' ').map(parseFloat),
          ),
        )
        .toEqual([width, expect.any(Number)]);
      const valueTrack = await cell.evaluate((row) =>
        parseFloat(getComputedStyle(row).gridTemplateColumns.split(' ')[1]!),
      );
      expect(valueTrack).toBeGreaterThanOrEqual(160);
    }
  }
  await columns(main, 160);
  await columns(group, 160);
  await main.locator('.widget-label-resize').first().press('Shift+ArrowLeft');
  await group.locator('.widget-label-resize').first().press('Shift+ArrowRight');
  await columns(main, 150);
  await columns(group, 170);
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Сохранить', exact: true })).toHaveCount(0);
  await page.reload();
  await openSection(page, 'geometry-tab');
  await columns(main, 150);
  await columns(group, 170);
  const layout = await authored(page);
  expect(layout.main!.labelWidth).toBe(150);
  expect(
    layout
      .tabs!.find((item) => item.id === 'geometry-tab')!
      .widgets.find((item) => item.id === 'geometry-group')!.labelWidth,
  ).toBe(170);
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
test('card text, choice and date controls keep their size and cancel drafts', async ({
  geometryPage: page,
}) => {
  const field = page.locator('[data-field-key="name"]');
  const read = await field.locator('input').boundingBox();
  await expect(field.locator('input')).toHaveClass(/bg-transparent/);
  await field.locator('input').click();
  await expect(field.locator('input')).toBeFocused();
  await expect(field.locator('input')).toHaveCSS('height', '28px');
  await expect(field.locator('input')).toHaveClass(/ring-inset/);
  const edit = await field.locator('input').boundingBox();
  expect(edit!.y).toBe(read!.y);
  expect(edit!.height).toBe(read!.height);
  await field.locator('input').press('Escape');
  const status = page.locator('[data-field-key="status"]');
  const select = status.locator('button[aria-expanded]').filter({ hasText: 'Paid' });
  const selectBefore = await select.boundingBox();
  await select.focus();
  await expect(select).toBeFocused();
  expect((await select.boundingBox())!.height).toBe(selectBefore!.height);
  await select.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toBeHidden();
  await expect(select).toHaveText('Paid');
  const date = page.locator('[data-field-key="start"]');
  await expect(date.getByRole('textbox')).toHaveCSS('height', '28px');
  await date.getByRole('textbox').click();
  await expect(date.getByRole('button', { name: 'Календарь', exact: true })).toBeVisible();
  await expect(date.locator('[role="group"][data-slot="base"]')).toHaveCSS('height', '28px');
  const segment = date.getByRole('spinbutton').first();
  await expect(segment).toBeFocused();
  await segment.press('Escape');
  await expect(date.getByRole('textbox')).toHaveClass(/bg-transparent/);
  const notes = page.locator('[data-field-key="notes"]');
  await notes.locator('textarea').click();
  await expect(notes.locator('textarea')).toBeFocused();
  await notes.locator('textarea').fill('Short draft');
  await notes.locator('textarea').press('Escape');
  await notes.locator('textarea').click();
  await expect(notes.locator('textarea')).toHaveValue('First line\nSecond line');
});
test('relation chips open quick search, retain target color and wrap natively', async ({
  geometryPage: page,
}) => {
  await page.locator('#chips-demo').click();
  const field = page.locator('[data-field-key="items"]');
  const tags = field.locator('[data-slot="item"]');
  const chip = tags.first();
  await expect(chip.getByRole('link', { name: 'Contact 1' })).toBeVisible();
  await expect(chip.locator('[data-slot="itemDelete"]')).toBeVisible();
  await expect
    .poll(() =>
      chip.evaluate((el) => getComputedStyle(el).getPropertyValue('--reference-color').trim()),
    )
    .toBe('#18181b');
  const standard = page.locator('[data-slot=root]:has(> #library-tags) > [data-slot=item]');
  for (const prop of [
    'border-radius',
    'padding-inline',
    'padding-block',
    'font-size',
    'line-height',
    'gap',
    'font-weight',
  ]) {
    await expect(chip).toHaveCSS(
      prop,
      await standard.evaluate((el, key) => getComputedStyle(el).getPropertyValue(key), prop),
    );
  }
  expect(await chip.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
    await standard.evaluate((el) => getComputedStyle(el).backgroundColor),
  );
  await field.getByRole('combobox').click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(field.getByRole('combobox')).toBeFocused();
  await page.getByRole('option', { name: 'Contact 3' }).click();
  await expect(tags).toHaveText(['Contact 1', 'Contact 2', 'Contact 3']);
  const control = field.locator('.relation-chip-input');
  const wrapped = await control.evaluate((node) => {
    const chips = [...node.querySelectorAll('[data-slot="item"]')];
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

test('URL array tags retain their native shape, scalar editor and read-only links', async ({
  geometryPage: page,
}) => {
  await page.locator('#chips-demo').click();
  await page.locator('#geometry-layout').click();
  const field = page.locator('[data-field-key=urls]');
  const tag = field.locator('[data-slot=item]').first();
  const standard = page.locator('[data-slot=root]:has(> #library-tags) > [data-slot=item]');
  await expect(tag).toHaveCSS(
    'border-radius',
    await standard.evaluate((el) => getComputedStyle(el).borderRadius),
  );
  await tag.getByRole('button', { name: 'https://example.com/first' }).first().click();
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveValue(
    'https://example.com/first',
  );
  await page.keyboard.press('Escape');
  await page.locator('#read-only-fields').click();
  await expect(tag.getByRole('link')).toHaveAttribute('href', 'https://example.com/first');
  await expect(tag.locator('[data-slot=itemDelete]')).toBeHidden();
  await expect(field.locator('[data-slot=input]')).toBeDisabled();
});

test('relation tags accept a candidate with the keyboard while arbitrary text stays a search', async ({
  geometryPage: page,
}) => {
  await page.locator('#chips-demo').click();
  const field = page.locator('[data-field-key="items"]');
  const input = field.getByRole('combobox');
  await input.focus();
  await input.fill('Contact 3');
  await expect(page.getByRole('option', { name: 'Contact 3' })).toBeVisible();
  await input.press('ArrowDown');
  await page.keyboard.press('Enter');
  const tags = field.locator('[data-slot=itemText]');
  await expect(tags).toHaveText(['Contact 1', 'Contact 2', 'Contact 3']);
  await input.fill('Arbitrary title');
  await input.press('Enter');
  await expect(tags).toHaveCount(3);
});

test('relation avatars use compact, colored initials and load the selected candidate photo', async ({
  page,
}) => {
  await page.route('**/api/collaboration/Contact/attachments/*/download', (route) =>
    route.fulfill({
      contentType: 'application/octet-stream',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  );
  await page.goto(`${fixture}/tests/fixtures/field-geometry.html?relationPhoto`);
  await openSection(page);
  const field = page.locator('[data-field-key="assignee"]');
  const avatar = field.locator('[data-relation-row] .record-image');
  await expect(avatar).toHaveText('C1');
  await expect(avatar).toHaveCSS('width', '16px');
  expect(
    await avatar.evaluate((el) => getComputedStyle(el).getPropertyValue('--image-color')),
  ).toMatch(/hsl/);
  const input = field.getByRole('combobox');
  await input.click();
  const candidate = page.getByRole('option', { name: 'Contact 3' });
  await expect(candidate.locator('img')).toBeVisible();
  await candidate.click();
  await expect(avatar.locator('img')).toBeVisible();
  await expect(avatar).toHaveCSS('width', '16px');
});

test('relation links stay navigable and Escape restores the original selection', async ({
  geometryPage: page,
}) => {
  const field = page.locator('[data-field-key="assignee"]');
  const input = field.locator('[data-relation-row] input');
  await expect(field.getByRole('link', { name: 'Contact 1', exact: true })).toHaveAttribute(
    'href',
    '/records/Contact?record=00000000-0000-4000-8000-000000000002',
  );
  const row = field.locator('[data-relation-row]');
  const frame = await row.boundingBox();
  const oldInput = await input.boundingBox();
  async function checkGroup() {
    await expect(input).toHaveCSS(
      'border-top-left-radius',
      await row
        .locator(':scope > :last-child')
        .evaluate((node) => getComputedStyle(node).borderTopRightRadius),
    );
    expect(
      await input.evaluate((node) => parseFloat(getComputedStyle(node).borderTopLeftRadius)),
    ).toBeGreaterThan(0);
    await expect(input).toHaveCSS('border-top-right-radius', '0px');
    await expect(row.locator(':scope > :nth-last-child(2)')).toHaveAttribute(
      'aria-haspopup',
      'dialog',
    );
    await expect(row.locator(':scope > :last-child')).toHaveAttribute('aria-label', /Contact 1/);
    await expect(row.locator('[data-copy-value]')).toHaveCount(0);
  }
  await checkGroup();
  await input.click();
  await expect(input).toBeFocused();
  await checkGroup();
  expect(await row.boundingBox()).toEqual(frame);
  expect(await input.boundingBox()).toEqual(oldInput);
  await expect(input).toHaveValue('Contact 1');
  await expect(input).not.toHaveAttribute('readonly');
  await input.fill('Unselected draft');
  await input.press('Escape');
  await expect(input).toHaveAttribute('aria-expanded', 'false');
  await input.press('Escape');
  await expect(field.getByRole('link', { name: 'Contact 1', exact: true })).toBeVisible();
  await expect(input).toHaveValue('Contact 1');
});

test('only the active input changes variant in collections and segmented controls', async ({
  geometryPage: page,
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
  await date.getByRole('textbox').click();
  const month = date.locator('[data-segment="month"]');
  await month.click();
  await expect(month).toBeFocused();
  await expect(date.locator('[role="group"][data-slot="base"]')).toHaveClass(/ring-inset/);
  await month.press('Escape');
  await expect(date.getByRole('textbox')).toHaveClass(/bg-transparent/);
  const duration = page.locator('[data-field-key="duration"]');
  await duration.getByRole('textbox').click();
  const minute = duration.locator('[data-segment="minute"]');
  await minute.click();
  await expect(minute).toBeFocused();
  await expect(duration.locator('[role="group"][data-slot="base"]')).toHaveClass(/ring-inset/);
  await minute.press('Escape');
  await expect(duration.getByRole('textbox')).toHaveClass(/bg-transparent/);
});

test('native focus rings fit inside widget and collection clipping boundaries', async ({
  geometryPage: page,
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
            (clipX && (box.left < bounds.left - 0.5 || box.right > bounds.right + 0.5)) ||
            (clipY && (box.top < bounds.top - 0.5 || box.bottom > bounds.bottom + 0.5))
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
  await expect(
    page.locator('[data-field-key="name"]').getByRole('button', { name: /^Показать ещё/ }),
  ).toHaveCount(0);
});

test('copy is a small hover trailing action and clearing an existing row removes it only on blur', async ({
  geometryPage: page,
}) => {
  const array = page.locator('[data-field-key="strings"]');
  const copy = array.locator('[data-copy-value]').first();
  await expect(copy).toHaveCSS('opacity', '0');
  await array.locator('input').first().hover();
  await expect(copy).toHaveCSS('opacity', '1');
  expect((await copy.boundingBox())!.height).toBeLessThanOrEqual(
    (await array.locator('input').first().boundingBox())!.height,
  );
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

test('native rich editor stays mounted, cancels text, and lets its slash menu consume Enter', async ({
  geometryPage: page,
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
// Application contracts import Vite-managed resources. Evaluate them in the fixture page.
async function parseLayout(page: Page, value: unknown, title?: string): Promise<LayoutDocument> {
  return page.evaluate(
    async ({ value, title }) => {
      const { layoutSchema } = await import('../../src/core/layouts/contracts');
      const layout = layoutSchema.parse(value);
      if (!title) return layout;
      const { cardTitleLayout } = await import('../../src/core/layouts/widget-layout');
      return cardTitleLayout(layout, title);
    },
    { value, title },
  );
}

async function authored(page: Page, title?: string): Promise<LayoutDocument> {
  return parseLayout(
    page,
    JSON.parse(await page.getByLabel('Authoring layout').innerText()),
    title,
  );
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
  await page.getByRole('menuitem', { name: 'Настройки полей' }).click();
  await page.getByRole('checkbox', { name: 'status', exact: true }).check();
  await page
    .getByRole('dialog', { name: 'Настройки полей' })
    .getByRole('button', { name: 'Применить' })
    .click();
  await expect(
    page.getByRole('button', { name: 'Назад к карточке', exact: true }),
  ).not.toBeVisible();
  const status = primary.getByRole('combobox', { name: 'status', exact: true });
  await expect(status).toHaveText('В работе');
  await status.click();
  await expect(page.getByRole('option', { name: 'Готово', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await sectionCommand(page, 'Добавить группу полей');
  await page.getByRole('button', { name: 'Добавить пустую группу' }).click();
  await sectionCommand(page, 'Выбрать поля');
  const picker = page.getByRole('dialog', { name: 'Выбрать поля', exact: true });
  await picker.getByRole('checkbox', { name: 'start', exact: true }).check();
  await picker.getByRole('button', { name: 'Применить', exact: true }).click();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(primary.locator('.record-field-placement[data-field-key="status"]')).toBeVisible();
  await page.reload();
  await page.locator('.record-table-link').first().click();
  await expect(primary.locator('.record-field-placement[data-field-key="status"]')).toBeVisible();
  await expect(page.locator('[data-card-section] .record-section-heading')).toHaveCount(1);
  await page.locator('[data-card-section] .record-section-heading').click();
  await expect(
    page.locator('[data-card-section] .card-row-widget [data-field-key="start"]'),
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
  const group = pane.locator('.card-row-widget[data-widget-kind="group"]').last();
  const id = await group.getAttribute('data-widget-id');
  await cancel.click();
  await expect(pane.locator(`[data-widget-id="${id}"]`)).toHaveCount(0);
});
test('section group picker publishes the selected fields together in their chosen order', async ({
  geometryPage: page,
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
  const saved = await authored(page, 'name');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByRole('button', { name: 'Сохранить' })).toHaveCount(0);
  await page.reload();
  expect(await authored(page)).toEqual(saved);
});
test('adding a field to an empty group preserves the placement identities on publication', async ({
  geometryPage: page,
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
  const group = page.locator(`.card-row-widget[data-widget-id="${created.id}"]`);
  await group.getByRole('button', { name: /^Меню виджета/, exact: false }).click();
  await page.getByRole('menuitem', { name: 'Настройки полей', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'status', exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'status', exact: true }).check();
  await page
    .getByRole('dialog', { name: 'Настройки полей' })
    .getByRole('button', { name: 'Применить' })
    .click();
  const statusId = (await authored(page)).tabs![0]!.widgets.find((item) => item.id === created.id)!
    .children![0]!.id;
  await expect(
    page.getByRole('button', { name: 'Закрыть настройки виджета', exact: true }),
  ).not.toBeVisible();
  expect(statusId).toBeTruthy();
  const saved = await authored(page, 'name');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByRole('button', { name: 'Сохранить' })).toHaveCount(0);
  const requests: string[] = JSON.parse(
    await page.getByLabel('Configuration requests').innerText(),
  );
  expect(requests.filter((path) => path.endsWith('/resources'))).toHaveLength(1);
  expect(requests.some((path) => path.includes('/records/'))).toBe(false);
  await page.reload();
  expect(await authored(page)).toEqual(saved);
  await expect(
    page
      .locator(`.card-row-widget[data-widget-id="${created.id}"]`)
      .getByRole('button', { name: /^Меню виджета/ }),
  ).toHaveCount(0);
});
test('conditional visibility and editing preserve the draft across projections', async ({
  geometryPage: page,
}) => {
  await page.locator('#field-rules').click();
  await page.locator('#toggle-mode').click();
  const name = page.locator('[data-card-section] [data-field-key="name"]').getByRole('textbox');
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
  const section = page.locator('[data-card-section] .record-section-heading').first();
  await expect(section).toHaveAttribute('aria-expanded', 'true');
  await section.click();
  await expect(section).toHaveAttribute('aria-expanded', 'false');
  await page.locator('#validate').click();
  await expect(duration.getByRole('alert')).toHaveText('Поле недоступно для ручного изменения');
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
  geometryPage: page,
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
  await expect(page.locator('.card-row-widget__resize').first()).toBeVisible();
  expect(await columns()).toEqual(before);
});
test('inline collection draft keeps one editor across section collapse and presentation changes', async ({
  geometryPage: page,
}) => {
  await page.locator('#many-tabs').click();
  await openSection(page, 'extra-1');
  const collection = page
    .locator('.card-row-widget')
    .filter({ has: page.locator('[data-field-key="strings"]') });
  const id = await collection.getAttribute('data-widget-id');
  await collection.getByRole('textbox', { name: 'Добавить strings' }).click();
  // The locator follows the stable widget ID after its view content changes.
  const widget = page.locator(`[data-widget-id="${id}"]`);
  const input = widget.getByRole('textbox', { name: 'Добавить strings' });
  await input.evaluate((element) => element.setAttribute('data-same-editor', 'true'));
  await input.fill('Unadded value');
  const section = page.locator('[data-card-section="extra-1"] .record-section-heading');
  const panel = page.locator('[data-card-section="extra-1"] > [role=region]');
  await section.click();
  await expect(section).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toBeHidden();
  await expect(panel.locator('[data-same-editor]')).toHaveCount(1);
  await expect(page.locator('[data-card-section="tab-0"] .record-section-heading')).toHaveAttribute(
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
test('mobile labels stay above values as collections grow', async ({ geometryPage: page }) => {
  await page.locator('#mobile').click();
  const collection = page
    .locator('.card-row-widget')
    .filter({ has: page.locator('[data-field-key="strings"]') });
  const initial = await collection.boundingBox();
  await page.locator('#many').click();
  await expect
    .poll(async () => (await collection.boundingBox())!.height)
    .toBeGreaterThan(initial!.height);
  await expect(collection.getByRole('button', { name: 'Показать ещё 25' })).toBeVisible();
  const heading = await collection.locator('.record-field-heading').boundingBox();
  const value = await collection.locator('.record-control').boundingBox();
  expect(value!.y).toBeGreaterThanOrEqual(heading!.y + heading!.height);
  await expect(page.locator('.card-layout-v5').getByRole('tab', { selected: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test('docked pane shrinks the list and preserves one dirty session across projections', async ({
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
  await expect(pane.getByRole('button', { name: 'Изменить', exact: true })).toHaveCount(0);
  const title = pane.locator('.record-title-field').getByRole('textbox');
  await title.click();
  await title.fill('Draft remains');
  await pane.getByRole('button', { name: 'Полная карточка', exact: true }).click();
  await expect(pane).toHaveClass(/docked-record-pane--full/);
  await expect(title).toHaveValue('Draft remains');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await pane.getByRole('button', { name: 'Сокращённая карточка', exact: true }).click();
  await expect(title).toHaveValue('Draft remains');
  await expect(table.locator('table')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
for (const presentation of ['full', 'compact', 'mobile'] as const) {
  test(`${presentation} card sections start collapsed and expand independently with the keyboard`, async ({
    page,
  }) => {
    await page.goto(`${fixture}/tests/fixtures/field-geometry.html`);
    await page.locator('#many-tabs').click();
    if (presentation === 'compact') await page.locator('#projection').click();
    if (presentation === 'mobile') await page.locator('#mobile').click();
    const card = page.locator('.card-layout-v5');
    const headings = card.locator('[data-card-section]:visible .record-section-heading');
    await expect(headings).toHaveCount(3);
    await expect(card.getByRole('tablist')).toHaveCount(1);
    await expect(card.getByRole('tab')).toHaveCount(1);
    await expect(card.getByRole('tabpanel')).toHaveCount(0);
    await expect(card.locator('[data-card-section] > [role=region]:visible')).toHaveCount(0);
    for (const heading of await headings.all())
      await expect(heading).toHaveAttribute('aria-expanded', 'false');

    const notes = card.locator('[data-card-section="extra-0"] .record-section-heading');
    const collection = card.locator('[data-card-section="extra-1"] .record-section-heading');
    await notes.press('Enter');
    await expect(notes).toHaveAttribute('aria-expanded', 'true');
    await expect(card.locator('[data-field-key="notes"] textarea')).toBeVisible();
    const notesPanel = card.locator('[data-card-section="extra-0"] > [role=region]');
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

test('empty task board edits its scoped fields through global cancel and save while retaining the title', async ({
  page,
}) => {
  await page.goto(fixture + '/tests/fixtures/field-geometry.html?emptyBoard');
  await page.getByRole('button', { name: 'Добавить задачу' }).click();
  const title = page.locator('form input').first();
  await title.fill('Keep this draft');
  for (const action of ['Отмена', 'Сохранить']) {
    const key = action === 'Отмена' ? 'cancelledRoom' : 'recordingRoom';
    await page.getByRole('button', { name: 'Edit layout' }).click();
    await page.getByRole('button', { name: 'Настроить поля задачи' }).click();
    await page.getByRole('button', { name: 'Создать поле', exact: true }).click();
    const panel = page.getByRole('dialog');
    await panel.getByRole('textbox').nth(0).fill(key);
    await panel.getByRole('textbox').nth(1).fill(key);
    await panel.getByLabel('Область видимости поля').click();
    await page.getByRole('option', { name: 'Эта доска' }).click();
    await panel.getByRole('button', { name: /^(Save|Сохранить)$/ }).click();
    await expect(panel.getByRole('heading', { name: 'Настройки полей' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await page.getByRole('button', { name: action, exact: true }).click();
    await expect(page.getByRole('button', { name: 'Edit layout' })).toBeVisible();
    await expect(title).toHaveValue('Keep this draft');
    expect(await page.evaluate(() => sessionStorage.getItem('fixture-task-request'))).toBeNull();
    if (action === 'Отмена') {
      const scoped = await page.evaluate(
        () => JSON.parse(sessionStorage.getItem('geometry-authoring')!).bundle,
      );
      expect(scoped.entities[0].fields[key].type).toBe('short_text');
      expect(JSON.stringify(scoped.layouts)).not.toContain(key);
    }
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
