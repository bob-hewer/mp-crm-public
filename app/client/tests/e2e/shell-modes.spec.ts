import { test, expect } from '@playwright/test';

const fixture = process.env['MP_CRM_SHELL_FIXTURE_URL'];
test.skip(!fixture, 'Requires an isolated Vite fixture server');

test('four application modes share a gapless plate, use distinct colors and keep navigation in the main sidebar', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/shell-modes.html`);
  const plate = page.getByRole('navigation', { name: 'Режимы приложения' });
  await expect(plate.getByRole('link')).toHaveCount(4);
  const colors: string[] = [];
  for (const name of ['CRM', 'Задачи', 'Корзина', 'Настройки']) {
    const link = plate.getByRole('link', { name, exact: true });
    await link.click();
    await expect(link).toHaveAttribute('aria-current', 'page');
    await expect(plate.locator('[aria-current="page"]')).toHaveCount(1);
    colors.push(
      await link.evaluate(async (element) => {
        // Read the settled state rather than a transitional frame between two modes.
        void getComputedStyle(element).backgroundColor;
        await Promise.all(element.getAnimations().map((animation) => animation.finished));
        return getComputedStyle(element).backgroundColor;
      }),
    );
  }
  expect(new Set(colors).size).toBe(4);
  await expect(
    page.locator('aside').getByRole('navigation', { name: 'Разделы настроек' }),
  ).toBeVisible();
  await expect(
    page.locator('main').getByRole('navigation', { name: 'Разделы настроек' }),
  ).toHaveCount(0);
  await expect(page.locator('.settings-shell nav')).toHaveCount(0);
  const geometry = await plate.evaluate((element) => ({
    gap: getComputedStyle(element).gap,
    radius: getComputedStyle(element).borderTopLeftRadius,
    items: Array.from(element.querySelectorAll('a')).map((item) => ({
      rect: item.getBoundingClientRect().toJSON(),
      radius: getComputedStyle(item).borderTopLeftRadius,
    })),
  }));
  expect(geometry.gap).toBe('0px');
  expect(parseFloat(geometry.radius)).toBeGreaterThan(0);
  expect(geometry.items.every((item) => item.radius === '0px')).toBe(true);
  for (let index = 1; index < 3; index++) {
    expect(geometry.items[index]!.rect['y']).toBeCloseTo(geometry.items[0]!.rect['y'], 1);
    expect(geometry.items[index]!.rect['x']).toBeCloseTo(
      geometry.items[index - 1]!.rect['right'],
      1,
    );
  }
  expect(geometry.items[3]!.rect['y']).toBeCloseTo(geometry.items[0]!.rect['bottom'], 1);
  expect(geometry.items[3]!.rect['right']).toBeCloseTo(geometry.items[2]!.rect['right'], 1);
  await page.screenshot({ path: info.outputPath('settings-navigation.png'), fullPage: true });
  await plate.getByRole('link', { name: 'Корзина', exact: true }).click();
  const trash = page.locator('aside').getByRole('navigation', { name: 'Корзина', exact: true });
  await expect(trash.getByRole('link')).toHaveText(['Все', 'CRM', 'Задачи']);
  await trash.getByRole('link', { name: 'Задачи', exact: true }).click();
  await expect(trash.locator('[aria-current="page"]')).toHaveText('Задачи');
  await page.locator('aside').evaluate((element) => {
    element.style.width = '176px';
  });
  await expect
    .poll(() => plate.evaluate((element) => element.scrollWidth <= element.clientWidth))
    .toBe(true);
  await page.screenshot({ path: info.outputPath('trash-navigation-narrow.png'), fullPage: true });
  expect(errors).toEqual([]);
});
