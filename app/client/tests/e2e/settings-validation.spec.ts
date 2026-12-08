import { expect, test, type Locator, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_SETTINGS_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated settings fixture server');
test.use({ viewport: { width: 1440, height: 1200 } });
const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/settings-validation.html`);
  await expect(page.locator('[data-settings-create] form')).toBeVisible();
  await expect(
    page
      .locator('[data-settings-pipeline]')
      .getByRole('button', { name: 'Пайплайн 1', exact: true }),
  ).toBeVisible();
});
test.afterEach(({ page }) => expect(pageErrors.get(page)).toEqual([]));
function bounds(locator: Locator) {
  return locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height };
  });
}
async function fillObject(page: Page, key: string) {
  const form = page.locator('[data-settings-create] form');
  const inputs = form.locator('input');
  await inputs.nth(0).fill(key);
  await inputs.nth(1).fill('Проверка');
  await inputs.nth(2).fill('Проверки');
  return {
    form,
    key: inputs.nth(0),
    name: inputs.nth(1),
    create: form.getByRole('button', { name: 'Создать', exact: true }),
  };
}

test('ownership selection errors float without moving the following settings', async ({ page }) => {
  const root = page.locator('[data-settings-ownership]');
  const owner = root.getByRole('checkbox', { name: 'Ответственный', exact: true });
  const field = root.getByRole('combobox', { name: 'Поле ответственного' });
  const next = page.locator('[data-settings-create]');
  const before = { root: await bounds(root), next: await bounds(next) };
  await owner.click();
  await field.focus();
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Выберите действующую связь',
  );
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  expect({ root: await bounds(root), next: await bounds(next) }).toEqual(before);
  await expect(field).toContainText('assignee');
  await expect(page.locator('[data-ownership-saves]')).toHaveText('0');
});

test('duplicate object keys explain the invalid control and keep the creation draft', async ({
  page,
}) => {
  const { form, key, name, create } = await fillObject(page, 'Order');
  const before = { form: await bounds(form), next: await bounds(page.locator('#phone-defaults')) };
  await create.click();
  await key.focus();
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Такой ключ уже существует',
  );
  await expect(key).toHaveAttribute('aria-invalid', 'true');
  expect({ form: await bounds(form), next: await bounds(page.locator('#phone-defaults')) }).toEqual(
    before,
  );
  await expect(key).toHaveValue('Order');
  await expect(name).toHaveValue('Проверка');
  await expect(page.locator('[data-created-object]')).toBeEmpty();
  await key.fill('FreshObject');
  await expect(key).not.toHaveAttribute('aria-invalid', 'true');
  await create.click();
  await expect(page.locator('[data-created-object]')).toHaveText('FreshObject');
});

test('failed object publication stays anchored to Create and retries the same draft', async ({
  page,
}) => {
  const { form, key, create } = await fillObject(page, 'FreshObject');
  await page.evaluate(() =>
    sessionStorage.setItem('geometry-publication-error', 'Публикация отклонена'),
  );
  const before = await bounds(form);
  await create.click();
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Проверьте введённые значения и повторите попытку.',
  );
  expect(await bounds(form)).toEqual(before);
  await expect(key).toHaveValue('FreshObject');
  await expect(page.locator('[data-created-object]')).toBeEmpty();
  await create.click();
  await expect(page.locator('[data-created-object]')).toHaveText('FreshObject');
});

for (const failedReload of [false, true]) {
  test(`phone save failure keeps its form geometry and ${failedReload ? 'preserves the draft after a failed reload' : 'offers reload in the floating message'}`, async ({
    page,
  }) => {
    const root = page.locator('#phone-defaults');
    const format = root.getByRole('combobox', { name: 'Формат отображения' });
    const save = root.getByRole('button', { name: 'Сохранить', exact: true });
    await format.click();
    await page.getByRole('option', { name: 'Без разделителей', exact: true }).click();
    const before = {
      root: await bounds(root),
      next: await bounds(page.locator('[data-settings-pipeline]')),
    };
    await save.click();
    await expect(page.locator('[data-field-error-tooltip]')).toContainText(
      'Проверьте введённые значения и повторите попытку.',
    );
    expect({
      root: await bounds(root),
      next: await bounds(page.locator('[data-settings-pipeline]')),
    }).toEqual(before);
    await expect(format).toContainText('Без разделителей');
    const reload = page.getByRole('button', { name: 'Перезагрузить', exact: true });
    await expect(reload).toBeVisible();
    expect(await reload.evaluate((element) => element.closest('#phone-defaults'))).toBeNull();
    if (failedReload)
      await page.evaluate(() => sessionStorage.setItem('settings-phone-reload-error', '1'));
    await reload.click();
    if (failedReload) {
      await save.focus();
      await expect(page.locator('[data-field-error-tooltip]')).toContainText(
        'Повторите попытку, когда сервис станет доступен.',
      );
      await expect(format).toContainText('Без разделителей');
      expect({
        root: await bounds(root),
        next: await bounds(page.locator('[data-settings-pipeline]')),
      }).toEqual(before);
    } else {
      await expect(format).toContainText('Формат страны');
      await expect(save).toBeDisabled();
    }
  });
}

test('pipeline validation remains discoverable from disabled Save and the invalid model control', async ({
  page,
}) => {
  const root = page.locator('[data-settings-pipeline]');
  await root.getByRole('button', { name: 'Пайплайн 1', exact: true }).click();
  const name = root.locator('.pipeline-model-settings input').first();
  const save = root.getByRole('button', { name: 'Сохранить', exact: true });
  const before = {
    settings: await bounds(root),
    model: await bounds(root.locator('.pipeline-model-settings')),
  };
  await name.fill('');
  await expect(save).toBeDisabled();
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Укажите название пайплайна',
  );
  expect({
    settings: await bounds(root),
    model: await bounds(root.locator('.pipeline-model-settings')),
  }).toEqual(before);
  await root.locator('[data-field-error-anchor]').focus();
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Укажите название пайплайна',
  );
  await expect(page.locator('[data-pipeline-saves]')).toHaveText('0');
  await name.fill('Исправленное имя');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.locator('[data-pipeline-saves]')).toHaveText('1');
});

test('pipeline WiP validation preserves the rejected number without adding a row', async ({
  page,
}) => {
  const root = page.locator('[data-settings-pipeline]');
  await root.getByRole('button', { name: 'Пайплайн 1', exact: true }).click();
  const input = root.getByPlaceholder('Без лимита').first();
  const next = root.getByPlaceholder('Без лимита').nth(1);
  const before = {
    settings: await bounds(root),
    input: await bounds(input),
    next: await bounds(next),
  };
  await input.fill('0');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toHaveCount(1);
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Введите целое число больше нуля',
  );
  expect({
    settings: await bounds(root),
    input: await bounds(input),
    next: await bounds(next),
  }).toEqual(before);
  await expect(input).toHaveValue('0');
  await expect(root.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
  await input.fill('3');
  await expect(input).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toHaveCount(0);
});

test('invalid transition endpoints explain the selected control inside the stable modal', async ({
  page,
}) => {
  const root = page.locator('[data-settings-pipeline]');
  await root.getByRole('button', { name: 'Пайплайн 1', exact: true }).click();
  await root.getByRole('button', { name: 'Переходы', exact: true }).click();
  await root.getByRole('button', { name: 'Новый → В работе', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Настройки перехода' });
  const to = dialog.getByRole('combobox', { name: 'В стадию', exact: true });
  await dialog.evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
  const before = await bounds(dialog);
  await to.click();
  await page.getByRole('option', { name: 'Новый', exact: true }).click();
  await to.focus();
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'переход должен соединять две разные стадии',
  );
  expect(await bounds(dialog)).toEqual(before);
  await expect(to).toContainText('Новый');
  await dialog.getByRole('button', { name: 'Готово', exact: true }).click();
  await expect(root.getByRole('button', { name: 'Сохранить', exact: true })).toBeDisabled();
  await expect(page.locator('[data-pipeline-saves]')).toHaveText('0');
});

for (const scenario of ['child hovered', 'another control hovered', 'existing target']) {
  test(`a nested control takes over feedback and releases the parent after correction (${scenario})`, async ({
    page,
  }) => {
    const root = page.locator('[data-settings-tooltip-ownership]');
    const child = root.getByRole('textbox', { name: 'Вложенное поле', exact: true });
    const parent = root.getByRole('textbox', { name: 'Внешнее поле', exact: true });
    const tooltip = page.locator('[data-field-error-tooltip]');
    if (scenario === 'existing target') {
      const toggle = page.getByRole('button', { name: 'Переключить проверку полей' });
      await toggle.click();
      await toggle.click();
    }
    await child.hover();
    await child.focus();
    await expect(tooltip).toHaveText('Ошибка внешнего поля');
    if (scenario === 'another control hovered') await parent.hover();
    await child.fill('bad');
    await expect(tooltip).toHaveCount(1);
    await expect(tooltip).toHaveText('Ошибка вложенного поля');
    await child.fill('good');
    await parent.focus();
    await expect(tooltip).toHaveCount(1);
    await expect(tooltip).toHaveText('Ошибка внешнего поля');
  });
}

test('removing an active control closes its floating validation message', async ({ page }) => {
  const root = page.locator('[data-settings-tooltip-ownership]');
  const child = root.getByRole('textbox', { name: 'Вложенное поле', exact: true });
  const tooltip = page.locator('[data-field-error-tooltip]');
  await child.hover();
  await child.focus();
  await expect(tooltip).toHaveText('Ошибка внешнего поля');
  await child.fill('remove');
  await expect(child).toHaveCount(0);
  await expect(tooltip).toHaveCount(0);
});

test('icon picker centers glyphs, shows scrolling on demand and appends the next page', async ({
  page,
}) => {
  const form = page.locator('[data-settings-create] form');
  await form.getByRole('button', { name: 'Иконка', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Иконка' });
  const searchButton = picker.getByRole('button', { name: 'Поиск иконок…' });
  const search = picker.getByRole('searchbox', { name: 'Поиск иконок…' });
  await expect(searchButton).toBeFocused();
  await expect(picker.getByRole('button', { name: '12-hours', exact: true })).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Ещё', exact: true })).toHaveCount(0);

  const viewport = picker.getByRole('region', { name: 'Иконка' });
  const entries = viewport.getByRole('button');
  const scrollbar = picker.locator('[data-orientation="vertical"]');
  await expect(entries).toHaveCount(196);
  await expect(entries.nth(6).locator('svg')).toBeVisible();
  const centerOffsets = await entries.evaluateAll((buttons) =>
    buttons.slice(0, 7).map((button) => {
      const tile = button.getBoundingClientRect();
      const glyph = button.querySelector('svg')!.getBoundingClientRect();
      return [
        Math.abs(tile.x + tile.width / 2 - glyph.x - glyph.width / 2),
        Math.abs(tile.y + tile.height / 2 - glyph.y - glyph.height / 2),
      ];
    }),
  );
  expect(Math.max(...centerOffsets.flat())).toBeLessThan(1);
  await expect.poll(() => viewport.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

  await viewport.hover({ position: { x: 120, y: 80 } });
  await expect(scrollbar).toHaveCount(0);
  await page.mouse.wheel(0, 120);
  await expect(scrollbar).toBeVisible();
  await expect(scrollbar).toHaveCount(0);
  await expect(entries).toHaveCount(196);

  const nearEnd = await viewport.evaluate((el) => {
    el.scrollTop = el.scrollHeight - el.clientHeight - 55;
    return el.scrollTop;
  });
  await expect(entries).toHaveCount(392);
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBe(nearEnd);

  await searchButton.click();
  await search.fill('air-balloon');
  await expect(entries).toHaveCount(1);
  await expect(scrollbar).toHaveCount(0);
  await search.clear();
  await expect(entries).toHaveCount(196);
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBe(0);
  await viewport.press('End');
  await expect(entries).toHaveCount(392);
  await searchButton.click();
  await search.fill('air-balloon');
  await entries.first().click();
  await expect(search).toHaveCount(0);
  await expect(form.locator('.icon-picker__trigger .tabler-icon-air-balloon')).toBeVisible();
});
