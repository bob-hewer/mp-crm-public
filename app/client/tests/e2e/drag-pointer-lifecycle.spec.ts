import { expect, test, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated Vite fixture server');
test.use({ viewport: { width: 1440, height: 900 }, hasTouch: true });

async function openNavigation(page: Page) {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html?sidebar`);
  await page.getByRole('button', { name: 'Режим редактора' }).click();
  const nav = page.getByRole('navigation', { name: 'Основная навигация' });
  const row = (n: number) =>
    nav.locator(`[data-navigation-row="00000000-0000-4000-8000-${String(n).padStart(12, '0')}"]`);
  await expect(row(5)).toBeVisible();
  const from = (await row(5).boundingBox())!;
  const to = (await row(2).boundingBox())!;
  return {
    nav,
    row,
    from: { x: Math.round(from.x + 20), y: Math.round(from.y + from.height / 2) },
    to: { x: Math.round(to.x + 20), y: Math.round(to.y + to.height * 0.15) },
  };
}

test('sidebar accepts a trusted touch move and rejects a later drop outside navigation', async ({
  page,
}) => {
  const { row, nav, from, to } = await openNavigation(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] });
  await expect(row(2)).toHaveAttribute('data-drop-position', 'before');
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(nav.locator('.hierarchical-drop-slot')).toHaveCount(0);
  await expect
    .poll(async () => (await row(5).boundingBox())!.y < (await row(2).boundingBox())!.y)
    .toBe(true);
  const order = () =>
    nav
      .locator('[data-navigation-row]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-navigation-row')));
  const accepted = await order();
  const box = (await row(2).boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(600, 400, { steps: 4 });
  await page.mouse.up();
  await expect(nav.locator('.hierarchical-drop-slot')).toHaveCount(0);
  expect(await order()).toEqual(accepted);
});

test('sidebar rejects a pending touch drag when its original capture is lost', async ({ page }) => {
  const { row, nav, from, to } = await openNavigation(page);
  const order = () =>
    nav
      .locator('[data-navigation-row]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-navigation-row')));
  const initial = await order();
  const pressed = await page.evaluateHandle(({ x, y }) => document.elementFromPoint(x, y), from);
  await pressed.evaluate((element) => {
    if (
      !element ||
      element.matches('[data-navigation-row]') ||
      !element.closest('[data-navigation-row]')
    ) {
      throw new Error('Expected to start on a descendant of the navigation row');
    }
    element.addEventListener(
      'pointerdown',
      (event) => {
        if (event instanceof PointerEvent)
          element.setAttribute('data-test-pointer', String(event.pointerId));
      },
      { once: true },
    );
    element.addEventListener('lostpointercapture', (event) => {
      if (event instanceof PointerEvent && event.isTrusted && event.target === element) {
        element.setAttribute('data-test-lost-capture', String(event.pointerId));
      }
    });
  });
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', point?: { x: number; y: number }) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
  await touch('touchStart', from);
  await touch('touchMove', { x: from.x + 2, y: from.y });
  const slot = nav.locator('.hierarchical-drop-slot');
  await expect(slot).toHaveCount(0);
  const released = await pressed.evaluate((element) => {
    const id = Number(element?.getAttribute('data-test-pointer'));
    if (!element?.hasPointerCapture(id)) return null;
    element.releasePointerCapture(id);
    return String(id);
  });
  expect(released).not.toBeNull();
  await touch('touchMove', { x: from.x + 3, y: from.y });
  expect(await pressed.evaluate((element) => element?.getAttribute('data-test-lost-capture'))).toBe(
    released,
  );
  await touch('touchMove', to);
  const preview = await slot.count();
  await touch('touchEnd');
  await expect.poll(order).toEqual(initial);
  expect(preview).toBe(0);
  await expect(slot).toHaveCount(0);

  await touch('touchStart', from);
  await touch('touchMove', to);
  await expect(row(2)).toHaveAttribute('data-drop-position', 'before');
  await touch('touchEnd');
  await expect.poll(order).not.toEqual(initial);
});

test('a second pointer cannot activate, move or end a pending or active mouse drag', async ({
  page,
}) => {
  const { row, nav, from, to } = await openNavigation(page);
  const cdp = await page.context().newCDPSession(page);
  const touchBox = (await row(4).boundingBox())!;
  const foreign = { x: Math.round(touchBox.x + 20), y: Math.round(touchBox.y + 10) };
  const slot = nav.locator('.hierarchical-drop-slot');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [foreign] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] });
  await expect(slot).toHaveCount(0);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await expect(row(2)).toHaveAttribute('data-drop-position', 'before');
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: 650, y: 430 }],
  });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [foreign] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(slot).toHaveCount(1);
  await expect(row(2)).toHaveAttribute('data-drop-position', 'before');
  await page.mouse.up();
  await expect(slot).toHaveCount(0);
  await expect
    .poll(async () => (await row(5).boundingBox())!.y < (await row(2).boundingBox())!.y)
    .toBe(true);
});

test('removing the table during drag releases preview and preserves the keyboard command', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const table = page.locator('.record-table:visible');
  const columns = table.locator('th[data-column-key]');
  await expect(columns).toHaveCount(2);
  const order = () =>
    columns.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-column-key')));
  const initial = await order();
  const a = (await columns.first().boundingBox())!;
  const b = (await columns.last().boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 20, b.y + b.height / 2, { steps: 6 });
  await expect(table.locator('th.table-column-dragging')).toHaveCount(1);
  await page.getByRole('button', { name: 'Открыть главную' }).dispatchEvent('click');
  await expect(table).toHaveCount(0);
  expect(await page.evaluate(() => document.body.hasPointerCapture(1))).toBe(false);
  await page.mouse.up();
  await page.getByRole('button', { name: 'Открыть таблицу' }).click();
  await expect(columns).toHaveCount(2);
  expect(await order()).toEqual(initial);
  const header = columns.and(table.locator(`th[data-column-key="${initial[0]}"]`));
  await header.press('Alt+ArrowRight');
  await expect.poll(order).toEqual([...initial].reverse());
  await expect(header).toBeFocused();
  await header.press('Alt+ArrowLeft');
  await expect.poll(order).toEqual(initial);
  await expect(header).toBeFocused();
});

test('table cancels on Escape or window blur before activation and accepts the next mouse drag', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const table = page.locator('.record-table:visible');
  const columns = table.locator('th[data-column-key]');
  await expect(columns).toHaveCount(2);
  const order = () =>
    columns.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-column-key')));
  const initial = await order();
  const a = (await columns.first().boundingBox())!;
  const b = (await columns.last().boundingBox())!;
  const from = a.x + a.width / 2;
  const to = b.x + b.width / 2 + 20;
  const y = a.y + a.height / 2;
  for (const interrupt of [
    () => page.keyboard.press('Escape'),
    () => page.evaluate(() => window.dispatchEvent(new Event('blur'))),
  ]) {
    await page.mouse.move(from, y);
    await page.mouse.down();
    await interrupt();
    await page.mouse.move(to, y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(order).toEqual(initial);
    await expect(table.locator('.table-column-dragging')).toHaveCount(0);
  }
  await page.mouse.move(from, y);
  await page.mouse.down();
  await page.mouse.move(to, y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(order).toEqual([...initial].reverse());
});

test('sidebar cancels after capture loss or window blur and rejects the later release', async ({
  page,
}) => {
  const { row, nav, from, to } = await openNavigation(page);
  const order = () =>
    nav
      .locator('[data-navigation-row]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-navigation-row')));
  const initial = await order();
  for (const interrupt of [
    () => page.evaluate(() => document.body.releasePointerCapture(1)),
    () => page.evaluate(() => window.dispatchEvent(new Event('blur'))),
  ]) {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await expect(row(2)).toHaveAttribute('data-drop-position', 'before');
    expect(await page.evaluate(() => document.body.hasPointerCapture(1))).toBe(true);
    await interrupt();
    await page.mouse.move(to.x + 1, to.y);
    await expect(nav.locator('.hierarchical-drop-slot')).toHaveCount(0);
    await expect(page.locator('.drag-ghost')).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-drag-cursor');
    expect(await page.evaluate(() => document.body.hasPointerCapture(1))).toBe(false);
    await page.mouse.up();
    await expect.poll(order).toEqual(initial);
  }
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await expect(row(2)).toHaveAttribute('data-drop-position', 'before');
  await page.mouse.up();
  await expect.poll(order).not.toEqual(initial);
});

test('touch pans table rows, leaves order unchanged on a vertical header move and reorders horizontally', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(
    `${fixture}/tests/fixtures/workspace-continuity.html?tableRows=100&viewportWidths`,
  );
  const table = page.locator('.record-table:visible');
  const headers = table.locator('th[data-column-key]');
  const viewport = table.locator('.record-table-content');
  await expect(headers).toHaveCount(2);
  const order = () =>
    headers.evaluateAll((items) => items.map((item) => item.getAttribute('data-column-key')));
  const wideOrder = await order();
  const first = (await headers.first().boundingBox())!;
  const x = Math.round(first.x + 200);
  const y = Math.round(first.y + first.height / 2);
  const cdp = await page.context().newCDPSession(page);
  const touch = (
    type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
    points: { x: number; y: number }[] = [],
  ) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
  await viewport.evaluate((el) => {
    el.scrollTop = 300;
  });
  const rowY = y + 100;
  await touch('touchStart', [{ x, y: rowY }]);
  await touch('touchMove', [{ x, y: rowY + 35 }]);
  await touch('touchMove', [{ x, y: rowY + 80 }]);
  await touch('touchEnd');
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeLessThan(300);
  await touch('touchStart', [{ x, y }]);
  await touch('touchMove', [{ x, y: y + 80 }]);
  await touch('touchEnd');
  await expect(table.locator('.table-column-dragging')).toHaveCount(0);
  expect(await order()).toEqual(wideOrder);

  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  await expect(headers).toHaveCount(2);
  const a = (await headers.first().boundingBox())!;
  const b = (await headers.last().boundingBox())!;
  const from = { x: Math.round(a.x + a.width / 2), y: Math.round(a.y + a.height / 2) };
  const to = { x: Math.round(b.x + b.width / 2 + 20), y: from.y };
  const initial = await order();
  await touch('touchStart', [from]);
  await touch('touchMove', [to]);
  await expect(table.locator('th.table-column-dragging')).toHaveCount(1);
  await touch('touchCancel');
  await expect.poll(order).toEqual(initial);
  // The slot rolls back first, then its visible header finishes settling.
  await expect
    .poll(async () => Math.abs((await headers.first().boundingBox())!.x - a.x))
    .toBeLessThan(1);
  await touch('touchStart', [from]);
  await touch('touchMove', [to]);
  await touch('touchEnd');
  await expect.poll(order).toEqual([...initial].reverse());
});

test('table reorders without slot animations when reduced motion is enabled', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const table = page.locator('.record-table:visible');
  const headers = table.locator('th[data-column-key]');
  await expect(headers).toHaveCount(2);
  const order = () =>
    headers.evaluateAll((items) => items.map((item) => item.getAttribute('data-column-key')));
  const initial = await order();
  const a = (await headers.first().boundingBox())!;
  const b = (await headers.last().boundingBox())!;
  const y = a.y + a.height / 2;
  await page.mouse.move(a.x + a.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 20, y);
  await expect.poll(order).toEqual([...initial].reverse());
  const cellAnimations = () =>
    table.locator('[data-column-key]').evaluateAll((cells) =>
      cells
        .flatMap((cell) => cell.getAnimations())
        .flatMap((animation) => {
          const { effect } = animation;
          if (!(effect instanceof KeyframeEffect)) return [];
          const { duration } = effect.getComputedTiming();
          // The global reduced-motion stylesheet shortens CSS transitions to 0.01 ms.
          if (
            animation instanceof CSSTransition &&
            typeof duration === 'number' &&
            duration <= 0.01
          ) {
            return [];
          }
          return effect.getKeyframes().filter((frame) => frame.transform);
        }),
    );
  expect(await cellAnimations()).toEqual([]);
  await page.mouse.up();
  await expect(table.locator('.table-column-dragging')).toHaveCount(0);
  expect(await cellAnimations()).toEqual([]);
});
