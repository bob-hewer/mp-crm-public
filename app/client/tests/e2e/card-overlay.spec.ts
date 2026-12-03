import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_CARD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated card fixture server');
test.use({ viewport: { width: 2560, height: 1440 } });

test('an unsaved native form stays mounted across modal, drawer and mobile presentation', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-overlay.html`);
  await page.locator('[data-open-draft]').click();
  const form = page.locator('[data-draft-card]');
  const name = form.getByRole('textbox', { name: 'name', exact: true });
  await name.fill('Несохранённая новая запись');
  await expect(form.locator('[data-form-mounts]')).toHaveText('1');
  await form.locator('[data-presentation]').click();
  await expect(page.locator('.record-dialog-drawer-host')).toBeVisible();
  await expect(name).toHaveValue('Несохранённая новая запись');
  await form.locator('[data-presentation]').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(name).toHaveValue('Несохранённая новая запись');
  await form.locator('[data-interface]').click();
  await expect(page.locator('.record-opening-host--mobile')).toBeVisible();
  await expect(name).toHaveValue('Несохранённая новая запись');
  await form.locator('[data-interface]').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(name).toHaveValue('Несохранённая новая запись');
  await expect(form.locator('[data-form-mounts]')).toHaveText('1');
  await page.screenshot({ path: info.outputPath('draft-retained.png') });
  expect(errors).toEqual([]);
});

test('related table selects, loads and retains an authorized single-relation column', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-overlay.html`);
  const expand = page.getByRole('button', { name: /Развернуть: services/ });
  await expand.click();
  const dialog = page.getByRole('dialog', { name: 'services' });
  await dialog.getByRole('button', { name: 'Настройки представления' }).click();
  await page.getByText('Отображаемые поля', { exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Отображаемые поля' });
  await picker.getByText('Контакт (contact)', { exact: true }).click();
  await expect(picker.getByRole('checkbox', { name: 'privateNote' })).toHaveCount(0);
  await picker.getByRole('checkbox', { name: /phone|телефон/i }).click();
  await page.keyboard.press('Escape');
  const cells = dialog.locator('td[data-column-key="contact.phone"]');
  await expect(cells.first()).toHaveText('8005550100');
  await expect(cells.nth(1)).toHaveText('—');
  await page.keyboard.press('Escape');
  await expand.click();
  await expect(cells.first()).toHaveText('8005550100');
});

for (const full of [false, true]) {
  test(`a ${full ? 'full' : 'standard'} child drawer preserves the real related table modal`, async ({
    page,
  }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${fixture}/tests/fixtures/card-overlay.html?full=${Number(full)}`);
    await page.getByRole('button', { name: /Развернуть: services/ }).click();
    const parent = page.getByRole('dialog');
    await expect(parent).toBeVisible();
    await parent.getByRole('button', { name: 'Поиск', exact: true }).click();
    const search = parent.locator('input[type="search"]');
    await search.fill('Услуга');
    await parent
      .getByRole('columnheader')
      .getByRole('button', { name: 'name', exact: true })
      .click();
    await parent
      .getByRole('columnheader')
      .getByRole('button', { name: 'name', exact: true })
      .click();
    const scroller = parent.locator('.table-scroll');
    await expect(parent.getByRole('button', { name: 'Услуга 45', exact: true })).toBeVisible();
    await scroller.evaluate((element) => {
      element.scrollTop = 300;
    });
    const saved = await scroller.evaluate((element) => element.scrollTop);
    expect(saved).toBeGreaterThan(0);
    await parent.locator('.record-table-link').nth(12).click();
    const child = page.locator('[data-child-card]');
    await expect(child).toBeVisible();
    await expect
      .poll(async () =>
        Math.round(
          (await page.locator('.record-dialog-drawer-host .docked-record-pane').boundingBox())!
            .width,
        ),
      )
      .toBe(full ? 1290 : 650);
    await child.getByRole('textbox', { name: 'name', exact: true }).fill('Правка дочерней записи');
    await expect(child.getByRole('textbox', { name: 'name', exact: true })).toBeFocused();
    await expect(parent).toBeVisible();
    await expect(search).toHaveValue('Услуга');
    await expect(parent.locator('th[aria-sort="descending"]')).toHaveCount(1);
    await page.screenshot({ path: info.outputPath('child-drawer-parent-modal.png') });
    await child.locator('[data-child-close]').click();
    await page
      .getByRole('dialog', { name: 'Запись была изменена. Сохранить изменения?' })
      .getByRole('button', { name: 'Нет', exact: true })
      .click();
    await expect(child).toHaveCount(0);
    await expect(parent).toBeVisible();
    await expect(search).toHaveValue('Услуга');
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(saved);
    expect(errors).toEqual([]);
  });
}

test('a child relation drawer can receive focus without dismissing its parent record modal', async ({
  page,
}, info) => {
  await page.goto(`${fixture}/tests/fixtures/card-overlay.html`);
  await page.locator('[data-open-parent]').click();
  await page.getByRole('textbox', { name: 'Фильтр родителя' }).fill('Мой несохранённый выбор');
  await page.locator('[data-open-linked]').click();
  const child = page.locator('[data-child-card]');
  await expect(child).toBeVisible();
  const name = child.getByRole('textbox', { name: 'name', exact: true });
  await name.fill('Связанная запись');
  await expect(name).toBeFocused();
  await expect(page.locator('[data-parent-card]')).toBeVisible();
  const closeParent = page.locator('.record-card-dialog button[aria-label="Закрыть карточку"]');
  const closeBox = (await closeParent.boundingBox())!;
  await page.mouse.click(closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2);
  await expect(name).toHaveValue('Связанная запись');
  await expect(page.locator('[data-parent-card]')).toBeVisible();
  await child.getByRole('combobox', { name: 'Выбор в дочерней карточке' }).click();
  await page.getByRole('option', { name: 'Второй', exact: true }).click({ timeout: 3000 });
  await expect(child.getByRole('combobox', { name: 'Выбор в дочерней карточке' })).toHaveText(
    'Второй',
  );
  await page.screenshot({ path: info.outputPath('child-select-and-parent-draft.png') });
  await page.locator('[data-replace-owner]').click();
  const confirmation = page.getByRole('dialog', {
    name: 'Запись была изменена. Сохранить изменения?',
  });
  await confirmation.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(name).toHaveValue('Связанная запись');
  await expect(page.locator('[data-parent-card] input')).toHaveValue('Мой несохранённый выбор');
  await child.locator('[data-child-close]').click();
  await confirmation.getByRole('button', { name: 'Нет', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Фильтр родителя' })).toHaveValue(
    'Мой несохранённый выбор',
  );
});

test('a mobile record opened from the related table owns the fullscreen surface and keeps its parent', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 430, height: 932 });
  await page.goto(`${fixture}/tests/fixtures/card-overlay.html?mobile=1`);
  await page.getByRole('button', { name: /Развернуть: services/ }).click();
  const parent = page.getByRole('dialog');
  await parent.getByRole('button', { name: 'Услуга 1', exact: true }).click();
  const child = page.locator('.record-opening-host--mobile [data-child-card]');
  const name = child.getByRole('textbox', { name: 'name', exact: true });
  await name.click({ timeout: 3000 });
  await name.fill('Мобильная запись');
  await expect(name).toBeFocused();
  await page.screenshot({ path: info.outputPath('mobile-child-over-related.png') });
  await child.locator('[data-child-close]').click();
  await page
    .getByRole('dialog', { name: 'Запись была изменена. Сохранить изменения?' })
    .getByRole('button', { name: 'Нет', exact: true })
    .click();
  await expect(child).toHaveCount(0);
  await expect(parent).toBeVisible();
  await expect(parent.getByRole('button', { name: 'Услуга 1', exact: true })).toBeVisible();
});
