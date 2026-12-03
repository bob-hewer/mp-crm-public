import { expect, test, type Locator, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_LAYOUT_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated layout fixture server');
test.use({ viewport: { width: 1920, height: 1400 } });

async function grab(page: Page, source: Locator, target: Locator) {
  await target.hover();
  await source.hover();
  const from = (await source.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 8, from.y + from.height / 2, { steps: 2 });
  await page.mouse.move(to.x + to.width / 2, to.y + Math.min(to.height / 2, 20), { steps: 8 });
}

test('field drag displaces the hovered field, keeps a blank destination and preserves the draft on cancel and drop', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  await page.locator('[data-layout-edit]').click();
  const card = page.locator('[data-layout-card]');
  const row = card.locator('[data-card-row="details-row"]');
  const name = row.locator('.card-row-widget[data-widget-id="name"]');
  const quantity = row.locator('.card-row-widget[data-widget-id="quantity"]');
  await name.getByRole('textbox', { name: 'name', exact: true }).fill('Сохранить мой черновик');
  const canonical = await page.locator('[data-layout-source]').textContent();
  const order = () =>
    row
      .locator('.card-row-widget')
      .evaluateAll((items) => items.map((item) => item.getAttribute('data-widget-id')));
  await grab(page, name.locator('.record-field-heading > :first-child'), quantity);
  await expect.poll(order).toEqual(['quantity', 'name', 'unit']);
  await expect(name).toHaveClass(/card-layout-drag-placeholder/);
  await expect(page.locator('.drag-ghost .record-field-shell')).toHaveCount(1);
  expect(await page.locator('[data-layout-source]').textContent()).toBe(canonical);
  await page.screenshot({ path: info.outputPath('field-swap-preview.png') });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect.poll(order).toEqual(['name', 'quantity', 'unit']);
  expect(await page.locator('[data-layout-source]').textContent()).toBe(canonical);
  await expect(name.getByRole('textbox', { name: 'name', exact: true })).toHaveValue(
    'Сохранить мой черновик',
  );
  await grab(page, name.locator('.record-field-heading > :first-child'), quantity);
  await expect.poll(order).toEqual(['quantity', 'name', 'unit']);
  await page.mouse.up();
  await expect.poll(order).toEqual(['quantity', 'name', 'unit']);
  await expect(page.locator('.drag-ghost')).toHaveCount(0);
  await page.locator('[data-layout-save]').click();
  await expect(page.locator('[data-form-result]')).toContainText('Сохранить мой черновик');
  expect(errors).toEqual([]);
});

test('edit affordances preserve main field and body row spacing', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  const card = page.locator('[data-layout-card]');
  const geometry = () =>
    card.evaluate((root) => {
      const box = (selector: string) => {
        const item = root.querySelector(selector)!.getBoundingClientRect();
        return { x: item.x, y: item.y, width: item.width, height: item.height };
      };
      return {
        owner: box('[data-widget-id="owner"]'),
        tags: box('[data-tags]'),
        row: box('[data-card-row="details-row"]'),
      };
    });
  const before = await geometry();
  await page.locator('[data-layout-edit]').click();
  const after = await geometry();
  expect(after.owner).toEqual(before.owner);
  expect(after.tags).toEqual(before.tags);
  expect(after.row.height).toBe(before.row.height);
  await expect(card.getByRole('textbox', { name: 'Название секции', exact: true })).toHaveCount(0);
});

test('rows, sections and tabs use live swap previews and keep the same content after drop', async ({
  page,
}, info) => {
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  await page.locator('[data-layout-edit]').click();
  const card = page.locator('[data-layout-card]');
  const details = card.locator('[data-card-section="details"]');
  const row = details.locator('[data-card-row="details-row"]');
  const empty = details.locator('[data-card-row="empty-row"]');
  await grab(page, empty.getByRole('button', { name: 'Переместить строку 2', exact: true }), row);
  await expect(details.locator('[data-card-row]').first()).toHaveAttribute(
    'data-card-row',
    'empty-row',
  );
  await expect(empty).toHaveClass(/card-layout-drag-placeholder/);
  await page.mouse.up();
  await expect(details.getByRole('textbox', { name: 'name', exact: true })).toHaveValue(
    'Разработка сайта',
  );
  const collections = card.locator('[data-card-section="collections"]');
  await grab(
    page,
    details.getByRole('button', { name: 'Переместить секцию Поля', exact: true }),
    collections.locator('.card-layout-v5__section-heading'),
  );
  await expect(card.locator('[data-card-section]').first()).toHaveAttribute(
    'data-card-section',
    'collections',
  );
  await expect(details).toHaveClass(/card-layout-drag-placeholder/);
  await page.mouse.up();
  const firstTab = card.locator('[data-card-tab="main-tab"]');
  const secondTab = card.locator('[data-card-tab="second-tab"]');
  await grab(page, firstTab.getByRole('tab'), secondTab);
  await expect(card.locator('[data-card-tab]').first()).toHaveAttribute(
    'data-card-tab',
    'second-tab',
  );
  await expect(firstTab).toHaveClass(/card-layout-drag-placeholder/);
  await page.mouse.up();
  await expect(card.getByRole('tab', { name: 'Основное', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(card.locator('[data-service-sections]')).toHaveText('history');
  await expect(details.locator('[data-card-row]').first()).toHaveAttribute(
    'data-card-row',
    'empty-row',
  );
  await page.screenshot({ path: info.outputPath('rows-sections-tabs-reordered.png') });
});

test('main and grouped field swaps retain drafts and double click only configures non-input areas', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  await page.locator('[data-layout-edit]').click();
  const card = page.locator('[data-layout-card]');
  const owner = card.locator('[data-widget-id="owner"]');
  const name = card.locator('.card-row-widget[data-widget-id="name"]');
  const nameInput = name.getByRole('textbox', { name: 'name', exact: true });
  await nameInput.fill('Черновик после переноса');
  await nameInput.dblclick();
  await expect(page.locator('[data-configured-field]')).toHaveText('');
  await name.locator('.record-field-heading > :first-child').dblclick();
  await expect(
    page.getByRole('dialog', { name: 'Редактировать поле: name', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await grab(page, owner.locator('.record-field-heading > :first-child'), name);
  await page.mouse.up();
  const movedName = card.locator('.card-layout-v5__main [data-widget-id="name"]');
  await expect(movedName.getByRole('textbox', { name: 'name', exact: true })).toHaveValue(
    'Черновик после переноса',
  );
  await expect(
    card.locator('[data-card-row="details-row"] [data-widget-id="owner"]'),
  ).toBeVisible();
  await page.locator('[data-layout-variant]').click();
  const group = card.locator('.card-row-widget[data-widget-id="group"]');
  const first = group.locator('[data-field-drop-id="line0"]');
  const second = group.locator('[data-field-drop-id="line1"]');
  await first.getByRole('textbox', { name: 'line0', exact: true }).fill('Внутри группы');
  await grab(page, first.locator('.record-field-heading > :first-child'), second);
  await expect(group.locator('[data-field-drop-id]').first()).toHaveAttribute(
    'data-field-drop-id',
    'line1',
  );
  await page.mouse.up();
  await expect(first.getByRole('textbox', { name: 'line0', exact: true })).toHaveValue(
    'Внутри группы',
  );
  await first.locator('.record-field-heading > :first-child').dblclick();
  await expect(
    page.getByRole('dialog', { name: 'Редактировать поле: line0', exact: true }),
  ).toBeVisible();
});

test('a generated Main tab stays localized and the empty legacy container is not shown as a section', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-layout.html`);
  await page.locator('[data-layout-empty]').click();
  const card = page.locator('[data-layout-card]');
  await expect(card.getByRole('tab', { name: 'Основное', exact: true })).toBeVisible();
  await expect(card.locator('[data-card-section]:visible')).toHaveCount(0);
  await page.locator('[data-layout-edit]').click();
  await expect(card.locator('[data-card-section]:visible')).toHaveCount(0);
  await card.getByRole('button', { name: 'Добавить секцию', exact: true }).click();
  await expect(card.locator('[data-card-section]:visible')).toHaveCount(1);
  await expect(card.locator('[data-card-row]:visible')).toHaveCount(1);
  await page.locator('[data-layout-edit]').click();
  await expect(card.locator('[data-card-row]:visible')).toHaveCount(0);
});
