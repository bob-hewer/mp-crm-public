import { expect, test, type Locator, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');

async function columnOrder(table: Locator, section: 'thead' | 'tbody') {
  return table
    .locator(`${section} [data-column-key]`)
    .evaluateAll((cells) => cells.map((cell) => (cell as HTMLElement).dataset.columnKey));
}

async function dragGeometry(table: Locator, key: string) {
  return table.evaluate((element, columnKey) => {
    const header = element.querySelector<HTMLElement>(`th[data-column-key="${columnKey}"]`)!;
    const value = element.querySelector<HTMLElement>(`td[data-column-key="${columnKey}"]`)!;
    const box = header.getBoundingClientRect();
    const transform = new DOMMatrixReadOnly(getComputedStyle(header).transform).m41;
    return {
      left: box.left,
      width: box.width,
      slotLeft: box.left - transform,
      bodyLeft: value.getBoundingClientRect().left,
      bodyWidth: value.getBoundingClientRect().width,
      placeholders: element.querySelectorAll('col.table-column-placeholder').length,
    };
  }, key);
}

async function openTable(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const table = page.locator('.record-table:visible');
  await expect(table.locator('th[data-column-key]')).toHaveCount(2);
  await expect(table.locator('td[data-column-key]')).toHaveCount(2);
  await page.evaluate(() => document.fonts.ready);
  return table;
}

test('first and last columns keep a real insertion gap and do not cycle while their neighbours animate', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/**', async (route) => {
    errors.push(`Unexpected fixture request: ${new URL(route.request().url()).pathname}`);
    await route.abort();
  });
  const table = await openTable(page);
  const initial = await columnOrder(table, 'thead');
  const first = table.locator('th[data-column-key]').first();
  const last = table.locator('th[data-column-key]').last();
  const start = (await first.boundingBox())!;
  const target = (await last.boundingBox())!;
  const key = initial[0]!;
  const other = initial[1]!;
  const pointerY = start.y + start.height / 2;
  const destination = target.x + target.width / 2 + 18;
  await page.mouse.move(start.x + start.width / 2, pointerY);
  await page.mouse.down();
  await page.mouse.move(destination, pointerY, { steps: 8 });
  await expect.poll(() => columnOrder(table, 'thead')).toEqual([other, key]);
  await expect.poll(() => columnOrder(table, 'tbody')).toEqual([other, key]);
  const moving = await dragGeometry(table, key);
  expect(moving.placeholders).toBe(1);
  expect(Math.abs(moving.left - (destination - start.width / 2))).toBeLessThan(1);
  expect(Math.abs(moving.bodyLeft - moving.left)).toBeLessThan(1);
  expect(Math.abs(moving.width - start.width)).toBeLessThan(1);
  expect(Math.abs(moving.bodyWidth - moving.width)).toBeLessThan(1);
  expect(Math.abs(moving.slotLeft - (start.x + target.width))).toBeLessThan(1);
  // The neighbour's centre moves to the left during insertion. A nearly still
  // pointer must keep the source at the last slot, including tiny reverse motion.
  for (const delta of [2, 1, 0, 1, 0]) {
    await page.mouse.move(destination + delta, pointerY);
    await expect.poll(() => columnOrder(table, 'thead')).toEqual([other, key]);
  }
  await page.mouse.up();
  await expect(table.locator('.table-column-dragging')).toHaveCount(0);
  await expect.poll(() => columnOrder(table, 'thead')).toEqual([other, key]);
  await expect.poll(() => columnOrder(table, 'tbody')).toEqual([other, key]);
  await expect
    .poll(async () => {
      const settled = await dragGeometry(table, key);
      return Math.abs(settled.slotLeft - settled.left);
    })
    .toBeLessThan(0.5);

  // Move the now-last column back to the first edge, then cancel the gesture.
  const reverseStart = (await table.locator(`th[data-column-key="${key}"]`).boundingBox())!;
  const reverseTarget = (await table.locator(`th[data-column-key="${other}"]`).boundingBox())!;
  const reverseX = reverseTarget.x + reverseTarget.width / 2 - 18;
  await page.mouse.move(reverseStart.x + reverseStart.width / 2, pointerY);
  await page.mouse.down();
  await page.mouse.move(reverseX, pointerY, { steps: 8 });
  await expect.poll(() => columnOrder(table, 'thead')).toEqual(initial);
  await expect.poll(() => columnOrder(table, 'tbody')).toEqual(initial);
  for (const delta of [-2, -1, 0, -1, 0]) {
    await page.mouse.move(reverseX + delta, pointerY);
    await expect.poll(() => columnOrder(table, 'thead')).toEqual(initial);
  }
  await page.evaluate(() =>
    document.body.dispatchEvent(
      new PointerEvent('pointercancel', { bubbles: true, pointerId: 1, pointerType: 'mouse' }),
    ),
  );
  await page.mouse.up();
  await expect(table.locator('.table-column-dragging')).toHaveCount(0);
  await expect.poll(() => columnOrder(table, 'thead')).toEqual([other, key]);
  await expect.poll(() => columnOrder(table, 'tbody')).toEqual([other, key]);

  await page.getByRole('button', { name: 'Настройки представления', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Заблокировать столбцы', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(table.locator('.table-column-resize')).toHaveCount(0);
  const locked = (await table.locator('th[data-column-key]').first().boundingBox())!;
  await page.mouse.move(locked.x + locked.width / 2, pointerY);
  await page.mouse.down();
  await page.mouse.move(locked.x + locked.width + 100, pointerY, { steps: 6 });
  await expect(table.locator('.table-column-dragging')).toHaveCount(0);
  await page.mouse.up();
  await expect.poll(() => columnOrder(table, 'thead')).toEqual([other, key]);

  expect(errors).toEqual([]);
});

test('a held column crosses the displaced neighbour at its current midpoint', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const table = await openTable(page);
  const initial = await columnOrder(table, 'thead');
  const [key, other] = initial as [string, string];
  const header = (column: string) => table.locator(`th[data-column-key="${column}"]`);
  const source = (await header(key).boundingBox())!;
  const neighbour = (await header(other).boundingBox())!;
  const y = source.y + source.height / 2;
  await page.mouse.move(source.x + source.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(neighbour.x + neighbour.width * 0.75, y);
  await expect.poll(() => columnOrder(table, 'thead')).toEqual([other, key]);

  const displaced = (await header(other).boundingBox())!;
  expect(displaced.x).toBeLessThan(neighbour.x);
  await page.mouse.move(displaced.x + displaced.width * 0.75, y);
  expect(await columnOrder(table, 'thead')).toEqual([other, key]);
  expect(await columnOrder(table, 'tbody')).toEqual([other, key]);
  await page.mouse.move(displaced.x + displaced.width * 0.25, y);
  await expect.poll(() => columnOrder(table, 'thead')).toEqual(initial);
  await expect.poll(() => columnOrder(table, 'tbody')).toEqual(initial);
  await page.mouse.up();
  await expect(table.locator('.table-column-dragging')).toHaveCount(0);
  expect(await columnOrder(table, 'thead')).toEqual(initial);
});
