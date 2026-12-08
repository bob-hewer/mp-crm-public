import { test, expect } from '@playwright/test';
const fixture = process.env['MP_CRM_ROLE_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test('role matrices share widths, supported actions, scopes and colors', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${fixture}/tests/fixtures/role-policy.html`);
  const tables = page.locator('.permission-matrix table');
  await expect(tables).toHaveCount(2);
  const widths = await tables.evaluateAll((elements) =>
    elements.map((table) =>
      Array.from(table.querySelectorAll('th')).map((cell) => cell.getBoundingClientRect().width),
    ),
  );
  expect(widths[0]).toEqual(widths[1]!.slice(0, 5));
  await expect(tables.first().locator('th').nth(1)).toHaveText('Просмотр');
  const cells = tables.nth(1).locator('tbody tr').first().locator('td');
  const expectedLabels = ['Запрещено', 'Свои', 'Группа', 'Разрешено'];
  const colors = [];
  for (let index = 0; index < 4; index++) {
    const span = cells.nth(index + 1).locator('span');
    await expect(span).toHaveText(expectedLabels[index]!);
    colors.push(await span.evaluate((element) => getComputedStyle(element).color));
  }
  expect(new Set(colors).size).toBe(4);
  expect(colors[1]).toBe('rgb(0, 0, 0)');
  await page.getByRole('button', { name: 'Изменить', exact: true }).click();
  await expect(tables.first().locator('tbody tr').first().getByRole('combobox')).toHaveCount(2);
  await expect(tables.first().locator('tbody tr').nth(1).getByRole('combobox')).toHaveCount(1);
  await expect(tables.first().locator('tbody tr').nth(2).getByRole('combobox')).toHaveCount(0);
  const create = cells.nth(2).getByRole('combobox');
  await expect(create).toHaveCSS('width', '320px');
  await expect(create.locator('[data-slot="value"]')).toHaveCSS('color', colors[0]!);
  await create.click();
  const options = page.getByRole('option');
  await expect(page.getByRole('listbox')).toHaveCSS('width', '320px');
  await expect(options).toHaveText(['Запрещено']);
  await page.keyboard.press('Escape');
  const read = cells.nth(1).getByRole('combobox');
  await read.click();
  await expect(options).toHaveText(expectedLabels);
  for (let index = 0; index < 4; index++) {
    await expect(options.nth(index).locator('[data-slot="itemLabel"] span')).toHaveCSS(
      'color',
      colors[index]!,
    );
  }
  await options.nth(1).click();
  await create.click();
  await expect(options).toHaveText(expectedLabels.slice(0, 2));
  await page.keyboard.press('Escape');
  await read.click();
  await options.nth(2).click();
  await create.click();
  await expect(options).toHaveText(expectedLabels.slice(0, 3));
  await options.nth(2).click();
  await expect(create.locator('[data-slot="value"]')).toHaveCSS('color', colors[2]!);
  await read.click();
  await options.nth(3).click();
  await create.click();
  await expect(options).toHaveText(expectedLabels);
  await page.keyboard.press('Escape');
  await tables.nth(1).getByRole('button').first().click();
  const field = tables.nth(1).locator('tbody tr').nth(1);
  await expect(field.getByRole('combobox')).toHaveCount(2);
  await field.locator('td').nth(1).getByRole('combobox').click();
  await options.getByText('Запрещено', { exact: true }).click();
  await field.locator('td').nth(3).getByRole('combobox').click();
  await expect(options).toHaveText(['Запрещено']);
  await page.keyboard.press('Escape');
  await read.click();
  await options.getByText('Свои', { exact: true }).click();
  await expect(create).toHaveText('Свои');
  await page.screenshot({ path: 'client/.reports/role-policy.png', fullPage: true });
});
