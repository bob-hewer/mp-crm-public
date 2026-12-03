import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the Vite record fixture');

for (const mode of ['export', 'table']) {
  for (const [width, count] of [
    [1280, 3],
    [800, 3],
    [700, 2],
    [390, 1],
  ] as const) {
    test(mode + ' field sections at ' + width + 'px', async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(fixture + '/tests/fixtures/record-exchange.html?groups&' + mode);
      if (mode === 'table') {
        await page.getByRole('button', { name: 'Настройки представления' }).click();
        await page.getByText('Отображаемые поля', { exact: true }).click();
      }
      const dialog = page.getByRole('dialog');
      const current = dialog.locator('section').first();
      const producer = dialog
        .locator('section')
        .filter({ has: page.getByRole('button', { name: 'Продюсер' }) });
      const editor = dialog
        .locator('section')
        .filter({ has: page.getByRole('button', { name: 'Редактор' }) });
      await expect(current.getByRole('button')).toHaveAttribute('aria-expanded', 'true');
      const grid = current.locator('div.grid');
      expect(
        await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length),
      ).toBe(count);
      if (width >= 700) {
        expect(
          await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ')),
        ).toEqual(Array(count).fill('220px'));
      }
      await expect(producer.getByRole('button')).toHaveAttribute('aria-expanded', 'true');
      await expect(editor.getByRole('checkbox')).toHaveCount(0);
      const all = producer.getByRole('checkbox').first();
      await expect(all).toHaveAttribute('aria-checked', 'mixed');
      await all.click();
      await expect(all).toBeChecked();
      await expect(producer.getByRole('checkbox', { name: 'Телефон', exact: true })).toBeChecked();
      await all.click();
      await expect(all).not.toBeChecked();
      await editor.getByRole('button').click();
      await editor.getByRole('checkbox', { name: 'Имя', exact: true }).check();
      expect(
        await dialog.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth + 1 &&
            el.getBoundingClientRect().width <= window.innerWidth,
        ),
      ).toBe(true);
      if (mode === 'table') {
        await expect(page.locator('output')).toHaveText('["name","editor.name"]');
      } else {
        const encoding = dialog.getByRole('combobox').last();
        await encoding.click();
        await page.getByRole('option', { name: 'Windows-1251' }).click();
        const value = encoding.getByText('Windows-1251');
        expect(await value.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await dialog.getByRole('button', { name: 'Экспортировать' }).click();
        await expect(page.locator('output')).toContainText('"fields":["name","editor.name"]');
      }
    });
  }
}
