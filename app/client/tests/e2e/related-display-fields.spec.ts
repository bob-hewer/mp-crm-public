import { devices, expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated Vite record fixture');

for (const width of [1440, 390]) {
  test(`single-related field updates in the table and card at ${width}px`, async ({ browser }) => {
    const page = await browser.newPage(width === 390 ? devices['Pixel 7'] : {});
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=projection`);
    const workspace = page.locator('[data-projection-card]');
    const card = workspace.locator(
      '.card-layout-v5__main .record-field-shell[data-field-key="owner.name"]',
    );
    const table =
      width === 1440
        ? page.locator('tbody tr[data-virtual-item] td[data-column-key="owner.name"]').first()
        : page.locator('.record-mobile-item__field').filter({ hasText: 'Контакт.Имя' }).first();
    await expect(card).toContainText('Анна Смирнова');
    await expect(table).toContainText('Анна Смирнова');
    if (width === 1440) {
      const field = table.locator('.record-table-projection');
      const value = field.locator(':scope > *').first();
      const normal = page.locator('.table-title-preview').first();
      for (const property of ['font-family', 'font-size', 'line-height']) {
        await expect(value).toHaveCSS(
          property,
          await normal.evaluate(
            (el, prop) => getComputedStyle(el).getPropertyValue(prop),
            property,
          ),
        );
      }
      const bounds = await field.boundingBox();
      const text = await value.boundingBox();
      expect(Math.abs(text!.y + text!.height / 2 - bounds!.y - bounds!.height / 2)).toBeLessThan(2);
      expect(text!.x - bounds!.x).toBe(5);
    }
    await expect(workspace.getByRole('button', { name: 'Поля связанных записей' })).toHaveCount(0);
    await expect(card).toContainText('Контакт.Имя');
    await card.getByText('Анна Смирнова').click();
    await expect(card.locator('input, textarea, [contenteditable=true]')).toHaveCount(0);
    if (width === 1440) {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await card.locator('[data-copy-value]').click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe('Анна Смирнова');
    }
    await page.getByRole('button', { name: 'Изменить связанную запись' }).click();
    await expect(card).toContainText('Обновлённое имя');
    await expect(table).toContainText('Обновлённое имя');
    expect(errors).toEqual([]);
    await page.close();
  });
}

test('a published related field takes precedence over the same personal selection', async ({
  page,
}) => {
  await page.goto(
    `${fixture}/tests/fixtures/table-cell-geometry.html?mode=projection&publishedRelated`,
  );
  const workspace = page.locator('[data-projection-card]');
  const main = workspace.locator('.card-layout-v5__main');
  const field = workspace.locator('.record-field-shell[data-field-key="owner.name"]');
  const section = workspace.locator('[data-card-section="related"] .record-section-heading');
  await expect(section).toHaveAttribute('aria-expanded', 'false');
  await expect(main.locator('.record-field-shell[data-field-key="owner.name"]')).toHaveCount(0);
  await section.click();
  await expect(field).toHaveCount(1);
  await expect(field).toContainText('Анна Смирнова');
  await expect(main.locator('.record-field-shell[data-field-key="owner.name"]')).toHaveCount(0);
});

test('related field visibility uses the related record', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=projection&relatedRule`);
  const workspace = page.locator('[data-projection-card]');
  const field = workspace.locator('.record-field-shell[data-field-key="owner.name"]');
  await expect(field).toBeVisible();
  await expect(field).toContainText('Анна Смирнова');
  await page.getByRole('button', { name: 'Скрыть имя связанной записи' }).click();
  await expect(field).toBeHidden();
  await expect(workspace.locator('.record-field-shell[data-field-key="name"]')).toBeVisible();
});

test('card layout authoring can place a personal related field explicitly', async ({ page }) => {
  await page.goto(
    `${fixture}/tests/fixtures/table-cell-geometry.html?mode=projection&configureRelated`,
  );
  const workspace = page.locator('[data-projection-card]');
  const main = workspace.locator('.record-widget--fixed');
  const field = workspace.locator('.record-field-shell[data-field-key="owner.name"]');
  await workspace.getByRole('button', { name: 'Настройки карточки', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Настроить макет', exact: true }).click();
  await main.getByRole('button', { name: 'Настройки основного блока' }).click();
  await expect(field).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Настройки полей' }).click();
  const picker = page.getByRole('dialog', { name: 'Настройки полей' });
  await picker.getByRole('button', { name: 'Person (Контакт)', exact: true }).click();
  const choice = picker.getByRole('checkbox', { name: 'Имя', exact: true });
  await expect(choice).not.toBeChecked();
  await choice.check();
  await picker.getByRole('button', { name: 'Применить' }).click();
  await expect(field).toHaveCount(1);
  await expect(main.locator('.record-field-shell[data-field-key="owner.name"]')).toBeVisible();
});
