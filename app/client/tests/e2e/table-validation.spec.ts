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
      expect(await edited.evaluate((row) => row.getBoundingClientRect().height)).toBeGreaterThan(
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
