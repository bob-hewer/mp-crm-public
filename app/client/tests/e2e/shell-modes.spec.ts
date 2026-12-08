import { devices, test, expect } from '@playwright/test';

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

test('settings use the compact or wide layout and keep the standard left gutter', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/shell-modes.html`);
  await page
    .getByRole('navigation', { name: 'Режимы приложения' })
    .getByRole('link', { name: 'Настройки' })
    .click();
  const nav = page.getByRole('navigation', { name: 'Разделы настроек' });
  await nav.locator('a[href="/settings/general"]').click();
  const content = page.locator('#settings-content');
  await expect(content.locator('.page')).toBeVisible();
  expect(
    await content.locator('.page').evaluate((element) => {
      const { paddingLeft, paddingRight } = getComputedStyle(element);
      return {
        gutter: paddingLeft,
        width: element.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight),
      };
    }),
  ).toEqual({ gutter: '10px', width: 640 });

  await nav.locator('a[href="/settings/entity-manager"]').click();
  await expect(content).toHaveCSS('width', '1280px');
});

for (const viewport of [
  { width: 350, height: 696 },
  { width: 712, height: 400 },
]) {
  test.describe(`task workspace on a ${viewport.width}px phone`, () => {
    const { userAgent, isMobile, hasTouch } = devices['Pixel 7'];
    test.use({ userAgent, isMobile, hasTouch, viewport });

    test('opens an inbox task and switches task sections through mobile navigation', async ({
      page,
    }) => {
      await page.goto(`${fixture}/tests/fixtures/shell-modes.html?taskWorkspace`);
      await expect(page.locator('html')).toHaveAttribute('data-interface', 'mobile');
      const modes = page.locator('.app-mobile-modes');
      await modes.getByRole('link', { name: 'Задачи', exact: true }).click();
      const task = page.getByRole('link', { name: 'Проверить входящие задачи' });
      await expect(task).toBeVisible();
      await task.click();
      await expect(page.locator('.record-workspace')).toBeVisible();
      await expect(page.locator('.record-workspace input').first()).toHaveValue(
        'Проверить входящие задачи',
      );
      await page.getByRole('button', { name: 'Открыть меню' }).click();
      const navigation = page
        .locator('.app-sidebar')
        .getByRole('link', { name: 'Все', exact: true });
      await navigation.click();
      await expect(modes.getByRole('link', { name: 'Задачи', exact: true })).toHaveAttribute(
        'aria-current',
        'page',
      );
      await expect(task).toBeVisible();
      await expect(page.locator('.record-workspace')).toHaveCount(0);
      await expect(page.locator('.records-split > .docked-record-pane--empty')).toHaveCount(0);
      await page.getByRole('button', { name: 'Открыть меню' }).click();
      const taskMenu = page.locator('.app-sidebar');
      await taskMenu.getByRole('link', { name: 'Календарь', exact: true }).click();
      await expect(page.locator('.crm-calendar')).toBeVisible();
      await page.getByRole('button', { name: 'Открыть меню' }).click();
      await taskMenu.getByRole('link', { name: 'Входящие', exact: true }).click();
      await expect(task).toBeVisible();
    });
  });
}

test('keeps the task list and split card available on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 840 });
  await page.goto(`${fixture}/tests/fixtures/shell-modes.html?taskWorkspace`);
  await expect(page.locator('html')).toHaveAttribute('data-interface', 'desktop');
  await page
    .getByRole('navigation', { name: 'Режимы приложения' })
    .getByRole('link', { name: 'Задачи', exact: true })
    .click();
  const task = page.getByRole('link', { name: 'Проверить входящие задачи' });
  await expect(task).toBeVisible();
  await expect(page.locator('.records-split > .docked-record-pane--empty')).toBeVisible();
  await task.click();
  await expect(page.locator('.record-workspace')).toBeVisible();
  await expect(task).toBeVisible();
});

test('trash confirms permanent deletion of one row and of the selected object across search results', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/shell-modes.html`);
  await page
    .getByRole('navigation', { name: 'Режимы приложения' })
    .getByRole('link', { name: 'Корзина' })
    .click();
  const select = page.getByRole('combobox', { name: 'Объект в корзине' });
  await select.click();
  await page.getByRole('option', { name: 'WorkItem' }).click();
  const empty = page.getByRole('button', { name: 'Очистить корзину', exact: true });
  const search = page.getByRole('button', { name: 'Поиск', exact: true });
  const refresh = page.getByRole('button', { name: 'Обновить', exact: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await select.boundingBox();
    for (const control of [search, refresh, empty]) {
      const button = await control.boundingBox();
      if (button!.y < bounds!.y + bounds!.height) {
        expect(
          Math.abs(button!.y + button!.height / 2 - bounds!.y - bounds!.height / 2),
        ).toBeLessThan(1.5);
      }
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const row = page.getByRole('row', { name: /First sample/ });
  await row.getByRole('button', { name: 'Удалить окончательно' }).click();
  let dialog = page.getByRole('dialog', { name: 'Удалить «First sample» окончательно?' });
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Удалить окончательно' }).click();
  await dialog.getByRole('button', { name: 'Удалить окончательно' }).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByRole('row', { name: /Second sample/ })).toBeVisible();

  await search.click();
  await page.getByRole('searchbox', { name: 'Поиск' }).fill('Second');
  await page.getByRole('searchbox', { name: 'Поиск' }).press('Enter');
  await expect(page.getByRole('row', { name: /Filtered out/ })).toHaveCount(0);
  await empty.click();
  dialog = page.getByRole('dialog', { name: 'Очистить корзину объекта «WorkItem»?' });
  await expect(dialog).toContainText('за пределами текущего поиска');
  await dialog.getByRole('button', { name: 'Удалить окончательно' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Окончательно удалено записей: 2' }),
  ).toBeVisible();
  await expect(page.getByText('В корзине нет записей', { exact: true })).toBeVisible();
});
