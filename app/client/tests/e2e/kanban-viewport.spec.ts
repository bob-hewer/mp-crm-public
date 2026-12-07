import { test, expect, type Locator } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');

test('personal dashboard edits survive route changes and obey the global Save and Cancel buttons', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const newTab = page.getByRole('tab', { name: 'Новая вкладка' });
  await button('Открыть главную').click();
  for (const action of ['Отмена', 'Сохранить']) {
    await button('Режим редактора').click();
    await expect(button('Сохранить')).toHaveCount(1);
    await button('Меню вкладки Основное').click();
    await page.getByRole('menuitem', { name: 'Добавить вкладку' }).click();
    await button('Открыть таблицу').click();
    await button('Открыть главную').click();
    await expect(newTab).toBeVisible();
    await button(action).click();
    await expect(button('Меню вкладки Основное')).toHaveCount(0);
    if (action === 'Отмена') await expect(newTab).toHaveCount(0);
    else await expect(newTab).toBeVisible();
  }
});

test('dashboard placement swaps widgets, snaps resize, and persists only on save', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html?dashboardGeometry`);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Открыть главную').click();
  const first = page.locator('[data-widget-id="metric-0"]');
  const second = page.locator('[data-widget-id="metric-1"]');
  const cdp = await page.context().newCDPSession(page);
  const savedDashboard = () => page.evaluate(() => sessionStorage.getItem('fixture-dashboard'));
  await expect(first.getByText('41', { exact: true })).toBeVisible();
  await button('Фоновое обновление').click();
  await expect(first.getByText('42', { exact: true })).toBeVisible();
  await expect(first).toHaveCSS('grid-column-start', '1');
  await expect(second).toHaveCSS('grid-column-start', '7');
  expect(await savedDashboard()).toBeNull();

  async function dragFirst() {
    const handle = first.getByRole('button', { name: 'Переместить виджет Первый' });
    const start = (await handle.boundingBox())!;
    const firstBox = (await first.boundingBox())!;
    const secondBox = (await second.boundingBox())!;
    const x = start.x + start.width / 2;
    const y = start.y + start.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + secondBox.x - firstBox.x, y, { steps: 10 });
    await expect(first).toHaveCSS('grid-column-start', '7');
    await expect(second).toHaveCSS('grid-column-start', '1');
  }

  async function foreignCancel() {
    await page.evaluate(() =>
      document.body.dispatchEvent(
        new PointerEvent('pointercancel', { bubbles: true, pointerId: 99, pointerType: 'touch' }),
      ),
    );
  }

  async function releaseOutside() {
    // Release outside without a preceding move that would clear the last valid preview.
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      button: 'left',
      x: 1,
      y: 1,
      clickCount: 1,
    });
    await page.mouse.up();
  }

  async function resizeFirst() {
    const handle = first.getByRole('button', { name: 'Изменить высоту виджета' });
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 72, { steps: 4 });
    await expect(first).toHaveCSS('grid-row-end', 'span 4');
  }

  for (const action of ['Отмена', 'Сохранить']) {
    await button('Настройки виджетов').click();
    await page.getByRole('menuitem', { name: 'Настроить виджеты' }).click();
    if (action === 'Отмена') {
      await dragFirst();
      await foreignCancel();
      await expect(first).toHaveCSS('grid-column-start', '7');
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await expect(first).toHaveCSS('grid-column-start', '1');
      await expect(second).toHaveCSS('grid-column-start', '7');
      await dragFirst();
      await releaseOutside();
      await expect(first).toHaveCSS('grid-column-start', '1');
      await expect(second).toHaveCSS('grid-column-start', '7');
    }
    await dragFirst();
    await page.mouse.up();
    const heightHandle = first.getByRole('button', { name: 'Изменить высоту виджета' });
    if (action === 'Отмена') {
      await resizeFirst();
      await foreignCancel();
      await expect(first).toHaveCSS('grid-row-end', 'span 4');
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await expect(first).toHaveCSS('grid-row-end', 'span 3');
      await resizeFirst();
      await releaseOutside();
      await expect(first).toHaveCSS('grid-row-end', 'span 3');
      await resizeFirst();
      await page.mouse.up();
    } else await heightHandle.press('Shift+ArrowDown');
    await expect(first).toHaveCSS('grid-row-end', 'span 4');
    await expect(second).toHaveCSS('grid-row-end', 'span 3');
    expect(await savedDashboard()).toBeNull();
    await button(action).click();
    await expect(button('Сохранить')).toHaveCount(0);
    if (action === 'Отмена') {
      await expect(first).toHaveCSS('grid-column-start', '1');
      await expect(first).toHaveCSS('grid-row-end', 'span 3');
      expect(await savedDashboard()).toBeNull();
    } else {
      const saved = JSON.parse((await savedDashboard())!);
      expect(saved.tabs[0].widgets).toMatchObject([
        { id: 'metric-1', x: 0, y: 0, width: 6, height: 1.5 },
        { id: 'metric-0', x: 6, y: 0, width: 6, height: 2 },
      ]);
      await button('Открыть таблицу').click();
      await button('Открыть главную').click();
      await expect(first).toHaveCSS('grid-column-start', '7');
      await expect(first).toHaveCSS('grid-row-end', 'span 4');
    }
  }
});

async function dashboardWidgetBounds(canvas: Locator) {
  return canvas.evaluate((element) => {
    const area = element.getBoundingClientRect();
    return [...element.querySelectorAll<HTMLElement>(':scope > [data-widget-id]')].map((widget) => {
      const box = widget.getBoundingClientRect();
      return {
        id: widget.dataset.widgetId,
        left: box.left - area.left,
        top: box.top - area.top,
        bottom: box.bottom - area.top,
        width: box.width,
        available: area.width,
      };
    });
  });
}

async function expectStackedDashboard(canvas: Locator) {
  await expect
    .poll(async () => (await dashboardWidgetBounds(canvas)).map(({ id }) => id))
    .toEqual(['metric', 'chart', 'activity', 'records']);
  await expect
    .poll(async () => {
      const bounds = await dashboardWidgetBounds(canvas);
      return bounds.every(
        ({ left, top, width, available }, index) =>
          Math.abs(left) < 0.5 &&
          Math.abs(width - available) < 0.5 &&
          (index === 0 || top > bounds[index - 1]!.bottom),
      );
    })
    .toBe(true);
}

for (const theme of ['light', 'dark']) {
  test(`dashboard stacks each widget across a narrow desktop window in ${theme} mode`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html?dashboardStack&${theme}`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const dashboard = page.locator('.page--dashboard');
    const canvas = dashboard.locator('.board-tab-panel > .widget-canvas');
    const metric = canvas.locator('[data-widget-id="metric"]');
    await expect(metric.locator('.analytics-widget__metric')).toBeVisible();
    await expect(
      canvas.locator('[data-widget-id="chart"] .analytics-chart__plot svg'),
    ).toBeVisible();
    await expect(canvas.locator('[data-widget-id="activity"] .analytics-activity')).toBeVisible();
    await expect(
      canvas.locator('[data-widget-id="records"]').getByText('Проверка контекста'),
    ).toBeVisible();
    const wide = await dashboardWidgetBounds(canvas);
    const positioned = new Map(wide.map((item) => [item.id, item]));
    expect(positioned.get('metric')!.top).toBe(positioned.get('chart')!.top);
    expect(positioned.get('metric')!.left).toBeLessThan(positioned.get('chart')!.left);
    expect(positioned.get('activity')!.top).toBe(positioned.get('records')!.top);
    expect(positioned.get('activity')!.left).toBeLessThan(positioned.get('records')!.left);

    await dashboard.getByRole('button', { name: 'Настройки виджетов' }).click();
    await page.getByRole('menuitem', { name: 'Настроить виджеты' }).click();
    const grip = metric.locator('.widget-move-handle');
    await expect(grip).toBeVisible();
    await page.setViewportSize({ width: 650, height: 900 });
    await expectStackedDashboard(canvas);
    await expect(grip).toHaveCount(0);
    await expect(metric.locator('.widget-menu-trigger')).toBeVisible();

    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(grip).toBeVisible();
    await expect.poll(() => dashboardWidgetBounds(canvas)).toEqual(wide);
    await dashboard.getByRole('button', { name: 'Отмена', exact: true }).click();
    expect(await page.evaluate(() => sessionStorage.getItem('fixture-dashboard'))).toBeNull();
    expect(errors).toEqual([]);
  });
}

test('dashboard stacks at a wide viewport in the mobile interface', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html?dashboardStack&dark&mobile`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const canvas = page.locator('.page--dashboard .board-tab-panel > .widget-canvas');
  await expect(canvas.locator(':scope > [data-widget-id]')).toHaveCount(4);
  expect((await canvas.boundingBox())!.width).toBeGreaterThan(720);
  await expectStackedDashboard(canvas);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectStackedDashboard(canvas);
  const phone = (await canvas.boundingBox())!;
  expect(phone.x + phone.width).toBeLessThanOrEqual(390);
});

test('switching the dashboard to one column cancels an active desktop placement preview', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html?dashboardGeometry`);
  await page.getByRole('button', { name: 'Открыть главную' }).click();
  await page.getByRole('button', { name: 'Настройки виджетов' }).click();
  await page.getByRole('menuitem', { name: 'Настроить виджеты' }).click();
  const first = page.locator('[data-widget-id="metric-0"]');
  const second = page.locator('[data-widget-id="metric-1"]');
  const handle = first.getByRole('button', { name: 'Переместить виджет Первый' });
  const start = (await handle.boundingBox())!;
  const shift = (await second.boundingBox())!.x - (await first.boundingBox())!.x;
  const x = start.x + start.width / 2;
  const y = start.y + start.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + shift, y, { steps: 10 });
  await expect(first).toHaveCSS('grid-column-start', '7');
  await expect(page.locator('.widget-drag-ghost')).toBeVisible();

  await page.setViewportSize({ width: 650, height: 900 });
  await expect(page.locator('.page--dashboard .widget-layout')).toHaveAttribute(
    'data-presentation',
    'compact',
  );
  await expect(page.locator('.widget-drag-ghost')).toHaveCount(0);
  await page.mouse.up();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(first).toHaveCSS('grid-column-start', '1');
  await expect(second).toHaveCSS('grid-column-start', '7');
  expect(await page.evaluate(() => sessionStorage.getItem('fixture-dashboard'))).toBeNull();
});

test('client update requires reload even with a dirty open card', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'onLine', { get: () => false });
  });
  let revision = 'fixture';
  await page.route('**/client-revision.json', (route) => route.fulfill({ json: { revision } }));
  const initialCheck = page.waitForResponse('**/client-revision.json');
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html?client-update`);
  expect((await initialCheck).ok()).toBe(true);
  await page
    .locator('.records-workspace-toolbar')
    .getByRole('button', { name: /^(create|создать)$/i })
    .click();
  const title = page.locator('.docked-record-pane .record-title-field').getByRole('textbox');
  await title.fill('Unpublished draft');
  revision = 'second';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const modal = page.getByRole('dialog', { name: 'Приложение обновлено' });
  await expect(modal.getByRole('button')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.mouse.click(1, 1);
  await expect(modal).toBeVisible();
  const prompts: string[] = [];
  page.on('dialog', async (dialog) => {
    prompts.push(dialog.type());
    await dialog.accept();
  });
  revision = 'fixture';
  await Promise.all([
    page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame()),
    modal.getByRole('button', { name: 'Перезагрузить' }).click(),
  ]);
  await expect(modal).toHaveCount(0);
  expect(prompts).toEqual([]);
});

test('table, board and calendar use header actions to discard or submit the creation form', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const toolbar = page.locator('.records-workspace-toolbar');
  const create = toolbar.getByRole('button', { name: /^(create|создать)$/i });
  for (const view of ['table', 'kanban', 'calendar']) {
    if (view !== 'table')
      await toolbar
        .getByRole('button', {
          name: view === 'kanban' ? /^(kanban|канбан|доска)$/i : /^(calendar|календарь)$/i,
        })
        .click();
    await create.click();
    const card = page
      .locator(
        view === 'calendar'
          ? '[role="dialog"] .record-workspace'
          : '.docked-record-pane .record-workspace',
      )
      .last();
    const header = card.locator('.record-workspace-header');
    const title = card.locator('.record-title-field').getByRole('textbox');
    await title.fill('Discarded draft');
    await expect(card.locator('form button[type="submit"]')).toHaveCount(0);
    await header.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(title).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem('fixture-created-record'))).toBeNull();
    await create.click();
    await expect(title).not.toHaveValue('Discarded draft');
    if (view === 'calendar') {
      await title.fill('Calendar creation');
      await header.getByRole('button', { name: /^(save|сохранить)$/i }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(
        await page.evaluate(() => JSON.parse(sessionStorage.getItem('fixture-created-record')!)),
      ).toMatchObject({
        values: { name: 'Calendar creation' },
      });
    } else await header.getByRole('button', { name: 'Отмена', exact: true }).click();
  }
});

test('returning from the table shows kanban columns in their final positions immediately', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  const toolbar = page.locator('.records-workspace-toolbar');
  const kanban = toolbar.getByRole('button', { name: /^(kanban|канбан|доска)$/i });
  const table = toolbar.getByRole('button', { name: /^(table|таблица)$/i });

  for (let visit = 0; visit < 2; visit++) {
    // Capture the first displayed frames instead of querying after Playwright settles the view.
    const transforms = page.evaluate(
      () =>
        new Promise<string[]>((resolve) => {
          function sample() {
            const columns = [...document.querySelectorAll('.kanban-board .kanban-column')];
            if (!columns[0]?.getClientRects().length) {
              requestAnimationFrame(sample);
              return;
            }
            requestAnimationFrame(() =>
              resolve(columns.map((column) => getComputedStyle(column).transform)),
            );
          }
          requestAnimationFrame(sample);
        }),
    );
    await kanban.click();
    await expect(page.locator('.kanban-card').first()).toBeVisible();
    expect(await transforms).toEqual(['none', 'none', 'none']);
    await table.click();
    await expect(page.locator('.kanban-board')).toBeHidden();
  }
});

test('long kanban columns retain a focused card while moving the content window', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html?kanbanRows=80`);
  await page
    .locator('.records-workspace-toolbar')
    .getByRole('button', { name: /^(kanban|канбан|доска)$/i })
    .click();
  const lane = page.locator('[data-kanban-option="todo"] .kanban-cards');
  const cards = lane.locator('.kanban-card');
  await expect(lane.locator('[data-kanban-record]')).toHaveCount(80);
  await expect.poll(() => cards.count()).toBeGreaterThan(4);
  expect(await cards.count()).toBeLessThan(25);
  expect(
    await cards.evaluateAll(
      (elements) => new Set(elements.map((element) => element.getBoundingClientRect().height)).size,
    ),
  ).toBeGreaterThan(1);

  const initiallyMounted = await cards.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-kanban-record')),
  );
  const first = cards.first();
  await first.focus();
  await expect(first).toBeFocused();
  await lane.evaluate((element) => (element.scrollTop = 1900));
  await expect.poll(() => lane.evaluate((element) => element.scrollTop)).toBeGreaterThan(1750);
  await expect
    .poll(() =>
      lane.evaluate((element, initial) => {
        const viewport = element.getBoundingClientRect();
        return [...element.querySelectorAll('.kanban-card')].some((card) => {
          const box = card.getBoundingClientRect();
          return (
            !initial.includes(card.getAttribute('data-kanban-record')) &&
            box.bottom > viewport.top &&
            box.top < viewport.bottom
          );
        });
      }, initiallyMounted),
    )
    .toBe(true);
  await expect(lane.locator('[data-kanban-record]')).toHaveCount(80);
  expect(await cards.count()).toBeLessThan(25);
  await expect(first).toBeFocused();
  expect(errors).toEqual([]);
});

test('kanban and calendar share rounded corners and equal side and bottom insets while the overlay scrollbar stays synchronized', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/**', async (route) => {
    errors.push(`Unexpected fixture request: ${new URL(route.request().url()).pathname}`);
    await route.abort();
  });
  await page.setViewportSize({ width: 640, height: 700 });
  await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html`);
  await page.getByRole('button', { name: 'Тест перехода с открытой формой' }).click();
  const board = page.locator('.kanban-board');
  await expect(board.locator('.kanban-column')).toHaveCount(3);
  await expect(board.locator('.kanban-card')).toHaveCount(3);
  const headers = board.locator('.kanban-draggable-header');
  const labels = () =>
    board
      .locator('[data-kanban-option]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-kanban-option')));
  const original = await labels();
  const first = await headers.nth(0).boundingBox();
  const second = await headers.nth(1).boundingBox();
  expect(first).toBeTruthy();
  expect(second).toBeTruthy();
  await page.mouse.move(first!.x + 16, first!.y + 13);
  await page.mouse.down();
  await page.mouse.move(second!.x + 30, second!.y + 13, { steps: 7 });
  await expect.poll(labels).toEqual([original[1], original[0], ...original.slice(2)]);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect.poll(labels).toEqual(original);
  // Reuse the real record-list fixture inside the application's viewport shell.
  await page.evaluate(() => {
    const list = document.querySelector('.object-list-page')!;
    const shell = document.createElement('section');
    shell.className = 'app-main';
    shell.innerHTML =
      '<header class="app-header">Kanban viewport</header><div class="app-body"><main class="app-content"><div></div></main></div>';
    shell.querySelector('.app-content > div')!.append(list);
    document.body.replaceChildren(shell);
  });
  const scroll = board.locator('.kanban-scroll');
  const overlay = board.getByRole('region', { name: 'Прокрутка канбана по горизонтали' });
  await expect(overlay).toBeVisible();
  await expect
    .poll(() =>
      board.evaluate((element) => {
        const parent = element.parentElement!;
        const bottom = parent.getBoundingClientRect().top + parent.clientTop + parent.clientHeight;
        return [...element.querySelectorAll('.kanban-column')].map(
          (column) => column.getBoundingClientRect().bottom - bottom,
        );
      }),
    )
    .toEqual([-10, -10, -10]);
  expect(
    await board.evaluate(
      (element) =>
        element.getBoundingClientRect().left -
        element.closest('.app-content')!.getBoundingClientRect().left,
    ),
  ).toBe(10);
  await expect(board).toHaveCSS('border-radius', '7px');
  for (const column of await board.locator('.kanban-column').all())
    await expect(column).toHaveCSS('border-radius', '7px');
  expect(
    await scroll.evaluate((element) =>
      element instanceof HTMLElement ? element.offsetHeight - element.clientHeight : NaN,
    ),
  ).toBe(0);
  expect(
    await overlay.evaluate(
      (element) =>
        element.getBoundingClientRect().bottom -
        element.parentElement!.getBoundingClientRect().bottom,
    ),
  ).toBe(0);

  await overlay.evaluate((element) => {
    element.scrollLeft = 80;
  });
  await expect.poll(() => scroll.evaluate((element) => element.scrollLeft)).toBe(80);
  const synchronizedScrollEnd = overlay.evaluate(
    (element) =>
      new Promise<void>((resolve) =>
        element.addEventListener('scrollend', () => resolve(), { once: true }),
      ),
  );
  await scroll.evaluate((element) => {
    element.scrollLeft = 40;
  });
  await synchronizedScrollEnd;
  await expect.poll(() => overlay.evaluate((element) => element.scrollLeft)).toBe(40);
  await overlay.focus();
  const keyboardScrollEnd = overlay.evaluate(
    (element) =>
      new Promise<void>((resolve) =>
        element.addEventListener('scrollend', () => resolve(), { once: true }),
      ),
  );
  await overlay.press('ArrowRight');
  await keyboardScrollEnd;
  await expect.poll(() => scroll.evaluate((element) => element.scrollLeft)).toBeGreaterThan(40);
  await overlay.evaluate((element) => {
    element.scrollLeft = 0;
    element.blur();
  });
  await expect.poll(() => scroll.evaluate((element) => element.scrollLeft)).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('kanban-viewport-overflow.png') });

  const cards = board.locator('.kanban-cards').first();
  await cards.locator('.kanban-card').evaluateAll((elements) => {
    for (const element of elements) (element as HTMLElement).style.minHeight = '500px';
  });
  await cards.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect
    .poll(() =>
      cards.evaluate((element) =>
        Math.abs(
          element.querySelector('.kanban-card:last-child')!.getBoundingClientRect().bottom -
            element.getBoundingClientRect().bottom,
        ),
      ),
    )
    .toBeLessThan(1);
  await page.setViewportSize({ width: 1920, height: 700 });
  await expect(overlay).toBeHidden();
  await expect
    .poll(() =>
      board
        .locator('.kanban-column')
        .first()
        .evaluate((element) => element.getBoundingClientRect().bottom),
    )
    .toBe(690);
  await page.getByRole('button', { name: 'Календарь', exact: true }).click();
  const calendar = page.locator('.crm-calendar-surface');
  await expect(calendar).toBeVisible();
  await expect(calendar).toHaveCSS('border-radius', '7px');
  const calendarInsets = () =>
    calendar.evaluate((element) => {
      const parent = element.closest('.records-split__list')!;
      // The backlog controls share the calendar's horizontal space. Measure the complete view.
      const calendarView = element.closest('.crm-calendar')!;
      const viewport = element.closest('.app-content')!;
      const rect = element.getBoundingClientRect();
      return {
        left: calendarView.getBoundingClientRect().left - viewport.getBoundingClientRect().left,
        bottom:
          parent.getBoundingClientRect().top + parent.clientTop + parent.clientHeight - rect.bottom,
      };
    });
  await expect.poll(calendarInsets).toEqual({ left: 10, bottom: 10 });
  await page.screenshot({ path: testInfo.outputPath('calendar-viewport-insets.png') });
  await page.locator('.object-list-page').evaluate((element) => {
    if (element instanceof HTMLElement) element.style.setProperty('--records-view-gap', '14px');
  });
  await expect.poll(calendarInsets).toEqual({ left: 14, bottom: 14 });
  await page.getByRole('button', { name: 'Канбан', exact: true }).click();
  await expect
    .poll(() =>
      board.evaluate((element) => {
        const parent = element.parentElement!;
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left - element.closest('.app-content')!.getBoundingClientRect().left,
          bottom:
            parent.getBoundingClientRect().top +
            parent.clientTop +
            parent.clientHeight -
            rect.bottom,
        };
      }),
    )
    .toEqual({ left: 14, bottom: 14 });
  expect(errors).toEqual([]);
});
