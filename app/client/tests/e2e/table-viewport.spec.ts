import { expect, test, type Locator, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

async function openTable(page: Page, rows: number) {
  await page.setViewportSize({ width: 1440, height: 700 });
  await page.goto(
    `${fixture}/tests/fixtures/workspace-continuity.html?tableRows=${rows}&viewportWidths`,
  );
  const table = page.locator('.record-table:visible');
  await expect(table.locator('tbody tr')).not.toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  // Exercise the record-list's real viewport shell rather than an artificial table height.
  await page.evaluate(() => {
    const list = document.querySelector('.object-list-page')!;
    const shell = document.createElement('section');
    shell.className = 'app-main';
    shell.innerHTML =
      '<header class="app-header">Table viewport</header><div class="app-body"><main class="app-content"><div></div></main></div>';
    shell.querySelector('.app-content > div')!.append(list);
    document.body.replaceChildren(shell);
  });
  // The fixture supplies persisted widths. Scroll tests must not depend
  // on a separate asynchronous resize gesture.
  await page.setViewportSize({ width: 900, height: 700 });
  await expect
    .poll(() =>
      table
        .locator('th[data-column-key="name"]')
        .evaluate((element) => Math.round(element.getBoundingClientRect().width)),
    )
    .toBe(1100);
  return {
    table,
    content: table.locator('.record-table-content'),
    horizontal: table.getByRole('region', { name: 'Прокрутка таблицы по горизонтали' }),
    vertical: table.getByRole('region', { name: 'Прокрутка таблицы по вертикали' }),
    pagination: page.locator('.records-table-content > .pagination-bar'),
  };
}

async function position(content: Locator) {
  return content.evaluate((element) => ({ left: element.scrollLeft, top: element.scrollTop }));
}

async function noGutter(content: Locator) {
  expect(
    await content.evaluate((element) => ({
      horizontal:
        element instanceof HTMLElement ? element.offsetHeight - element.clientHeight : NaN,
      vertical: element instanceof HTMLElement ? element.offsetWidth - element.clientWidth : NaN,
    })),
  ).toEqual({ horizontal: 0, vertical: 0 });
}

test('long table keeps pagination visible and synchronizes native overlay tracks without a gutter or axis latch', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/**', async (route) => {
    errors.push(`Unexpected fixture request: ${new URL(route.request().url()).pathname}`);
    await route.abort();
  });
  const { table, content, horizontal, vertical, pagination } = await openTable(page, 100);
  expect(await table.locator('tbody tr').count()).toBeGreaterThan(10);
  await expect(horizontal).toBeVisible();
  await expect(vertical).toBeVisible();
  await expect(pagination).toBeVisible();
  expect(
    await content.evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBeGreaterThan(160);
  expect(
    (await pagination.boundingBox())!.y + (await pagination.boundingBox())!.height,
  ).toBeLessThanOrEqual(700);
  await noGutter(content);
  await expect(
    table.locator('th[data-column-key]').last().locator('.table-column-resize'),
  ).toHaveCount(1);
  await expect(table.locator('td[data-column-key]').last()).toHaveCSS('padding-right', '0px');
  const bounds = await content.boundingBox();
  const horizontalBounds = (await horizontal.boundingBox())!;
  const verticalBounds = (await vertical.boundingBox())!;
  expect(
    Math.abs(horizontalBounds.y + horizontalBounds.height - (bounds!.y + bounds!.height)),
  ).toBeLessThan(0.5);
  expect(
    Math.abs(verticalBounds.x + verticalBounds.width - (bounds!.x + bounds!.width)),
  ).toBeLessThan(0.5);

  // Native thumb input operates the strips themselves and updates the main content.
  await content.evaluate((element) => {
    element.scrollLeft = 0;
    element.scrollTop = 0;
  });
  await expect.poll(() => horizontal.evaluate((element) => element.scrollLeft)).toBe(0);
  const thumbWidth = await horizontal.evaluate(
    (element) => (element.clientWidth * element.clientWidth) / element.scrollWidth,
  );
  await page.mouse.move(
    horizontalBounds.x + thumbWidth / 2,
    horizontalBounds.y + horizontalBounds.height - 3,
  );
  await page.mouse.down();
  await page.mouse.move(
    horizontalBounds.x + thumbWidth / 2 + 40,
    horizontalBounds.y + horizontalBounds.height - 3,
    { steps: 4 },
  );
  await page.mouse.up();
  await expect.poll(async () => (await position(content)).left).toBeGreaterThan(0);
  const thumbHeight = await vertical.evaluate(
    (element) => (element.clientHeight * element.clientHeight) / element.scrollHeight,
  );
  await page.mouse.move(
    verticalBounds.x + verticalBounds.width - 3,
    verticalBounds.y + thumbHeight / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    verticalBounds.x + verticalBounds.width - 3,
    verticalBounds.y + thumbHeight / 2 + 40,
    { steps: 4 },
  );
  await page.mouse.up();
  await expect.poll(async () => (await position(content)).top).toBeGreaterThan(0);

  await horizontal.evaluate((element) => (element.scrollLeft = 80));
  await vertical.evaluate((element) => (element.scrollTop = 100));
  await expect.poll(() => position(content)).toEqual({ left: 80, top: 100 });
  await expect
    .poll(() =>
      table.locator('thead').evaluate((header) => {
        const viewport = header.closest('.record-table-content')!;
        return Math.abs(header.getBoundingClientRect().top - viewport.getBoundingClientRect().top);
      }),
    )
    .toBeLessThanOrEqual(1);
  await content.evaluate((element) => {
    element.scrollLeft = 40;
    element.scrollTop = 50;
  });
  await expect.poll(() => horizontal.evaluate((element) => element.scrollLeft)).toBe(40);
  await expect.poll(() => vertical.evaluate((element) => element.scrollTop)).toBe(50);
  await horizontal.focus();
  const horizontalKeyboardEnd = horizontal.evaluate(
    (element) =>
      new Promise<void>((resolve) =>
        element.addEventListener('scrollend', () => resolve(), { once: true }),
      ),
  );
  await horizontal.press('ArrowRight');
  await expect.poll(async () => (await position(content)).left).toBeGreaterThan(40);
  await horizontalKeyboardEnd;
  await vertical.focus();
  const verticalKeyboardEnd = vertical.evaluate(
    (element) =>
      new Promise<void>((resolve) =>
        element.addEventListener('scrollend', () => resolve(), { once: true }),
      ),
  );
  await vertical.press('ArrowDown');
  await expect.poll(async () => (await position(content)).top).toBeGreaterThan(50);
  await verticalKeyboardEnd;

  // Switch axes immediately; no wait for a thumb or an ongoing scroll session to disappear.
  for (const target of [content, horizontal, vertical]) {
    await content.evaluate((element) => {
      element.scrollLeft = 0;
      element.scrollTop = 0;
      element.blur();
    });
    await expect.poll(() => position(content)).toEqual({ left: 0, top: 0 });
    const area = (await target.boundingBox())!;
    await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
    await page.mouse.wheel(120, 0);
    await page.mouse.wheel(0, 160);
    await page.mouse.wheel(-60, 0);
    await expect.poll(() => position(content)).toEqual({ left: 60, top: 160 });
  }

  await content.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await expect
    .poll(() =>
      table
        .locator('tbody tr')
        .last()
        .evaluate((row) => {
          const main = row.closest('.record-table-content')!;
          return Math.abs(row.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom);
        }),
    )
    .toBeLessThanOrEqual(0.5);
  // The horizontal strip covers the last row's lower pixels rather than a separate track below it.
  expect(
    await horizontal.evaluate((element) => {
      const row = element
        .parentElement!.querySelector('tbody tr:last-child')!
        .getBoundingClientRect();
      const track = element.getBoundingClientRect();
      return track.top < row.bottom && track.bottom <= row.bottom + 0.5;
    }),
  ).toBe(true);
  await expect(pagination).toBeVisible();
  expect(await page.locator('.records-split__list').evaluate((element) => element.scrollTop)).toBe(
    0,
  );
  await page.setViewportSize({ width: 1920, height: 700 });
  await expect(horizontal).toBeHidden();
  await expect(vertical).toBeVisible();
  await noGutter(content);
  expect(errors).toEqual([]);
});

test('short table overlays its bottom row and keeps its natural height with flush end columns', async ({
  page,
}) => {
  const { table, content, horizontal, vertical, pagination } = await openTable(page, 1);
  await expect(table.locator('tbody tr')).toHaveCount(1);
  await expect(horizontal).toBeVisible();
  await expect(vertical).toBeHidden();
  await noGutter(content);
  expect((await table.boundingBox())!.height).toBeLessThan(100);
  const lastRow = (await table.locator('tbody tr').last().boundingBox())!;
  const track = (await horizontal.boundingBox())!;
  expect(track.y).toBeLessThan(lastRow.y + lastRow.height);
  expect(Math.abs(track.y + track.height - lastRow.y - lastRow.height)).toBeLessThan(0.5);
  expect((await pagination.boundingBox())!.y).toBeGreaterThanOrEqual(track.y + track.height);
  await expect(
    table.locator('th[data-column-key]').last().locator('.table-column-resize'),
  ).toHaveCount(1);
  await page.setViewportSize({ width: 1920, height: 700 });
  await expect(horizontal).toBeHidden();
  await expect(vertical).toBeHidden();
  await noGutter(content);
  for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'])
    await expect(table).toHaveCSS(`border-${corner}-radius`, '7px');
});

test('automatic table columns share available width without horizontal overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const table = page.locator('.record-table:visible');
  const columns = table.locator('th[data-column-key]');
  await expect(columns).toHaveCount(2);
  await expect
    .poll(async () => {
      const widths = await columns.evaluateAll((items) =>
        items.map((item) => item.getBoundingClientRect().width),
      );
      return Math.max(...widths) - Math.min(...widths);
    })
    .toBeLessThanOrEqual(1);
  expect((await columns.first().boundingBox())!.width).toBeGreaterThanOrEqual(320);
  await expect(table.locator('.record-table-horizontal-scroll')).toBeHidden();
});
