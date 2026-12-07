import { test, expect, type Locator, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_ANALYTICS_FIXTURE_URL'];
test.skip(!fixture, 'Requires the Vite analytics fixture');

const rows = [
  { group: 'Положительная', value: '10', rows: 1, nonNull: 1 },
  { group: 'Пустая мера', value: null, rows: 1, nonNull: 0 },
  { group: 'Нулевая', value: '0', rows: 1, nonNull: 1 },
  { group: 'Отрицательная', value: '-5', rows: 1, nonNull: 1 },
];

async function load(page: Page, query: string) {
  const requests: { path: string; data: unknown }[] = [];
  await page.routeWebSocket('**/api/live*', () => {});
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/aggregate')) {
      requests.push({ path, data: route.request().postDataJSON() });
      return route.fulfill({
        json: {
          items: query.includes('data=empty') ? [] : rows,
          truncated: false,
          dependencies: ['WorkItem'],
        },
      });
    }
    if (path.endsWith('/planning-metric')) {
      const data = route.request().postDataJSON();
      requests.push({ path, data });
      const items =
        data.metric === 'arrived'
          ? [
              {
                group: '2026-09-01',
                value: 3,
                filters: [{ field: 'name', op: 'eq', value: 'September' }],
              },
              {
                group: '2026-10-01',
                value: 0,
                filters: [{ field: 'name', op: 'eq', value: 'October' }],
              },
            ]
          : [{ group: null, value: 1, filters: [] }];
      return route.fulfill({ json: { items, asOf: '2026-12-06T00:00:00Z' } });
    }
    if (path.endsWith('/presets')) {
      return route.fulfill({ json: { items: [], canManageShared: false } });
    }
    if (path.startsWith('/api/ui/translations/')) {
      return route.fulfill({ json: { locale: path.split('/').at(-1), common: {}, entities: {} } });
    }
    return route.fulfill({ status: 404, json: { error: 'Fixture route unavailable' } });
  });
  await page.goto(fixture + '/tests/fixtures/analytics-chart.html?' + query);
  return requests;
}

async function visibleMarkPoint(plot: Locator, color: string) {
  const mark = plot
    .locator(`svg :is(rect, path, circle, line):is([fill="${color}"], [stroke="${color}"])`)
    .first();
  await expect(mark).toBeAttached();
  return mark.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const viewport = document.documentElement;
    const left = Math.max(0, box.left);
    const right = Math.min(viewport.clientWidth, box.right);
    const top = Math.max(0, box.top);
    const bottom = Math.min(viewport.clientHeight, box.bottom);
    if (left >= right || top >= bottom) throw new Error('Chart mark is outside the viewport');
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  });
}

async function expectTextFullyVisible(text: Locator, message: string) {
  await expect.soft
    .poll(
      () =>
        text.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const textRects = Array.from(range.getClientRects());
          const viewport = document.documentElement;
          const card = element
            .closest('.analytics-chart-tooltip__content')!
            .getBoundingClientRect();
          let left = Math.max(0, card.left);
          let top = Math.max(0, card.top);
          let right = Math.min(viewport.clientWidth, card.right);
          let bottom = Math.min(viewport.clientHeight, card.bottom);
          for (let parent: Element | null = element; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            const box = parent.getBoundingClientRect();
            if (style.overflowX !== 'visible') {
              left = Math.max(left, box.left);
              right = Math.min(right, box.right);
            }
            if (style.overflowY !== 'visible') {
              top = Math.max(top, box.top);
              bottom = Math.min(bottom, box.bottom);
            }
            // A native popover paints in the top layer, outside its DOM ancestors' clips.
            if (parent.matches(':popover-open')) break;
          }
          return (
            textRects.length > 0 &&
            textRects.every(
              (rect) =>
                rect.left >= left - 0.5 &&
                rect.top >= top - 0.5 &&
                rect.right <= right + 0.5 &&
                rect.bottom <= bottom + 0.5,
            )
          );
        }),
      { message },
    )
    .toBe(true);
}

for (const kind of ['bar', 'column', 'line', 'donut']) {
  test(kind + ' hovers and selects its source group with a real pointer', async ({ page }) => {
    await load(page, 'chart=' + kind);
    const plot = page.locator('.analytics-chart__plot');
    const { x, y } = await visibleMarkPoint(plot, '#6366f1');
    await page.mouse.move(x, y);
    const tooltip = plot.locator('.analytics-chart-library-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('10,00 EUR');
    await page.mouse.click(x, y);
    await expect(page.locator('#events')).toHaveText('[0]');
    await page.locator('#after').hover();
    await expect(tooltip).toBeHidden();
  });
}

test('selects a zero measure across the visible baseline tick', async ({ page }) => {
  await load(page, 'chart=bar');
  const plot = page.locator('.analytics-chart__plot');
  const tick = plot.locator('svg line[stroke="#10b981"]');
  await expect(tick).toBeAttached();
  const box = await tick.boundingBox();
  expect(box?.height).toBeGreaterThan(10);
  const x = box!.x;
  const y = box!.y + box!.height / 4;
  await page.mouse.move(x, y);
  const tooltip = plot.locator('.analytics-chart-library-tooltip');
  await expect(tooltip).toContainText('Нулевое значение');
  await expect(tooltip).toContainText('0,00 EUR');
  await page.mouse.click(x, y);
  await expect(page.locator('#events')).toHaveText('[3]');
});

test('resizes a column chart and keeps the formatted tooltip inside a compact plot', async ({
  page,
}) => {
  await load(page, 'chart=column&data=compact');
  await page.locator('#before').click();
  const plot = page.locator('.analytics-chart__plot');
  await expect(plot.locator('svg')).toHaveAttribute('viewBox', '0 0 104 65');
  const { x, y } = await visibleMarkPoint(plot, '#6366f1');
  await page.mouse.move(x, y);
  const tooltip = plot.locator('.analytics-chart-library-tooltip');
  await expect(tooltip).toContainText('Итог');
  await expect(tooltip).toContainText('1,00 EUR');
  const card = tooltip.locator('.analytics-chart-tooltip__content');
  await expect(card).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(card).toHaveCSS('border-top-width', '1px');
  await expect(card).toHaveCSS('border-top-style', 'solid');
  await expect(card).toHaveCSS('padding', '6px 10px');
  await expect(card).toHaveCSS('font-size', '12px');
  await expect(card).toHaveCSS('max-width', '88px');
  await expectTextFullyVisible(card.locator('span'), 'the compact label is visible');
  await expectTextFullyVisible(card.locator('strong'), 'the compact amount is visible');
  await expect
    .poll(async () => {
      const [frame, box] = await Promise.all([plot.boundingBox(), card.boundingBox()]);
      return Boolean(
        frame &&
        box &&
        box.x >= frame.x &&
        box.y >= frame.y &&
        box.x + box.width <= frame.x + frame.width + 0.1 &&
        box.y + box.height <= frame.y + frame.height + 0.1,
      );
    })
    .toBe(true);
});

test('keeps the complete formatted value visible in a half-height chart', async ({ page }) => {
  await load(page, 'chart=column&data=compact&width=160&height=38');
  const plot = page.locator('.analytics-chart__plot');
  await expect(plot.locator('svg')).toHaveAttribute('viewBox', '0 0 160 38');
  const { x, y } = await visibleMarkPoint(plot, '#6366f1');
  await page.mouse.move(x, y);
  const card = plot.locator('.analytics-chart-library-tooltip .analytics-chart-tooltip__content');
  const value = card.locator('strong');
  await expect(value).toHaveText('1,00 EUR');
  await expect
    .poll(async () =>
      value.evaluate((element) => {
        const valueBounds = element.getBoundingClientRect();
        const cardBounds = element.parentElement!.getBoundingClientRect();
        const plotBounds = element.closest('.analytics-chart__plot')!.getBoundingClientRect();
        return (
          element.scrollWidth <= element.clientWidth &&
          valueBounds.left >= cardBounds.left &&
          valueBounds.right <= cardBounds.right &&
          valueBounds.top >= cardBounds.top &&
          valueBounds.bottom <= cardBounds.bottom &&
          cardBounds.top >= plotBounds.top &&
          cardBounds.bottom <= plotBounds.bottom
        );
      }),
    )
    .toBe(true);
});

for (const [width, height, data, value] of [
  [320, 160, 'currency', '1\u00a0234\u00a0567\u00a0890\u00a0123,45\u00a0EUR'],
  [104, 65, 'currency', '1\u00a0234\u00a0567\u00a0890\u00a0123,45\u00a0EUR'],
  [160, 38, 'duration', '114311 д, 20 ч, 13 м'],
] as const) {
  test(`shows the complete label and ${data} tooltip in a ${width}×${height} chart`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 340, height: 190 });
    await load(page, `chart=column&data=${data}&width=${width}&height=${height}`);
    await page.addStyleTag({ content: '#chart-frame { margin-inline-start: auto; }' });
    const plot = page.locator('.analytics-chart__plot');
    await expect(plot.locator('svg')).toHaveAttribute('viewBox', `0 0 ${width} ${height}`);
    const { x, y } = await visibleMarkPoint(plot, '#6366f1');
    await page.mouse.move(x, y);
    const tooltip = page.locator('.analytics-chart-library-tooltip');
    const card = tooltip.locator('.analytics-chart-tooltip__content');
    const label = card.locator('span');
    const amount = card.locator('strong');
    await expect(label).toHaveText('Очень длинная подпись категории для узкого виджета');
    await expect(amount).toHaveText(value);
    await expect(tooltip).toHaveCSS('position', width === 320 ? 'absolute' : 'fixed');
    await expectTextFullyVisible(label, 'the complete label is visible');
    await expectTextFullyVisible(amount, 'the complete formatted value is visible');
    await page.mouse.click(x, y);
    await expect(page.locator('#events')).toHaveText('[0]');
    await page.locator('#after').hover();
    await expect(tooltip).toBeHidden();
  });
}

test('shows complete tooltip text when the plot extends past the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 190 });
  await load(page, 'chart=bar&data=currency&width=320&height=160');
  await page.addStyleTag({
    content: 'html { overflow-x: clip; } #chart-frame { transform: translateX(230px); }',
  });
  const plot = page.locator('.analytics-chart__plot');
  const { x, y } = await visibleMarkPoint(plot, '#6366f1');
  await page.mouse.move(x, y);
  const tooltip = page.locator('.analytics-chart-library-tooltip');
  const label = tooltip.locator('.analytics-chart-tooltip__content > span');
  const value = tooltip.locator('.analytics-chart-tooltip__content > strong');
  await expect(label).toHaveText('Очень длинная подпись категории для узкого виджета');
  await expect(value).toHaveText('1\u00a0234\u00a0567\u00a0890\u00a0123,45\u00a0EUR');
  await expect(tooltip).toHaveCSS('position', 'fixed');
  await expectTextFullyVisible(label, 'the complete label is inside the viewport');
  await expectTextFullyVisible(value, 'the complete amount is inside the viewport');
  await page.mouse.click(x, y);
  await expect(page.locator('#events')).toHaveText('[0]');
});

test('allows Enter and Space for groups with no drawable mark', async ({ page }) => {
  await load(page, 'chart=donut');
  const missing = page.getByRole('button', { name: 'Значение отсутствует: Нет данных' });
  await expect(missing).toBeVisible();
  await page.locator('#before').focus();
  for (let index = 0; index < 3; index++) await page.keyboard.press('Tab');
  await expect(missing).toBeFocused();
  await expect(missing).toHaveCSS('outline-style', 'solid');
  await expect(page.getByRole('tooltip')).toContainText('Нет данных');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Нулевое значение: 0,00 EUR' })).toBeFocused();
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  await expect(
    page.getByRole('button', { name: 'Отрицательное значение: −5,00 EUR' }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#events')).toHaveText('[2,3,4]');
});

test('keeps focus and selection with a visible legend', async ({ page }) => {
  await load(page, 'chart=donut&below');
  const legend = page.getByRole('list', { name: 'Легенда' });
  await expect(legend).toContainText('Нет данных');
  const missing = page.getByRole('button', { name: 'Значение отсутствует: Нет данных' });
  await expect(missing).toBeVisible();
  await page.locator('#before').focus();
  for (let index = 0; index < 3; index++) await page.keyboard.press('Tab');
  await expect(missing).toBeFocused();
  await expect(missing).toHaveCSS('outline-style', 'solid');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.locator('#events')).toHaveText('[2]');
});

for (const acl of [false, true]) {
  test(
    acl
      ? 'cannot drill down through a nonfilterable group'
      : 'drills down with the source filters and selected group',
    async ({ page }) => {
      const requests = await load(page, 'mode=widget&chart=bar' + (acl ? '&acl' : ''));
      const plot = page.locator('.analytics-chart__plot');
      const { x, y } = await visibleMarkPoint(plot, '#6366f1');
      await page.mouse.click(x, y);
      expect(requests).toContainEqual({
        path: '/api/analytics/WorkItem/aggregate',
        data: {
          aggregate: 'sum',
          field: 'points',
          groupBy: 'name',
          filters: [{ field: 'points', op: 'gt', value: '-10' }],
        },
      });
      if (acl) {
        await expect(page.locator('#route')).toHaveText('');
        await expect(plot.getByRole('button')).toHaveCount(0);
      } else {
        await expect
          .poll(async () => JSON.parse((await page.locator('#route').innerText()) || '{}'))
          .toMatchObject({
            path: '/records/WorkItem',
            filters: [
              { field: 'points', op: 'gt', value: '-10' },
              { field: 'name', op: 'eq', value: 'Положительная' },
            ],
          });
      }
    },
  );
}

test('task metrics renders a real column and opens the returned month filter', async ({ page }) => {
  const requests = await load(page, 'mode=tasks&width=360&height=300');
  await page.getByRole('combobox').click();
  await page.getByRole('option', { name: 'Поступившие задачи' }).click();
  const plot = page.locator('.analytics-chart__plot');
  const { x, y } = await visibleMarkPoint(plot, '#6366f1');
  await expect(plot).toBeVisible();
  await page.mouse.click(x, y);
  await expect(page.locator('#opened')).toHaveText('1');
  await expect
    .poll(async () => JSON.parse((await page.locator('#route').innerText()) || '{}'))
    .toMatchObject({
      path: '/tasks/all',
      filters: [{ field: 'name', op: 'eq', value: 'September' }],
    });
  expect(requests).toContainEqual({
    path: '/api/analytics/Task/planning-metric',
    data: expect.objectContaining({
      metric: 'arrived',
      bucket: 'month',
      timeZone: 'Europe/Moscow',
    }),
  });
});
