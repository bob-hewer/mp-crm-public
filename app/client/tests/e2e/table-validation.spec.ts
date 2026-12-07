import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test.use({ viewport: { width: 1200, height: 1000 } });

for (const popup of [false, true]) {
  test(`${popup ? 'popup' : 'ordinary'} table keeps rejected drafts and errors visible at every density`, async ({
    page,
  }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${fixture}/tests/fixtures/table-validation.html${popup ? '?popup' : ''}`);
    const rows = page.locator('tr[data-virtual-item]');
    await expect(rows).toHaveCount(2);
    if (popup)
      await page.getByRole('dialog').evaluate(async (dialog) => {
        await Promise.all(dialog.getAnimations().map((animation) => animation.finished));
      });
    const edited = rows.first();
    const untouched = rows.last();
    const field = edited.locator('[data-column-key="email"]');
    for (const density of ['small', 'medium', 'large']) {
      await page.getByRole('combobox', { name: 'Высота строки' }).selectOption(density);
      await expect(page.locator('.record-table')).toHaveAttribute('data-row-height', density);
      const originalHeight = await edited.evaluate((row) => row.getBoundingClientRect().height);
      const untouchedHeight = await untouched.evaluate((row) => row.getBoundingClientRect().height);
      await field.locator('.record-control').click({ position: { x: 200, y: 12 } });
      await field.locator('input').fill('taken@example.com');
      await field.locator('input').press('Enter');
      const error = field.locator('[data-field-error]');
      await expect(error).toHaveText('Проверьте введённые значения и повторите попытку.');
      await expect(error).toBeVisible();
      const geometry = await error.evaluate((element) => {
        const message = element.getBoundingClientRect();
        const body = element.closest('.table-record-field__body')!.getBoundingClientRect();
        const cell = element.closest('td')!.getBoundingClientRect();
        return {
          message: { top: message.top, bottom: message.bottom },
          body: { top: body.top, bottom: body.bottom },
          cell: { top: cell.top, bottom: cell.bottom },
        };
      });
      expect(geometry.message.top).toBeGreaterThanOrEqual(geometry.body.top);
      expect(geometry.message.bottom).toBeLessThanOrEqual(geometry.body.bottom + 1);
      expect(geometry.message.bottom).toBeLessThanOrEqual(geometry.cell.bottom + 1);
      expect(await edited.evaluate((row) => row.getBoundingClientRect().height)).toBe(
        originalHeight,
      );
      expect(await untouched.evaluate((row) => row.getBoundingClientRect().height)).toBe(
        untouchedHeight,
      );
      await page.getByRole('heading', { name: 'Редактирование таблицы' }).click();
      await expect(field.locator('input')).toHaveValue('taken@example.com');
      await expect(error).toBeVisible();
      if (density === 'small')
        await page.screenshot({ path: info.outputPath('table-inline-error.png'), fullPage: true });
      await field.locator('input').fill(`saved-${density}@example.com`);
      await field.locator('input').press('Enter');
      await expect(page.locator('[data-saved-email]')).toHaveText(`saved-${density}@example.com`);
      await expect(error).toHaveCount(0);
      await expect
        .poll(() => edited.evaluate((row) => row.getBoundingClientRect().height))
        .toBe(originalHeight);
      await expect(page.locator('[data-notifications]')).toHaveText('0');
    }
    expect(errors).toEqual([]);
  });
}

test('scrolling a long table keeps the active inline editor and its unsaved text', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-validation.html?rows=60`);
  const viewport = page.locator('.record-table-content');
  const mounted = viewport.locator('tr[data-virtual-item]');
  await expect(viewport.locator('tbody tr')).toHaveCount(60);
  await expect.poll(() => mounted.count()).toBeGreaterThan(8);
  expect(await mounted.count()).toBeLessThan(20);

  const first = mounted.first();
  const field = first.locator('[data-column-key="email"]');
  const editor = field.locator('input');
  await field.locator('.record-control').click({ position: { x: 200, y: 12 } });
  await editor.fill('keep-this-draft@example.com');
  await expect(editor).toBeFocused();
  const initialHeight = await viewport.evaluate((element) => element.scrollHeight);
  await viewport.evaluate((element) => (element.scrollTop = 900));

  await expect(mounted.getByText('Запись 30', { exact: true })).toBeVisible();
  expect(await mounted.count()).toBeLessThan(20);
  expect(await viewport.evaluate((element) => element.scrollTop)).toBe(900);
  expect(await viewport.evaluate((element) => element.scrollHeight)).toBe(initialHeight);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('keep-this-draft@example.com');

  await viewport.evaluate((element) => (element.scrollTop = 0));
  await editor.press('Enter');
  await expect(page.locator('[data-saved-email]')).toHaveText('keep-this-draft@example.com');

  await page.getByRole('combobox', { name: 'Высота строки' }).selectOption('medium');
  await expect
    .poll(() =>
      viewport
        .locator('.record-table-placeholder')
        .last()
        .evaluate((row) => row.getBoundingClientRect().height),
    )
    .toBe(52);
});

test('table shows committed values before mounting an editor and returns to preview after saving', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-validation.html`);
  const rows = page.locator('tr[data-virtual-item]');
  await expect(rows).toHaveCount(2);
  const first = rows.first().locator('[data-column-key="email"]');
  const second = rows.last().locator('[data-column-key="email"]');
  await expect(rows.locator('.inline-field-editor')).toHaveCount(0);
  await expect(first.getByText('saved1@example.com', { exact: true })).toBeVisible();
  await expect(second.getByText('saved2@example.com', { exact: true })).toBeVisible();

  await first.locator('.record-control').click({ position: { x: 200, y: 12 } });
  const input = first.locator('input');
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('saved-lazily@example.com');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('saved-lazily@example.com');
  await expect(rows.locator('.inline-field-editor')).toHaveCount(1);
  await input.press('Enter');
  await expect(first.getByText('saved-lazily@example.com', { exact: true })).toBeVisible();
  await expect(rows.locator('.inline-field-editor')).toHaveCount(0);

  await rows.first().getByRole('button', { name: 'Запись 1' }).focus();
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('saved-lazily@example.com');
  await input.press('Escape');
  await expect(rows.locator('.inline-field-editor')).toHaveCount(0);
  await expect(first.getByRole('button', { name: 'email', exact: true })).toBeFocused();
  await expect(second.getByText('saved2@example.com', { exact: true })).toBeVisible();
});
