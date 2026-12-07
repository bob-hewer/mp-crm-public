import { expect, test, type Locator, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');

async function openTable(page: Page, rows: number) {
  await page.setViewportSize({ width: 1440, height: 700 });
  await page.goto(
    `${fixture}/tests/fixtures/workspace-continuity.html?tableRows=${rows}&viewportWidths`,
  );
  const table = page.locator('.record-table:visible');
  await expect(table.locator('tbody tr')).not.toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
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
    horizontal: table.locator('.record-table-scrollbar[data-orientation="horizontal"]'),
    vertical: table.locator('.record-table-scrollbar[data-orientation="vertical"]'),
    pagination: page.locator('.records-table-content > .pagination-bar'),
  };
}

async function position(content: Locator) {
  return content.evaluate((element) => ({ left: element.scrollLeft, top: element.scrollTop }));
}

function waitForScrollEnd(content: Locator) {
  return content.evaluate(
    (element) =>
      new Promise<void>((resolve) =>
        element.addEventListener('scrollend', () => resolve(), { once: true }),
      ),
  );
}

async function dragThumb(page: Page, thumb: Locator, deltaX: number, deltaY: number) {
  await expect(thumb).toBeVisible();
  const bounds = (await thumb.boundingBox())!;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + deltaX, y + deltaY, { steps: 4 });
  await page.mouse.up();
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

test('long table keeps pagination visible and scrolls both axes through overlay tracks without a gutter or axis latch', async ({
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

  // Drag each thumb and verify that it moves only its own axis.
  const horizontalThumb = horizontal.locator('.record-table-scrollbar-thumb');
  const verticalThumb = vertical.locator('.record-table-scrollbar-thumb');
  await dragThumb(page, horizontalThumb, 40, 0);
  await expect.poll(async () => (await position(content)).left).toBeGreaterThan(0);
  const leftAfterDrag = (await position(content)).left;
  expect((await position(content)).top).toBe(0);
  await dragThumb(page, verticalThumb, 0, 40);
  await expect.poll(async () => (await position(content)).top).toBeGreaterThan(0);
  expect((await position(content)).left).toBe(leftAfterDrag);

  await content.evaluate((element) => element.scrollTo(80, 100));
  await expect.poll(() => position(content)).toEqual({ left: 80, top: 100 });
  const horizontalThumbX = (await horizontalThumb.boundingBox())!.x;
  const verticalThumbY = (await verticalThumb.boundingBox())!.y;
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
  await expect
    .poll(async () => (await horizontalThumb.boundingBox())!.x)
    .toBeLessThan(horizontalThumbX);
  await expect
    .poll(async () => (await verticalThumb.boundingBox())!.y)
    .toBeLessThan(verticalThumbY);
  await content.focus();
  const horizontalKeyboardEnd = waitForScrollEnd(content);
  await content.press('ArrowRight');
  await expect.poll(async () => (await position(content)).left).toBeGreaterThan(40);
  await horizontalKeyboardEnd;
  const verticalKeyboardEnd = waitForScrollEnd(content);
  await content.press('ArrowDown');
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
    await page.mouse.wheel(30, 60);
    await page.keyboard.down('Shift');
    await page.mouse.wheel(0, 90);
    await page.keyboard.up('Shift');
    await page.mouse.wheel(0, 100);
    await page.mouse.wheel(-60, 0);
    await expect.poll(() => position(content)).toEqual({ left: 60, top: 160 });
  }

  await content.evaluate((element) => (element.scrollTop = element.scrollHeight));
  await expect
    .poll(() =>
      content.evaluate((viewport) => {
        const lastRow = viewport.querySelector('tbody tr:last-child')!;
        return Math.abs(
          lastRow.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom,
        );
      }),
    )
    .toBeLessThanOrEqual(0.5);
  // The horizontal strip covers the last row's lower pixels rather than a separate track below it.
  expect(
    await horizontal.evaluate((element) => {
      const row = element
        .closest('.record-table')!
        .querySelector('tbody tr:last-child')!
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

test('each scrollbar appears only when its axis moves or its track is hovered', async ({
  page,
}) => {
  const { content, horizontal, vertical } = await openTable(page, 100);
  await expect(horizontal).toBeVisible();
  await expect(vertical).toBeVisible();
  const viewport = (await content.boundingBox())!;

  for (const [dx, dy, active, inactive] of [
    [100, 0, horizontal, vertical],
    [0, 100, vertical, horizontal],
  ] as const) {
    const track = (await active.boundingBox())!;
    await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2);
    await expect(active).toHaveCSS('opacity', '1');
    expect(await inactive.evaluate((element) => getComputedStyle(element).opacity)).toBe('0');
    await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
    await expect(active).toHaveCSS('opacity', '0');
    await page.mouse.wheel(dx, dy);
    await expect(active).toHaveCSS('opacity', '1');
    expect(await inactive.evaluate((element) => getComputedStyle(element).opacity)).toBe('0');
    await expect(active).toHaveCSS('opacity', '0');
  }
});

for (const orientation of ['horizontal', 'vertical'] as const) {
  test(`${orientation} scrolling hides the perpendicular hovered track until idle`, async ({
    page,
  }) => {
    const { content, horizontal, vertical } = await openTable(page, 100);
    const movesHorizontally = orientation === 'horizontal';
    const moving = movesHorizontally ? horizontal : vertical;
    const hovered = movesHorizontally ? vertical : horizontal;
    await expect(moving).toBeVisible();
    await expect(hovered).toBeVisible();
    const track = (await hovered.boundingBox())!;
    await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2);
    await expect(hovered).toHaveCSS('opacity', '1');
    await expect(moving).toHaveCSS('opacity', '0');
    if (movesHorizontally) await page.keyboard.down('Shift');
    await page.mouse.wheel(0, 100);
    if (movesHorizontally) await page.keyboard.up('Shift');

    await expect
      .poll(() => position(content))
      .toEqual(movesHorizontally ? { left: 100, top: 0 } : { left: 0, top: 100 });
    await expect(moving).toHaveCSS('opacity', '1');
    expect(await hovered.evaluate((element) => getComputedStyle(element).opacity)).toBe('0');
    await expect(moving).toHaveCSS('opacity', '0');
    await expect(hovered).toHaveCSS('opacity', '1');
  });
}

test('switching scroll axes hides the previous thumb before the idle delay', async ({ page }) => {
  const { content, horizontal, vertical } = await openTable(page, 100);
  const viewport = (await content.boundingBox())!;
  await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
  await page.mouse.wheel(0, 100);
  await expect(vertical).toHaveCSS('opacity', '1');
  await page.mouse.wheel(100, 0);
  await expect(horizontal).toHaveCSS('opacity', '1');
  expect(await vertical.evaluate((element) => getComputedStyle(element).opacity)).toBe('0');
  await page.mouse.wheel(0, 100);
  await expect(vertical).toHaveCSS('opacity', '1');
  expect(await horizontal.evaluate((element) => getComputedStyle(element).opacity)).toBe('0');
});

test('scrollbar thumbs stop reading scroll position when idle and resume on the next scroll', async ({
  page,
}) => {
  const { content, vertical } = await openTable(page, 100);
  const thumb = vertical.locator('.record-table-scrollbar-thumb');
  const thumbOffset = () => thumb.evaluate((element) => element.style.transform);
  const initialOffset = await thumbOffset();
  await content.evaluate((element) => element.scrollTo(0, 100));
  await expect.poll(thumbOffset).not.toBe(initialOffset);
  await expect(vertical).toHaveCSS('opacity', '1');
  await expect(vertical).toHaveCSS('opacity', '0');

  const positionReads = await content.evaluate(async (element) => {
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!;
    let reads = 0;
    Object.defineProperty(element, 'scrollTop', {
      configurable: true,
      get() {
        reads++;
        return descriptor.get!.call(this);
      },
    });
    try {
      for (let frame = 0; frame < 12; frame++)
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      return reads;
    } finally {
      Reflect.deleteProperty(element, 'scrollTop');
    }
  });
  expect(positionReads).toBe(0);

  const idleOffset = await thumbOffset();
  await content.evaluate((element) => element.scrollTo(0, 220));
  await expect.poll(thumbOffset).not.toBe(idleOffset);
  await expect(vertical).toHaveCSS('opacity', '1');
});

test('both scrollbar thumbs paint over table dividers while the sticky header stays usable', async ({
  page,
}, testInfo) => {
  const { table, content, horizontal, vertical } = await openTable(page, 100);
  const horizontalThumb = horizontal.locator('.record-table-scrollbar-thumb');
  const verticalThumb = vertical.locator('.record-table-scrollbar-thumb');
  const header = table.locator('thead');

  // Keep the post-scroll visibility deadline independent of screenshot latency.
  const clockStart = Date.now();
  await page.clock.install({ time: clockStart });
  await page.clock.pauseAt(clockStart + 10_000);

  await content.evaluate(async (viewport) => {
    const row = viewport.querySelector('tbody tr:nth-child(20)')!.getBoundingClientRect();
    // Put the separator immediately above this row's bottom at the horizontal thumb center.
    const scrolled = new Promise<void>((resolve) => {
      viewport.addEventListener('scroll', () => resolve(), { once: true });
    });
    viewport.scrollTo(
      viewport.scrollWidth,
      row.bottom - viewport.getBoundingClientRect().bottom + 3,
    );
    await scrolled;
  });
  await page.clock.runFor(150);
  await expect(horizontal).toHaveCSS('opacity', '1');
  await expect(vertical).toHaveCSS('opacity', '1');
  const horizontalBox = (await horizontalThumb.boundingBox())!;
  const verticalBox = (await verticalThumb.boundingBox())!;
  const headerBox = (await header.boundingBox())!;
  const verticalTrackBox = (await vertical.boundingBox())!;
  const screenshot = await page.screenshot({
    path: testInfo.outputPath('table-overlays.png'),
    scale: 'css',
  });
  await page.clock.resume();
  const defects = await page.evaluate(
    async ({ png, horizontal, vertical }) => {
      const bitmap = await createImageBitmap(
        new Blob([Uint8Array.from(atob(png), (character) => character.charCodeAt(0))], {
          type: 'image/png',
        }),
      );
      const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      const pixel = (x: number, y: number) =>
        context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data.join(',');
      const x = horizontal.x + horizontal.width / 2;
      const y = horizontal.y + horizontal.height / 2;
      const verticalCenter = vertical.x + vertical.width / 2;
      const verticalColors = new Set(
        Array.from({ length: Math.floor(vertical.height) - 8 }, (_, offset) =>
          pixel(verticalCenter, vertical.y + 4 + offset),
        ),
      );
      return {
        horizontalDivider: pixel(x, y) !== pixel(x, y + 1),
        verticalColors: verticalColors.size,
      };
    },
    { png: screenshot.toString('base64'), horizontal: horizontalBox, vertical: verticalBox },
  );
  expect.soft(defects).toEqual({ horizontalDivider: false, verticalColors: 1 });
  expect.soft(verticalTrackBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
  await header.locator('.table-column-resize').last().click({ trial: true });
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
  await expect(
    table.locator('.record-table-scrollbar[data-orientation="horizontal"]'),
  ).toBeHidden();
});

test.describe('touch input', () => {
  test.use({ hasTouch: true });

  test('canceling a captured touch drag restores the viewport and document styles', async ({
    browserName,
    page,
  }) => {
    test.skip(browserName !== 'chromium', 'Native touch cancellation uses Chromium CDP');
    const { content, horizontal } = await openTable(page, 100);
    const thumb = horizontal.locator('.record-table-scrollbar-thumb');
    await expect(thumb).toBeVisible();
    const box = (await thumb.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const styles = () =>
      content.evaluate((el: HTMLElement) => ({
        userSelect: document.body.style.webkitUserSelect,
        scrollBehavior: el.style.scrollBehavior,
      }));
    const previous = await styles();
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y }],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x + 20, y }],
    });
    await expect.poll(async () => (await position(content)).left).toBeGreaterThan(0);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await expect.poll(styles).toEqual(previous);
    const end = await position(content);
    await page.mouse.move(x + 25, y);
    expect(await position(content)).toEqual(end);
  });

  test('a second pointer cannot move or release a held scrollbar thumb', async ({
    browserName,
    page,
  }) => {
    test.skip(browserName !== 'chromium', 'Mixed mouse and touch input uses Chromium CDP');
    const { content, horizontal } = await openTable(page, 100);
    const thumb = horizontal.locator('.record-table-scrollbar-thumb');
    await expect(thumb).toBeVisible();
    const box = (await thumb.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 25, y, { steps: 2 });
    await expect.poll(async () => (await position(content)).left).toBeGreaterThan(0);
    const afterMouseMove = await position(content);

    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: x + 45, y }],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: x + 80, y }],
    });
    const afterTouchMove = await position(content);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(afterTouchMove).toEqual(afterMouseMove);
    expect(await position(content)).toEqual(afterMouseMove);

    await page.mouse.move(x + 65, y);
    await expect
      .poll(async () => (await position(content)).left)
      .toBeGreaterThan(afterMouseMove.left);
    await page.mouse.up();
    const afterMouseUp = await position(content);
    await page.mouse.move(x + 90, y);
    expect(await position(content)).toEqual(afterMouseUp);
  });
});
