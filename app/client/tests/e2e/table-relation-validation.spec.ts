import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test.use({ viewport: { width: 1920, height: 1000 } });

test('single and many relation controls respond to conditions in the creation draft', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/relation-table.html?formRules`);
  const name = page.locator('[data-field-key="name"] input');
  const links = ['single', 'many'].map((key) => page.locator(`[data-field-key="${key}"]`));
  await name.fill('hidden');
  for (const link of links) await expect(link).toBeHidden();
  await name.fill('locked');
  for (const link of links) {
    await expect(link).toBeVisible();
    await expect(link.locator('button:enabled')).toHaveCount(0);
  }
  const save = page.locator('form button[type=submit]');
  await save.click();
  await expect(page.locator('output')).toHaveText(JSON.stringify({ name: 'locked' }));
  await name.fill('required');
  await save.click();
  for (const link of links) {
    await expect(link.locator('[aria-invalid=true]').first()).toBeVisible();
    await expect(link.getByText('*', { exact: true })).toBeVisible();
  }
  await expect(page.locator('output')).toHaveText(JSON.stringify({ name: 'locked' }));
  await name.fill('optional');
  await save.click();
  await expect(page.locator('output')).toHaveText(
    JSON.stringify({ name: 'optional', single: null, many: [] }),
  );
});

test('filter relations share quick suggestions, the expanded popup and native tags', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/relation-table.html?filters`);
  await page.getByRole('button', { name: /Фильтры/ }).click();
  const filters = page.getByRole('dialog', { name: 'Фильтры', exact: true });
  const [single, many, collection] = await filters.locator('.condition-value').all();
  const singleInput = single!.locator('[data-relation-row] input');
  await singleInput.click();
  const suggestions = page.getByRole('listbox');
  await expect(suggestions).toBeVisible();
  await singleInput.fill('2');
  await expect(suggestions.getByRole('option', { name: 'Связанная запись 2' })).toBeVisible();
  await singleInput.press('ArrowDown');
  await singleInput.press('Enter');
  await expect(singleInput).toHaveValue('Связанная запись 2');

  await single!.getByRole('button', { name: 'Выбрать', exact: true }).click();
  const popup = page.getByRole('dialog', { name: /^Выбрать:/ });
  const list = popup.getByRole('listbox');
  const search = popup.getByRole('searchbox', { name: 'Поиск записей' });
  await expect(search).toBeFocused();
  await expect(page.getByRole('listbox')).toHaveCount(1);
  const [frame, expanded] = await Promise.all([
    single!.locator('[data-relation-row]').boundingBox(),
    popup.boundingBox(),
  ]);
  expect(expanded!.y).toBeGreaterThan(frame!.y + frame!.height);
  expect(expanded!.x).toBeCloseTo(frame!.x, 0);
  await search.fill('3');
  await expect(list.getByRole('option')).toHaveCount(1);
  await search.press('ArrowDown');
  await search.press('Enter');
  await expect(popup).toBeHidden();
  await expect(singleInput).toBeFocused();
  await expect(singleInput).toHaveValue('Связанная запись 3');

  const tags = many!.locator('[data-slot="item"]');
  await expect(tags).toHaveCount(2);
  await expect(many!.getByRole('combobox')).toBeVisible();
  await tags.first().locator('[data-slot="itemDelete"]').click();
  await expect(tags).toHaveCount(1);
  await many!.getByRole('button', { name: 'Выбрать', exact: true }).click();
  await list.getByRole('option', { name: 'Связанная запись 4', exact: true }).click();
  await expect(tags).toHaveCount(2);
  await expect(popup).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(popup).toBeHidden();
  await expect(filters).toBeVisible();
  await expect(many!.getByRole('combobox')).toBeFocused();

  const operand = collection!.locator('[data-relation-row] input');
  await expect(collection!.locator('[data-slot="item"]')).toHaveCount(0);
  await expect(operand).toHaveValue('Связанная запись 2');
  await collection!.getByRole('button', { name: 'Выбрать', exact: true }).click();
  await list.getByRole('option', { name: 'Связанная запись 3', exact: true }).click();
  await expect(operand).toHaveValue('Связанная запись 3');
  await expect(popup).toBeHidden();
  await filters.getByRole('button', { name: 'Применить' }).click();
  expect(JSON.parse((await page.locator('output').textContent())!)).toEqual([
    {
      field: 'single',
      op: 'eq',
      value: { objectKey: 'WorkItem', recordId: '00000000-0000-4000-8000-000000000012' },
    },
    {
      field: 'single',
      op: 'in',
      value: [11, 13].map((id) => ({
        objectKey: 'WorkItem',
        recordId: `00000000-0000-4000-8000-0000000000${id}`,
      })),
    },
    {
      field: 'many',
      op: 'has',
      value: { objectKey: 'WorkItem', recordId: '00000000-0000-4000-8000-000000000012' },
    },
  ]);
});

test('polymorphic relation tags distinguish equal record IDs across targets', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/relation-table.html?filters&polymorphic`);
  await page.getByRole('button', { name: /Фильтры/ }).click();
  const filters = page.getByRole('dialog', { name: 'Фильтры', exact: true });
  const control = filters.locator('[data-relation-row]');
  const tags = control.locator('[data-slot="item"]');
  await expect(tags).toHaveText(['Связанная запись 1', 'Другая запись 1']);
  await control.getByRole('button', { name: 'Выбрать', exact: true }).click();
  const picker = page.getByRole('dialog', { name: /^Выбрать:/ });
  await picker.getByLabel('Объект').click();
  await page.getByRole('option', { name: 'OtherItem', exact: true }).click();
  await picker.getByRole('option', { name: 'Другая запись 2', exact: true }).click();
  await expect(tags).toHaveText(['Связанная запись 1', 'Другая запись 1', 'Другая запись 2']);
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await tags.first().locator('[data-slot="itemDelete"]').click();
  await filters.getByRole('button', { name: 'Применить' }).click();
  expect(JSON.parse((await page.locator('output').textContent())!)).toEqual([
    {
      field: 'single',
      op: 'in',
      value: [10, 11].map((id) => ({
        objectKey: 'OtherItem',
        recordId: `00000000-0000-4000-8000-0000000000${id}`,
      })),
    },
  ]);
});

test('table relation picker precedes unlink and opens without resizing the cell', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=ordinary`);
  const row = page.locator('tr[data-virtual-item]').first();
  const cell = row.locator('[data-column-key="owner"]');
  await expect(cell.getByText('Анна Смирнова', { exact: true })).toBeVisible();
  const before = await cell.boundingBox();
  await cell.locator('.table-value-preview__edit').focus();
  const combobox = cell.getByRole('combobox');
  await expect(combobox).toBeFocused();
  const picker = cell.getByRole('button', { name: 'Выбрать', exact: true });
  await expect(picker).toHaveAttribute('aria-haspopup', 'dialog');
  await expect(picker.locator('xpath=following-sibling::*[1]')).toHaveAttribute(
    'aria-label',
    /Анна Смирнова/,
  );
  expect(
    await picker.evaluate(
      (button) => button.nextElementSibling === button.parentElement?.lastElementChild,
    ),
  ).toBe(true);
  expect(await cell.boundingBox()).toEqual(before);
  await picker.focus();
  await picker.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(
    page.getByRole('dialog').getByRole('option', { name: 'Анна Смирнова', exact: true }),
  ).toBeVisible();
});

test('first relation focus resumes editing after the baseline finishes loading', async ({
  page,
}) => {
  await page.goto(
    `${fixture}/tests/fixtures/table-cell-geometry.html?mode=ordinary&holdOwnerSnapshot`,
  );
  const row = page.locator('tr[data-virtual-item]').first();
  const cell = row.locator('[data-column-key="owner"]');
  const input = cell.locator('input');
  await expect(cell.getByText('Анна Смирнова', { exact: true })).toBeVisible();
  await expect(input).toHaveCount(0);
  await cell.locator('.table-value-preview__edit').click({ position: { x: 190, y: 12 } });
  await expect(page.locator('html')).toHaveAttribute(
    'data-pending-owner-snapshot',
    (await row.getAttribute('data-virtual-item'))!,
  );
  await expect(input).toHaveAttribute('readonly');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Анна Смирнова');
  await page.evaluate(() => window.dispatchEvent(new Event('release-owner-snapshot')));
  await expect(input).not.toHaveAttribute('readonly');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Анна Смирнова');
  await expect(cell.getByRole('button', { name: /Убрать связь/ })).toBeVisible();
});

test('waiting for the relation snapshot does not intercept the picker click', async ({ page }) => {
  await page.goto(
    `${fixture}/tests/fixtures/table-cell-geometry.html?mode=ordinary&holdOwnerSnapshot`,
  );
  const row = page.locator('tr[data-virtual-item]').first();
  const cell = row.locator('[data-column-key="owner"]');
  await cell.locator('.table-value-preview__edit').focus();
  await expect(page.locator('html')).toHaveAttribute(
    'data-pending-owner-snapshot',
    (await row.getAttribute('data-virtual-item'))!,
  );
  const picker = cell.getByRole('button', { name: 'Выбрать', exact: true });
  await picker.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const record = dialog.getByRole('option', { name: 'Анна Смирнова', exact: true });
  await expect(record).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event('release-owner-snapshot')));
  await expect(record).toBeVisible();
});

for (const mode of ['ordinary', 'popup', 'mini']) {
  test(`${mode} relation rejection keeps the edited draft and row bounds with a floating tooltip`, async ({
    page,
  }, info) => {
    await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=${mode}`);
    const rows = page.locator('tr[data-virtual-item]');
    await expect(rows).toHaveCount(2);
    const row = rows.first();
    const cell = row.locator('[data-column-key="owner"]');
    const input = cell.locator('input');
    await expect(cell.getByText('Анна Смирнова', { exact: true })).toBeVisible();
    await expect(input).toHaveCount(0);
    if (mode === 'popup')
      await page
        .getByRole('dialog')
        .evaluate((element) =>
          Promise.all(
            element
              .getAnimations({ subtree: true })
              .map((animation) => animation.finished.catch(() => undefined)),
          ),
        );
    const before = {
      row: await row.boundingBox(),
      next: await rows.nth(1).boundingBox(),
      cell: await cell.boundingBox(),
    };
    await cell.locator('.table-value-preview__edit').focus();
    await expect(input).toBeFocused();
    await expect(input).not.toHaveAttribute('readonly');
    await cell.getByRole('button', { name: /Убрать связь/ }).click();
    await rows
      .nth(1)
      .locator('[data-column-key="code"] .record-control')
      .click({ position: { x: 80, y: 12 } });
    await expect(cell.locator('input')).toHaveAttribute('aria-invalid', 'true');
    await cell.locator('input').focus();
    await expect(cell.locator('input')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('[data-field-error-tooltip]')).toContainText(
      'Нельзя очистить поле ответственного',
    );
    await expect(cell.locator('input')).toHaveValue('');
    expect({
      row: await row.boundingBox(),
      next: await rows.nth(1).boundingBox(),
      cell: await cell.boundingBox(),
    }).toEqual(before);
    expect(
      await page.locator('[data-field-error-tooltip]').evaluate((element) => element.closest('td')),
    ).toBeNull();
    await rows
      .nth(1)
      .locator('[data-column-key="code"] .record-control')
      .click({ position: { x: 80, y: 12 } });
    await cell.locator('input').hover();
    await expect(page.locator('[data-field-error-tooltip]')).toContainText(
      'Нельзя очистить поле ответственного',
    );
    await page.screenshot({ path: info.outputPath(`${mode}-relation-validation.png`) });
    await cell.locator('input').focus();
    await page.keyboard.press('Escape');
    await expect(cell.locator('input')).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Escape');
    await expect(cell.locator('input')).toHaveCount(0);
    await expect(cell.getByText('Анна Смирнова', { exact: true })).toBeVisible();
  });
}
