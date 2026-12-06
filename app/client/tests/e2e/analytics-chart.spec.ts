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
  const box = await mark.boundingBox();
  expect(box).toBeTruthy();
  return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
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
  await load(page, 'chart=column&data=long');
  await page.locator('#before').click();
  const plot = page.locator('.analytics-chart__plot');
  await expect(plot.locator('svg')).toHaveAttribute('viewBox', '0 0 104 65');
  const { x, y } = await visibleMarkPoint(plot, '#6366f1');
  await page.mouse.move(x, y);
  const tooltip = plot.locator('.analytics-chart-library-tooltip');
  await expect(tooltip).toContainText('Очень длинная подпись категории для узкого виджета');
  await expect(tooltip).toContainText('10,00 EUR');
  const card = tooltip.locator('.analytics-chart-tooltip__content');
  await expect(card).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(card).toHaveCSS('border-top-width', '1px');
  await expect(card).toHaveCSS('border-top-style', 'solid');
  await expect(card).toHaveCSS('padding', '6px 10px');
  await expect(card).toHaveCSS('font-size', '12px');
  await expect(card).toHaveCSS('max-width', '88px');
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
  await load(page, 'chart=column&data=long&width=160&height=38');
  const plot = page.locator('.analytics-chart__plot');
  await expect(plot.locator('svg')).toHaveAttribute('viewBox', '0 0 160 38');
  const { x, y } = await visibleMarkPoint(plot, '#6366f1');
  await page.mouse.move(x, y);
  const card = plot.locator('.analytics-chart-library-tooltip .analytics-chart-tooltip__content');
  const value = card.locator('strong');
  await expect(value).toHaveText('10,00 EUR');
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
