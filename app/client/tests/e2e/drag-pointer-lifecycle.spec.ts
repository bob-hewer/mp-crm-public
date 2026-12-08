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

test('kanban cancels a card move when capture is taken and accepts the next move once', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  await page
    .locator('.records-workspace-toolbar')
    .getByRole('button', { name: /^(kanban|канбан|доска)$/i })
    .click();
  const board = page.locator('.kanban-board');
  const source = board.locator('[data-kanban-option="todo"] .kanban-card').first();
  const destination = board.locator('[data-kanban-option="done"] .kanban-cards');
  await expect(source).toBeVisible();
  const recordId = await source.getAttribute('data-kanban-record');
  const from = (await source.boundingBox())!;
  const to = (await destination.boundingBox())!;
  await source.evaluate((card) =>
    card.addEventListener(
      'pointerdown',
      (event) => {
        if (event instanceof PointerEvent)
          document.body.dataset.testPointer = String(event.pointerId);
      },
      { once: true },
    ),
  );
  const move = async () => {
    await page.mouse.move(from.x + 16, from.y + 16);
    await page.mouse.down();
    await page.mouse.move(to.x + 16, to.y + 8, { steps: 6 });
    await expect(destination.locator('.kanban-drop-space')).toHaveCount(1);
  };
  await move();
  expect(
    await page.evaluate(() => {
      const id = Number(document.body.dataset.testPointer);
      if (!document.body.hasPointerCapture(id)) return false;
      document.body.releasePointerCapture(id);
      return true;
    }),
  ).toBe(true);
  await page.mouse.move(to.x + 17, to.y + 8);
  await expect(destination.locator('.kanban-drop-space')).toHaveCount(0);
  await page.mouse.up();
  await expect(page.locator('.drag-ghost')).toHaveCount(0);
  await expect(source).toHaveAttribute('data-kanban-record', recordId!);
  const requests = page.getByLabel('Requests');
  await expect(requests).not.toContainText('move ' + recordId);

  await move();
  await page.mouse.up();
  await expect(destination.locator(`[data-kanban-record="${recordId}"]`)).toHaveCount(1);
  expect((await requests.innerText()).split(`move ${recordId}`).length - 1).toBe(1);
  await destination.getByRole('button', { name: 'Проверка контекста', exact: true }).click();
  await expect(
    page.locator('.docked-record-pane .record-title-field').getByRole('textbox'),
  ).toHaveValue('Проверка контекста');
});

test('layout settings accept touch and keyboard ordering and restore the draft on touch cancellation', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html?layoutEditor`);
  const editor = page.locator('.layout-editor').first();
  const list = editor.locator('.layout-list');
  const field = (key: string) => list.locator(`[data-layout-drag-field="${key}"]`);
  const order = () =>
    list
      .locator('[data-layout-drag-field]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-layout-drag-field')));
  await expect(field('status')).toBeVisible();
  expect(await order()).toEqual(['name', 'status']);
  const cdp = await page.context().newCDPSession(page);
  async function dragStatusBeforeName() {
    const status = (await field('status').boundingBox())!;
    const name = (await field('name').boundingBox())!;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(status.x + 14), y: Math.round(status.y + status.height / 2) }],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(name.x + 14), y: Math.round(name.y + 3) }],
    });
    await expect.poll(order).toEqual(['status', 'name']);
  }
  await dragStatusBeforeName();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await expect.poll(order).toEqual(['name', 'status']);
  await expect(page.locator('.layout-drag-ghost')).toHaveCount(0);

  await dragStatusBeforeName();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(page.locator('.layout-drag-ghost')).toHaveCount(0);
  expect(await order()).toEqual(['status', 'name']);

  await field('name').focus();
  await page.keyboard.press('Space');
  await expect(field('name')).toHaveAttribute('aria-pressed', 'true');
  await field('status').focus();
  await page.keyboard.press('Enter');
  await expect.poll(order).toEqual(['name', 'status']);
  await expect(field('name')).toBeFocused();
  await expect(field('name')).toHaveAttribute('tabindex', '0');
});

test.describe('mobile kanban', () => {
  test.use({
    viewport: { width: 430, height: 780 },
    isMobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36',
  });

  test('a quick swipe scrolls columns and a held card picks up and cancels independently', async ({
    page,
  }) => {
    await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
    await page.evaluate(() => (document.documentElement.dataset.interface = 'mobile'));
    await page
      .locator('.records-workspace-toolbar')
      .getByRole('button', { name: /^(kanban|канбан|доска)$/i })
      .click();
    const board = page.locator('.kanban-board');
    await expect(board).toHaveAttribute('data-mobile-kanban', 'true');
    const strip = board.locator('.kanban-scroll');
    const card = board.locator('[data-kanban-option="todo"] .kanban-card').first();
    await expect(card).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const touch = (
      type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
      point?: { x: number; y: number },
    ) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
    const from = (await card.boundingBox())!;
    const point = { x: Math.round(from.x + from.width - 55), y: Math.round(from.y + 24) };
    await touch('touchStart', point);
    await touch('touchMove', { x: point.x - 240, y: point.y });
    await touch('touchEnd');
    await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(300);
    await expect(page.locator('.drag-ghost')).toHaveCount(0);

    await strip.evaluate((element) => element.scrollTo({ left: 0, behavior: 'instant' }));
    await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBe(0);
    await touch('touchStart', point);
    await page.waitForTimeout(380);
    await touch('touchMove', { x: point.x, y: point.y + 24 });
    await expect(page.locator('.drag-ghost')).toHaveCount(1);
    await expect(board).not.toHaveAttribute('data-swiping', 'true');
    await touch('touchCancel');
    await expect(page.locator('.drag-ghost')).toHaveCount(0);
    await expect(card).toBeVisible();
    await expect(page.getByLabel('Requests')).not.toContainText('move ');
  });
});

test('export rejects a release outside the column list, then reorders aliases on release', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture}/tests/fixtures/record-exchange.html?export`);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Порядок и названия' }).click();
  await dialog.getByRole('textbox', { name: 'Заголовок для Контакт' }).fill('Представитель');
  const contact = dialog.getByRole('button', { name: 'Контакт', exact: true });
  const artist = dialog.getByRole('button', { name: 'Имя артиста', exact: true });
  const order = () =>
    dialog
      .locator('li[data-export-column]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-export-column')));
  async function pickUp() {
    const from = (await contact.boundingBox())!;
    const to = (await artist.boundingBox())!;
    await page.mouse.move(from.x + 10, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 10, to.y + 2, { steps: 8 });
  }
  const from = (await contact.boundingBox())!;
  await page.mouse.move(from.x + 10, from.y + from.height / 2);
  await page.mouse.down();
  await dialog
    .getByRole('button', { name: 'Поля и формат' })
    .evaluate((button: HTMLButtonElement) => button.click());
  await page.mouse.move(from.x + 10, from.y - 20);
  await page.mouse.up();
  await dialog.getByRole('button', { name: 'Порядок и названия' }).click();
  await expect.poll(order).toEqual(['name', 'contact']);

  await pickUp();
  await page.mouse.move(10, 10);
  await page.mouse.up();
  await expect.poll(order).toEqual(['name', 'contact']);
  await expect(dialog.getByRole('textbox', { name: 'Заголовок для Контакт' })).toHaveValue(
    'Представитель',
  );
  await pickUp();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(dialog).toBeVisible();
  await expect.poll(order).toEqual(['name', 'contact']);

  await pickUp();
  await page.mouse.up();
  await expect.poll(order).toEqual(['contact', 'name']);

  await contact.focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect.poll(order).toEqual(['name', 'contact']);
  await expect(contact).toBeFocused();
  await dialog.getByRole('button', { name: 'Экспортировать' }).click();
  await expect(page.locator('output')).toContainText('"headers":["Имя артиста","Представитель"]');
  expect(errors).toEqual([]);
});

test('enum option inputs and previews align below their headers and new options can be removed', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/record-exchange.html?enum-options`);
  const editor = page.locator('.enum-options-editor');
  const draft = editor.locator('.enum-options-editor__draft');
  const rows = editor.locator('[data-enum-option-id]');
  await draft.getByRole('textbox').nth(0).fill('pending');
  await draft.getByRole('textbox').nth(1).fill('Pending');
  await expect(draft.locator('.option-pill')).toHaveText('Pending');
  await draft.getByRole('button', { name: 'Добавить вариант' }).click();
  const added = rows.last();
  const columns = editor.locator('.enum-options-editor__head > span');
  for (const [index, cell] of [
    added.getByRole('textbox').nth(0),
    added.getByRole('textbox').nth(1),
    added.locator('.option-pill'),
  ].entries()) {
    const header = (await columns.nth(index).boundingBox())!;
    const content = (await cell.boundingBox())!;
    expect(Math.abs(content.x - header.x)).toBeLessThan(2);
    const first = (await added.getByRole('textbox').first().boundingBox())!;
    expect(Math.abs(first.y + first.height / 2 - content.y - content.height / 2)).toBeLessThan(2);
  }
  await added.getByRole('button', { name: 'Удалить вариант «Pending»' }).click();
  await expect(rows).toHaveCount(3);
  await expect(
    rows.first().getByRole('button', { name: 'Деактивировать вариант 1' }),
  ).toBeVisible();
  expect((await draft.boundingBox())!.y).toBeGreaterThan((await rows.last().boundingBox())!.y);
});

test('enum options undo a touch reorder outside the editor and retain a changed label on drop', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/record-exchange.html?enum-options`);
  const editor = page.locator('.enum-options-editor');
  const row = (key: string) =>
    editor.locator('.enum-options-editor__row').filter({
      has: page.locator(`input[value="${key}"]`),
    });
  await row('doing').getByRole('textbox', { name: 'Значение варианта 2' }).fill('In progress');
  const order = () =>
    editor
      .locator(
        '.enum-options-editor__row:not([data-dnd-placeholder]) input[aria-label^="Ключ варианта"]',
      )
      .evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value));
  const output = page.locator('output');
  const touch = await page.context().newCDPSession(page);
  async function pickUp() {
    const from = (await row('doing')
      .getByRole('button', { name: /Переместить/ })
      .boundingBox())!;
    const to = (await row('todo')
      .getByRole('button', { name: /Переместить/ })
      .boundingBox())!;
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { x: Math.round(from.x + from.width / 2), y: Math.round(from.y + from.height / 2) },
      ],
    });
    const target = { x: Math.round(to.x + to.width / 2), y: Math.round(to.y + to.height / 2) };
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [target],
    });
    await expect.poll(order).toEqual(['doing', 'todo', 'done']);
    await expect(output).toHaveAttribute('data-commits', '1');
    // Wait until the temporary row fills the drop position after its transition.
    await expect
      .poll(() =>
        editor.locator('[data-dnd-placeholder]').evaluateAll(
          (elements, point) =>
            elements.some((element) => {
              const { left, right, top, bottom } = element.getBoundingClientRect();
              return point.x >= left && point.x < right && point.y >= top && point.y < bottom;
            }),
          target,
        ),
      )
      .toBe(true);
  }
  const draft = (await editor.locator('.enum-options-editor__draft').boundingBox())!;
  for (const point of [
    { x: 25, y: 680 },
    { x: Math.round(draft.x + draft.width / 2), y: Math.round(draft.y + draft.height / 2) },
  ]) {
    await pickUp();
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect(editor.locator('[data-dnd-dragging]')).toHaveCount(0);
    await expect.poll(order).toEqual(['todo', 'doing', 'done']);
    await expect(output).toHaveAttribute('data-commits', '1');
    await expect(row('doing').getByRole('textbox', { name: 'Значение варианта 2' })).toHaveValue(
      'In progress',
    );
  }

  await pickUp();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(order).toEqual(['doing', 'todo', 'done']);
  await expect(output).toHaveAttribute('data-commits', '2');
  const saved = await output.evaluate((element) => JSON.parse(element.textContent ?? '{}'));
  expect(saved).toMatchObject({
    options: [
      { id: '00000000-0000-4000-8000-000000000002', key: 'doing', label: 'In progress', order: 0 },
      { id: '00000000-0000-4000-8000-000000000001', key: 'todo', order: 1 },
      { id: '00000000-0000-4000-8000-000000000003', key: 'done', order: 2 },
    ],
  });
});

async function openTaskPointerFixture(page: Page, scenario = '') {
  await page.goto(`${fixture}/tests/fixtures/task-pointer-drag.html${scenario}`);
  const task = page.getByRole('button', { name: 'Drag this task', exact: true });
  const source = page.getByRole('link', { name: 'Source list', exact: true });
  const destination = page.getByRole('link', { name: 'Destination list', exact: true });
  const folder = page.getByRole('button', { name: 'Test folder', exact: true });
  await expect(task).toBeVisible();
  await expect(source).toBeVisible();
  const point = async (target: typeof task) => {
    const box = (await target.boundingBox())!;
    return { x: Math.round(box.x + 24), y: Math.round(box.y + box.height / 2) };
  };
  return { task, source, destination, folder, point };
}

test('task row transfer retains the owning pointer and rejects an outside release', async ({
  page,
}) => {
  const { task, destination, point } = await openTaskPointerFixture(page);
  const from = await point(task);
  const to = await point(destination);
  const outside = await point(page.locator('[data-drag-outside]'));
  const moves = page.locator('[data-task-moves]');
  const ghost = page.locator('.drag-ghost');
  const cdp = await page.context().newCDPSession(page);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 2, from.y);
  await expect(ghost).toHaveCount(0);
  await page.mouse.move(to.x, to.y);
  await expect(ghost).toBeVisible();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [outside] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await expect(ghost).toBeVisible();
  await page.mouse.move(outside.x, outside.y);
  await page.mouse.up();
  await expect(ghost).toHaveCount(0);
  await expect(moves).toHaveText('[]');

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y);
  await page.mouse.up();
  await expect
    .poll(async () => JSON.parse((await moves.textContent())!))
    .toEqual([
      {
        id: '00000000-0000-4000-8000-000000000004',
        sourceListId: '00000000-0000-4000-8000-000000000001',
        targetListId: '00000000-0000-4000-8000-000000000002',
        expectedVersion: 1,
      },
    ]);
  await expect(page.locator('[data-task-opens]')).toHaveText('[]');
  await task.click();
  await expect(page.locator('[data-task-opens]')).toHaveText(
    '["00000000-0000-4000-8000-000000000004"]',
  );
});

test('ordinary task rows can transfer to another list by touch', async ({ page }) => {
  const { task, destination, point } = await openTaskPointerFixture(page);
  const from = await point(task);
  const to = await point(destination);
  const cdp = await page.context().newCDPSession(page);
  const ghost = page.locator('.drag-ghost');
  const moves = page.locator('[data-task-moves]');
  async function begin() {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] });
    await expect(ghost).toBeVisible();
  }
  await begin();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await expect(ghost).toHaveCount(0);
  await expect(moves).toHaveText('[]');
  await begin();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(moves).toHaveText(/"targetListId":"00000000-0000-4000-8000-000000000002"/);
  await expect(page.locator('[data-task-opens]')).toHaveText('[]');
});

test('ordinary task rows can reorder vertically in a scrolling list on touch', async ({ page }) => {
  const { task, point } = await openTaskPointerFixture(page, '?touch-reorder');
  const viewport = page.locator('[data-task-row-viewport]');
  await expect
    .poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(30);
  await viewport.evaluate((el) => {
    el.scrollTop = 30;
  });
  const from = await point(task);
  const to = await point(page.getByRole('button', { name: 'Reorder below' }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ ...to, y: to.y + 13 }],
  });
  await expect(page.locator('.drag-ghost')).toBeVisible({ timeout: 5000 });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(page.locator('[data-task-order]')).toHaveText('["after"]');
});

test('task list reorder accepts a touch folder drop and rejects cancellation and outside drops', async ({
  page,
}) => {
  const { source, folder, point } = await openTaskPointerFixture(page);
  const from = await point(source);
  const to = await point(folder);
  const outside = await point(page.locator('[data-drag-outside]'));
  const writes = page.locator('[data-list-writes]');
  const cdp = await page.context().newCDPSession(page);
  const touch = (
    type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
    point?: { x: number; y: number },
  ) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
  await touch('touchStart', from);
  await touch('touchMove', { x: from.x, y: from.y + 2 });
  await expect(page.locator('.drag-ghost')).toHaveCount(0);
  await touch('touchMove', to);
  await touch('touchCancel');
  await expect(writes).toHaveText('[]');
  await touch('touchStart', from);
  await touch('touchMove', to);
  await touch('touchMove', outside);
  await touch('touchEnd');
  await expect(writes).toHaveText('[]');

  await touch('touchStart', from);
  await touch('touchMove', to);
  await touch('touchEnd');
  await expect
    .poll(async () => JSON.parse((await writes.textContent())!))
    .toEqual([
      {
        id: '00000000-0000-4000-8000-000000000001',
        values: { position: 0, folder: '00000000-0000-4000-8000-000000000003' },
        expectedVersion: 1,
      },
    ]);
  await expect
    .poll(async () => (await source.boundingBox())!.y - (await folder.boundingBox())!.y)
    .toBeGreaterThan(0);
  await expect(source.locator('..')).toHaveClass(/pl-5/);
  await expect(page.locator('[data-task-moves]')).toHaveText('[]');

  const acceptedWrites = await writes.textContent();
  await touch('touchStart', await point(folder));
  await touch('touchMove', await point(source));
  await touch('touchEnd');
  await expect(writes).toHaveText(acceptedWrites!);
});

async function openGanttPointerFixture(page: Page, options = '') {
  await page.goto(`${fixture}/tests/fixtures/task-pointer-drag.html?gantt${options}`);
  const marker = page.locator('button.deadline');
  await expect(marker).toBeVisible();
  const viewport = page.locator('.gantt');
  const scroll = () => viewport.evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop }));
  const left = () => marker.evaluate((el: HTMLButtonElement) => parseFloat(el.style.left));
  const point = async () => {
    const box = (await marker.boundingBox())!;
    return { x: Math.round(box.x + 6), y: Math.round(box.y + box.height / 2) };
  };
  const writes = page.locator('[data-gantt-writes]');
  return { marker, point, scroll, left, writes };
}

for (const cancellation of [
  'Escape',
  'outside release',
  'touch cancellation',
  'edit lock',
] as const) {
  test(`Gantt deadline rejects ${cancellation} and accepts the next move`, async ({ page }) => {
    const { marker, point, scroll, left, writes } = await openGanttPointerFixture(page);
    const from = await point();
    const savedLeft = await left();
    const savedScroll = await scroll();
    const start = async () => {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x + 12, from.y);
      await expect.poll(left).toBeCloseTo(savedLeft + 12);
    };
    if (cancellation === 'touch cancellation') {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: from.x + 12, y: from.y }],
      });
      await expect.poll(left).toBeCloseTo(savedLeft + 12);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    } else {
      await start();
      if (cancellation === 'Escape') {
        await page.keyboard.press('Escape');
        await expect.poll(left).toBeCloseTo(savedLeft);
      } else if (cancellation === 'edit lock') {
        await page.getByRole('button', { name: 'Toggle chart editing' }).press('Enter');
        await expect(marker).toBeDisabled();
        await expect.poll(left).toBeCloseTo(savedLeft);
      } else {
        const outside = (await page.locator('[data-drag-outside]').boundingBox())!;
        await page.mouse.move(from.x + 12, outside.y + 40);
      }
      await page.mouse.up();
    }
    await expect.poll(left).toBeCloseTo(savedLeft);
    await expect(writes).toHaveText('[]');
    if (cancellation === 'edit lock') {
      await page.getByRole('button', { name: 'Toggle chart editing' }).press('Enter');
      await expect(marker).toBeEnabled();
    }

    await start();
    await page.mouse.up();
    await expect
      .poll(async () => JSON.parse((await writes.textContent())!))
      .toEqual([
        {
          id: '00000000-0000-4000-8000-000000000004',
          values: { dueAt: '2026-11-30T16:00:00Z' },
          expectedVersion: 1,
        },
      ]);
    expect(await scroll()).toEqual(savedScroll);
  });
}

test('Gantt deadline keeps minute movement, keyboard shifts, all-day snapping and read-only state', async ({
  page,
}) => {
  const timed = await openGanttPointerFixture(page);
  const from = await timed.point();
  const before = await timed.left();
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 1, from.y);
  await expect.poll(timed.left).toBeCloseTo(before + 1);
  await page.mouse.up();
  await expect(timed.writes).toContainText('2026-11-30T10:30:00Z');
  await expect(timed.marker).toBeEnabled();
  await timed.marker.press('ArrowLeft');
  await expect(timed.writes).toContainText('2026-11-30T09:30:00Z');

  const allDay = await openGanttPointerFixture(page, '&all-day');
  const start = await allDay.point();
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 12, start.y);
  await page.mouse.up();
  await expect(allDay.writes).toHaveText('[]');
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 36, start.y);
  await page.mouse.up();
  await expect(allDay.writes).toContainText('2026-12-01T10:00:00Z');

  const readOnly = await openGanttPointerFixture(page, '&read-only');
  await expect(readOnly.marker).toBeDisabled();
  const locked = await readOnly.point();
  const lockedLeft = await readOnly.left();
  await page.mouse.move(locked.x, locked.y);
  await page.mouse.down();
  await page.mouse.move(locked.x + 48, locked.y);
  await page.mouse.up();
  await expect.poll(readOnly.left).toBeCloseTo(lockedLeft);
  await expect(readOnly.writes).toHaveText('[]');
});

test('Gantt deadline includes the viewport scroll in the time delta', async ({ page }) => {
  const { point, left, scroll, writes } = await openGanttPointerFixture(page);
  const initialLeft = await left();
  const initialScroll = await scroll();
  const from = await point();
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 4, from.y);
  await expect.poll(left).toBeCloseTo(initialLeft + 4);
  await page.mouse.wheel(8, 0);
  await expect.poll(scroll).toEqual({ left: initialScroll.left + 8, top: initialScroll.top });
  await page.mouse.move(from.x + 5, from.y);
  await expect.poll(left).toBeCloseTo(initialLeft + 13);
  await page.mouse.up();
  await expect(writes).toContainText('2026-11-30T16:30:00Z');
  expect(await scroll()).toEqual({ left: initialScroll.left + 8, top: initialScroll.top });
});
