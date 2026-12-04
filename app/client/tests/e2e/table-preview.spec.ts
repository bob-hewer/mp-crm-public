import { test, expect } from '@playwright/test';
const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test('table read controls fit their clipped previews at every density without shrinking card controls', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-preview.html`);
  for (const [density, height] of Object.entries({ small: 36, medium: 52, large: 100 })) {
    const inputs = page.locator(
      `.record-table[data-row-height="${density}"] td:is([data-example="amount"], [data-example="start"]) input[readonly]`,
    );
    await expect(inputs).toHaveCount(2);
    for (const input of await inputs.all()) {
      await expect(input).toHaveCSS('height', height + 'px');
      const geometry = await input.evaluate((element) => {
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
  await expect(page.locator('#card-control input')).toHaveCSS('height', '32px');
});

test('all scalar table controls and boolean modes stay centered and unclipped', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-preview.html`);
  await expect(page.locator('td[data-example]')).toHaveCount(66);
  const results = await page.locator('td[data-example]').evaluateAll((cells) =>
    cells.map((cell) => {
      const preview = cell.querySelector('.record-table-cell')!.getBoundingClientRect();
      const control = cell
        .querySelector(
          '[role="checkbox"], [role="switch"], .option-pill, .array-editor__row, input[readonly], textarea[readonly]',
        )!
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
