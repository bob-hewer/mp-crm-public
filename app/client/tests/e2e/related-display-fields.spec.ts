import { devices, expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated Vite record fixture');

for (const width of [1440, 390]) {
  test(`single-related field updates in the table and card at ${width}px`, async ({ browser }) => {
    const page = await browser.newPage(width === 390 ? devices['Pixel 7'] : {});
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=projection`);
    const card = page.locator('[data-projection-card] dl');
    const table =
      width === 1440
        ? page.locator('tbody tr[data-virtual-item] td[data-column-key="owner.name"]').first()
        : page.locator('.record-mobile-item__field').filter({ hasText: 'Контакт.Имя' }).first();
    await expect(card).toContainText('Анна Смирнова');
    await expect(table).toContainText('Анна Смирнова');
    if (width === 1440) {
      const field = table.locator('.record-table-projection');
      const value = field.locator(':scope > *').first();
      const normal = page.locator('.table-title-preview').first();
      for (const property of ['font-family', 'font-size', 'line-height']) {
        await expect(value).toHaveCSS(
          property,
          await normal.evaluate(
            (el, prop) => getComputedStyle(el).getPropertyValue(prop),
            property,
          ),
        );
      }
      const bounds = await field.boundingBox();
      const text = await value.boundingBox();
      expect(Math.abs(text!.y + text!.height / 2 - bounds!.y - bounds!.height / 2)).toBeLessThan(2);
      expect(text!.x - bounds!.x).toBe(5);
    }
    await page.getByRole('button', { name: 'Поля связанных записей' }).click();
    const choice = page.getByRole('checkbox', { name: 'Контакт.Имя', exact: true });
    await expect(choice).toBeChecked();
    await choice.click();
    await expect(card).toHaveCount(0);
    await choice.click();
    await expect(card).toContainText('Контакт.Имя');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Изменить связанную запись' }).click();
    await expect(card).toContainText('Обновлённое имя');
    await expect(table).toContainText('Обновлённое имя');
    expect(errors).toEqual([]);
    await page.close();
  });
}
