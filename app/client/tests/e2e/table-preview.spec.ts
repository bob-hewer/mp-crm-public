import { test, expect } from '@playwright/test';
const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test('table values fit their clipped previews at every density without shrinking card controls', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-preview.html`);
  for (const [density, height] of Object.entries({ small: 36, medium: 52, large: 100 })) {
    const cells = page.locator(
      `.record-table[data-row-height="${density}"] td:is([data-example="amount"], [data-example="start"])`,
    );
    await expect(cells).toHaveCount(2);
    await expect(cells.locator('input, .inline-field-editor')).toHaveCount(0);
    for (const value of await cells.locator('.table-value-preview__text').all()) {
      await expect(value).toHaveCSS('height', height + 'px');
      await expect(value).not.toBeEmpty();
      const geometry = await value.evaluate((element) => {
        const input = element.getBoundingClientRect();
        const preview = element.closest('.record-table-cell')!.getBoundingClientRect();
        const cell = element.closest('td')!.getBoundingClientRect();
        return {
          clipped: input.top < preview.top || input.bottom > preview.bottom,
          center: Math.abs(input.top + input.height / 2 - cell.top - cell.height / 2),
        };
      });
      expect(geometry.clipped).toBe(false);
      expect(geometry.center).toBeLessThanOrEqual(1);
    }
  }
  await expect(page.locator('#card-control input')).toHaveCSS('height', '28px');
});

test('all scalar table values and boolean modes stay centered and unclipped', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/table-preview.html`);
  await expect(page.locator('td[data-example]')).toHaveCount(66);
  await expect(page.locator('td[data-example] .inline-field-editor')).toHaveCount(0);
  const results = await page.locator('td[data-example]').evaluateAll((cells) =>
    cells.map((cell) => {
      const preview = cell.querySelector('.record-table-cell')!.getBoundingClientRect();
      const control = cell
        .querySelector('.table-value-preview__text, [data-collection-row], .array-editor__row')!
        .getBoundingClientRect();
      const row = cell.getBoundingClientRect();
      return {
        key: cell.getAttribute('data-example'),
        clipped: control.top < preview.top - 1 || control.bottom > preview.bottom + 1,
        delta: Math.abs(control.top + control.height / 2 - row.top - row.height / 2),
      };
    }),
  );
  for (const result of results) {
    expect(result.clipped, result.key!).toBe(false);
    expect(result.delta, result.key!).toBeLessThanOrEqual(1);
  }
});
