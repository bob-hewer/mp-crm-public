import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test.use({ viewport: { width: 1920, height: 1000 } });

test('filter relation pickers open an anchored list and multi values have removable chips', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/relation-table.html?filters`);
  await page.getByRole('button', { name: /Фильтры/ }).click();
  const filters = page.getByRole('dialog', { name: 'Фильтры', exact: true });
  const [single, many, collection] = await filters.locator('.condition-value').all();
  const chooseSingle = single!.getByRole('button', { name: 'Выбрать', exact: true });
  await chooseSingle.click();
  const list = page.getByRole('listbox');
  const search = page.getByRole('combobox', { name: 'Поиск записей' });
  await expect(search).toBeFocused();
  const [frame, options] = await Promise.all([
    single!.locator('.field-segments').boundingBox(),
    list.boundingBox(),
  ]);
  expect(options!.y).toBeGreaterThan(frame!.y + frame!.height);
  expect(options!.width).toBeLessThanOrEqual(frame!.width);
  await search.fill('3');
  await expect(list.getByRole('option')).toHaveCount(1);
  await search.press('ArrowDown');
  await search.press('Enter');
  await expect(list).toBeHidden();
  await expect(chooseSingle).toBeFocused();
  await expect(single!.getByText('Связанная запись 3', { exact: true })).toBeVisible();

  const tags = many!.locator('.relation-token');
  const chooseMany = many!.getByRole('button', { name: 'Выбрать', exact: true });
  await expect(tags).toHaveCount(2);
  await expect(tags.first()).toHaveAttribute('data-slot', 'base');
  await expect(many!.locator('input')).toHaveCount(0);
  await tags
    .first()
    .getByRole('button', { name: /Связанная запись 1/ })
    .click();
  await expect(tags).toHaveCount(1);
  await chooseMany.click();
  await list.getByRole('option', { name: 'Связанная запись 4', exact: true }).click();
  await expect(tags).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(list).toBeHidden();
  await expect(filters).toBeVisible();
  await expect(chooseMany).toBeFocused();

  const collectionTag = collection!.locator('.relation-token');
  await expect(collectionTag).toHaveCount(1);
  await expect(collection!.locator('input')).toHaveCount(0);
  await collectionTag.getByRole('button', { name: /Связанная запись 2/ }).click();
  await expect(collectionTag).toHaveCount(0);
  await collection!.getByRole('button', { name: 'Выбрать', exact: true }).click();
  await list.getByRole('option', { name: 'Связанная запись 3', exact: true }).click();
  await expect(collectionTag.getByText('Связанная запись 3', { exact: true })).toBeVisible();
  await expect(list).toBeHidden();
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

test('table relation picker is the last segment and opens without resizing the cell', async ({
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
  await expect(picker.locator('.tabler-icon-list-search')).toBeVisible();
  expect(await picker.evaluate((button) => button === button.parentElement?.lastElementChild)).toBe(
    true,
  );
  expect(await cell.boundingBox()).toEqual(before);
  await picker.focus();
  await picker.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(
    page.getByRole('dialog').getByRole('button', { name: 'Анна Смирнова', exact: true }),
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
  await expect(cell.locator('[data-clear-value]')).toBeVisible();
  await expect(cell.locator('a')).toHaveCount(0);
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
  const record = dialog.getByRole('button', { name: 'Анна Смирнова', exact: true });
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
    await cell.locator('[data-clear-value]').click();
    await rows
      .nth(1)
      .locator('[data-column-key="code"] .record-control')
      .click({ position: { x: 80, y: 12 } });
    await expect(cell.locator('input')).toHaveAttribute('aria-invalid', 'true');
    await cell.locator('input').focus();
    await expect(cell.locator('input')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('[data-field-error-tooltip]')).toContainText(
      'Проверьте введённые значения и повторите попытку.',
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
      'Проверьте введённые значения и повторите попытку.',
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
