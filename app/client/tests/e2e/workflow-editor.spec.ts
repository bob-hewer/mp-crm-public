import { test, expect, type Page } from '@playwright/test';
const fixture = process.env['MP_CRM_WORKFLOW_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');

async function choose(page: Page, field: string, choice: string) {
  await page.getByRole('combobox', { name: field, exact: true }).click();
  await page.getByRole('option', { name: choice, exact: true }).click();
}

test('workflow ui: validation waits for Save and wide settings fit two HTTP fields', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await page.getByRole('button', { name: 'HTTP-запрос', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить заголовок', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  const row = page.locator('.http-field-row').first();
  await row.getByRole('textbox', { name: 'Ключ 1', exact: true }).fill('X-Request');
  await row.getByRole('textbox', { name: 'Значение 1', exact: true }).fill('example');
  const inspector = page.locator('.workflow-inspector');
  await expect(inspector.getByRole('textbox', { name: 'Название', exact: true })).toHaveCSS(
    'width',
    '320px',
  );
  const key = (await row.locator('.http-field-key').boundingBox())!;
  const value = (await row.locator('.http-field-value').boundingBox())!;
  expect(key.y).toBe(value.y);
  expect(key.width).toBe(320);
  expect(value.width).toBe(320);
  expect(value.x).toBeGreaterThan(key.x + key.width);
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  await expect(page.locator('.workflow-validation')).toContainText('шаг не подключён к триггеру');
  await page.screenshot({
    path: testInfo.outputPath('wide-workflow-settings.png'),
    fullPage: true,
  });
  await page.setViewportSize({ width: 980, height: 800 });
  await expect(page.getByRole('button', { name: 'Закрыть настройки', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  const method = inspector
    .locator('.field-segments')
    .filter({ has: page.getByRole('combobox') })
    .first();
  for (const width of [1600, 360]) {
    await page.setViewportSize({ width, height: 900 });
    const trigger = (await method.boundingBox())!;
    await method.getByRole('combobox').click();
    const list = page.getByRole('listbox');
    await expect.poll(async () => (await list.boundingBox())!.width).toBeCloseTo(trigger.width, 0);
    await page.keyboard.press('Escape');
  }
  expect((await row.locator('.http-field-value').boundingBox())!.y).toBeGreaterThan(
    (await row.locator('.http-field-key').boundingBox())!.y,
  );
  expect((await row.locator('.http-field-key').boundingBox())!.width).toBeLessThan(320);
  expect(errors).toEqual([]);
});

test('workflow ui: activation is shared by the editor and table without publishing draft changes', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  const active = page.getByRole('switch', { name: 'Активность автоматизации', exact: true });
  await expect(active).toBeDisabled();
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  await expect(active).toBeChecked();
  await page.getByRole('button', { name: 'Изменить название', exact: true }).click();
  await page
    .getByRole('textbox', { name: 'Название автоматизации', exact: true })
    .fill('Мой черновик');
  await active.uncheck();
  await expect(active).not.toBeChecked();
  await expect(page.getByText('Есть изменения', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Изменить название', exact: true })).toHaveText(
    'Мой черновик',
  );
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 5')).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Fixture navigation' })
    .getByRole('link', { name: 'Автоматизации', exact: true })
    .click();
  const row = page.getByRole('row').filter({ hasText: 'Мой черновик' });
  await expect(row.getByRole('switch')).not.toBeChecked();
  await row.getByRole('switch').check();
  await expect(row.getByRole('switch')).toBeChecked();
  await row.getByRole('link', { name: 'Мой черновик', exact: true }).click();
  await expect(active).toBeChecked();
  await expect(page.getByText('Сохранено · редакция 6')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('workflow-activation.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('manual workflow invocation sends fx values as explicit input bindings', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  await page.getByRole('button', { name: 'Запустить', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Запустить опубликованную версию' });
  for (const [key, value] of [
    ['title', 'Обычный текст'],
    ['count', '{{ SUM(3, 5) }}'],
  ] as const) {
    await dialog.getByRole('button', { name: 'Добавить параметр', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Имя параметра', exact: true }).last().fill(key);
    if (key === 'title') {
      await dialog.getByRole('textbox', { name: 'Значение', exact: true }).last().fill(value);
    } else {
      await dialog.getByRole('button', { name: 'Значение: выражение', exact: true }).last().click();
      await dialog
        .getByRole('textbox', { name: 'Значение: текст выражения', exact: true })
        .fill(value);
    }
  }
  await dialog.getByRole('button', { name: 'Запустить', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(
    await page.evaluate(() => Reflect.get(window, 'workflowFixtureInvocation')()),
  ).toMatchObject({
    inputs: { title: 'Обычный текст' },
    inputBindings: { count: { $expr: { source: 'SUM(3, 5)', version: 2 } } },
  });
});

test('record actions fit between interaction and settings at every card width', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?actions&controls`);
  await choose(page, 'Область действия', 'Запись');
  for (const position of [-10, 10]) {
    await page.getByLabel('Положение', { exact: true }).fill(String(position));
    for (const width of [900, 480, 320, 900]) {
      await page.getByLabel('Ширина области', { exact: true }).fill(String(width));
      for (const presentation of ['full', 'compact']) {
        const header = page.locator(`[data-surface="${presentation}"] .record-workspace-header`);
        const cluster = header.locator('.record-action-bar__cluster');
        await expect(
          cluster.getByRole('button', { name: 'Проверяемая кнопка', exact: true }),
        ).toBeVisible();
        await expect(
          cluster.getByRole('button', { name: 'Остальные действия', exact: true }),
        ).toHaveCount(width === 900 ? 0 : 1);
        await expect
          .poll(async () => {
            const labels = await cluster
              .locator('button')
              .evaluateAll((buttons) =>
                buttons.map(
                  (button) => button.getAttribute('aria-label') ?? button.textContent?.trim(),
                ),
              );
            return labels.indexOf('Проверяемая кнопка') < labels.indexOf('Изменить');
          })
          .toBe(position < 0);
        await expect
          .poll(async () =>
            header.evaluate((element) => {
              const cluster = element.querySelector('.record-action-bar__cluster')!;
              const previous = element.querySelector('[aria-label="Панель взаимодействия"]')!;
              return cluster.getBoundingClientRect().left - previous.getBoundingClientRect().right;
            }),
          )
          .toBeGreaterThanOrEqual(1.5);
        const controls = await header
          .locator('button:not([inert] button)')
          .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height));
        expect(controls.every((height) => height === 28)).toBe(true);
        const controlRows = await header
          .locator('button:not([inert] button)')
          .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top));
        expect(new Set(controlRows).size).toBe(1);
        const slot = header.locator('.record-workspace-header__action-slot');
        await expect(slot.getByRole('button', { name: 'Архивировать', exact: true })).toBeVisible();
        await expect(
          slot.getByRole('button', { name: 'Удалить запись', exact: true }),
        ).toBeVisible();
        await expect
          .poll(async () =>
            header.evaluate((element) => {
              const slot = element.querySelector('.record-workspace-header__action-slot')!;
              const settings = element.querySelector('[aria-label="Настройки карточки"]')!;
              return settings.getBoundingClientRect().left - slot.getBoundingClientRect().right;
            }),
          )
          .toBeCloseTo(2, 0);
        const headerBox = (await header.boundingBox())!;
        const closeBox = (await header
          .getByRole('button', { name: 'Закрыть карточку', exact: true })
          .boundingBox())!;
        expect(closeBox.x + closeBox.width).toBeCloseTo(headerBox.x + headerBox.width, 0);
      }
    }
  }
});

test('publication failure keeps the draft and displays the exact step reason', async ({
  page,
}, testInfo) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?publication-error`);
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  const error = page.getByRole('alert').filter({ hasText: 'Автоматизация не опубликована' });
  await expect(error).toContainText('Шаг «Создать запись» [create] (WorkItem)');
  await expect(error).toContainText('заполните обязательное поле «quantity»');
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Запустить', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 3')).toBeVisible();
  await expect(error).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('publication-error.png'), fullPage: true });
});

test('webhook stores a hash and only shows a newly generated token once', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await choose(page, 'Триггер', 'Webhook');
  await expect(page.getByText('Действия выполняет System.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Создать токен webhook', exact: true }).click();
  const secret = page.getByLabel('Новый токен — скопируйте до закрытия редактора', { exact: true });
  await expect(secret).toHaveValue(/^[a-f0-9]{64}$/);
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  await page.getByRole('link', { name: 'Автоматизации', exact: true }).click();
  await page.getByRole('link', { name: /Проверка редактора/ }).click();
  await expect(secret).toHaveCount(0);
  await expect(page.getByText('Токен настроен. Его исходное значение не хранится.')).toBeVisible();
});
test('schedule settings preserve the first execution time and recurring interval', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await choose(page, 'Триггер', 'Расписание');
  await expect(page.getByText('Действия выполняет System.', { exact: false })).toBeVisible();
  const interval = page.getByLabel('Повторять каждые N минут (пусто — один запуск)', {
    exact: true,
  });
  const firstRun = page.getByRole('group', { name: 'Первый запуск', exact: true });
  const timeZone = firstRun.getByText('Часовой пояс:', { exact: false });
  await expect(timeZone).toBeVisible();
  const zone = await timeZone.innerText();
  await interval.fill('30');
  const segments = firstRun.locator('[data-segment]:not([data-segment="literal"])');
  await expect(segments.first()).toHaveAttribute('aria-valuenow', /^\d+$/);
  const start = await segments.allTextContents();
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  await page.getByRole('link', { name: 'Автоматизации', exact: true }).click();
  await page.getByRole('link', { name: /Проверка редактора/ }).click();
  await expect(interval).toHaveValue('30');
  await expect(timeZone).toHaveText(zone);
  await expect(segments).toHaveText(start);
});
test('an unfinished workflow timer blocks saving and publication until the same date is restored', async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date('2026-03-20T14:30:00Z'));
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await choose(page, 'Триггер', 'Расписание');
  const firstRun = page
    .getByRole('group', { name: 'Первый запуск', exact: true })
    .and(page.locator(':not([data-slot])'));
  const month = firstRun.locator('[data-segment="month"]');
  const save = page.getByRole('button', { name: 'Сохранить черновик', exact: true });
  const publish = page.getByRole('button', { name: 'Опубликовать', exact: true });
  await page
    .getByLabel('Повторять каждые N минут (пусто — один запуск)', { exact: true })
    .fill('30');
  await expect(month).toHaveText('03');
  await save.click();
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  const readSnapshot = () => page.evaluate(() => Reflect.get(window, 'workflowFixtureSnapshot')());
  const saved = await readSnapshot();

  await month.press('Backspace');
  await expect(month).toHaveAttribute('data-placeholder', '');
  await save.click();
  await expect(firstRun).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  await publish.click();
  await expect(firstRun).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  expect(await readSnapshot()).toEqual(saved);

  await month.press('0');
  await month.press('3');
  await expect(month).toHaveText('03');
  await expect(firstRun).toHaveAttribute('aria-invalid', 'false');
  await publish.click();
  await expect(page.getByText('Сохранено · редакция 4')).toBeVisible();
  expect(await readSnapshot()).toEqual(saved);
});
test('action settings survive draft reopen and action buttons respect position', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await page.getByRole('button', { name: 'Добавить экшен', exact: true }).click();
  await choose(page, 'Объект экшена', 'WorkItem');
  await page.getByLabel('Ключ экшена', { exact: true }).fill('approve');
  await page.getByLabel('Текст кнопки', { exact: true }).fill('Согласовать');
  await choose(page, 'Область действия', 'Объект');
  await page.getByRole('spinbutton', { name: 'Положение', exact: true }).fill('-25');
  await page.getByRole('button', { name: 'Сохранить экшен', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Экшен триггера', exact: true })).toContainText(
    'Согласовать',
  );
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 3')).toBeVisible();
  await page.getByRole('button', { name: 'Настройки экшена', exact: true }).click();
  await expect(page.getByLabel('Ключ экшена', { exact: true })).toHaveValue('approve');
  await expect(page.getByRole('combobox', { name: 'Область действия', exact: true })).toHaveText(
    'Объект',
  );
  await expect(page.getByRole('spinbutton', { name: 'Положение', exact: true })).toHaveValue('-25');
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?actions`);
  await expect(page.getByRole('button')).toHaveText(['До создания', 'Создать', 'После создания']);
  await page.getByRole('button', { name: 'До создания', exact: true }).click();
  await expect(page.getByRole('button', { name: 'До создания', exact: true })).toBeEnabled();
  await expect(page.getByText(/Запуск принят/)).toHaveCount(0);
  await expect(page.getByText('00000000-0000-4000-8000-000000000010')).toHaveCount(0);
});
test('canvas edits persist as domain graph and loop bodies stay on the same canvas', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await expect(page.getByText('Редактор автоматизации', { exact: true })).toBeVisible();
  await expect(page.locator('.vue-flow__node')).toHaveCount(1);
  await page.getByRole('button', { name: 'Для каждого', exact: true }).click();
  await expect(page.locator('.vue-flow__node')).toHaveCount(2);
  await page
    .locator('.workflow-inspector')
    .getByRole('button', { name: 'Добавить шаг цикла', exact: true })
    .click();
  await page.getByRole('button', { name: 'Согласование', exact: true }).click();
  await expect(page.locator('.vue-flow__node')).toHaveCount(3);
  await expect(page.locator('.workflow-node--trigger')).toHaveCount(1);
  await expect(page.locator('.workflow-membership')).toContainText('В цикле: Для каждого');
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  await page.getByRole('link', { name: 'Автоматизации', exact: true }).click();
  await page.getByRole('link', { name: /Проверка редактора/ }).click();
  await expect(page.locator('.vue-flow__node')).toHaveCount(3);
  expect(errors).toEqual([]);
});
test('assigned approval opens a modal and leaves the inbox after answering', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?tasks`);
  await page.getByRole('button', { name: /Согласовать тестовый запрос/ }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Согласовать', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Нет заданий, ожидающих вашего ответа')).toBeVisible();
});

test('adds an end node from Utilities and publishes an explicit result', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  const end = page
    .locator('.workflow-palette')
    .getByRole('button', { name: 'Завершение', exact: true });
  await expect(end.locator('xpath=preceding-sibling::h4[1]')).toHaveText('Вспомогательное');
  await end.click();

  const node = page.locator('.workflow-node--end');
  await expect(node.locator('.source')).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Результат', exact: true }).fill('Готово');
  await page.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
  await page.locator('.workflow-node--trigger .source').dragTo(node.locator('.target'));
  await expect(page.locator('.vue-flow__edge')).toHaveCount(1);
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 3')).toBeVisible();
  const saved = await page.evaluate(() => Reflect.get(window, 'workflowFixtureSnapshot')());
  expect(saved).toMatchObject({
    graph: {
      nodes: [{ kind: 'trigger' }, { kind: 'end', config: { result: 'Готово' } }],
      edges: [{ source: 'trigger', port: 'next' }],
    },
  });
});

test('connects ports, publishes a valid graph and preserves dragged positions', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await page.getByRole('button', { name: 'Согласование', exact: true }).click();
  await page.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
  const trigger = page
    .locator('.vue-flow__node')
    .filter({ has: page.locator('.workflow-node--trigger') });
  const approval = page
    .locator('.vue-flow__node')
    .filter({ has: page.locator('.workflow-node--approval') });
  await trigger.locator('.source').dragTo(approval.locator('.target'));
  await expect(page.locator('.vue-flow__edge')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Опубликовать', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Упорядочить' }).click();
  await expect(page.locator('.vue-flow__edge-path')).toHaveAttribute('d', / C /);
  const before = await approval.evaluate((el) => (el as HTMLElement).style.transform);
  const box = await approval.boundingBox();
  if (!box) throw new Error('Missing approval node');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 70, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  const moved = await approval.evaluate((el) => (el as HTMLElement).style.transform);
  expect(moved).not.toBe(before);
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 3')).toBeVisible();
  await page.getByRole('link', { name: 'Автоматизации', exact: true }).click();
  await page.getByRole('link', { name: /Проверка редактора/ }).click();
  await page.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
  await expect
    .poll(() => approval.evaluate((el) => (el as HTMLElement).style.transform))
    .toBe(moved);
});

test('title, trigger fields and separate history fill the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  const content = page.locator('.app-content');
  const editor = page.locator('.workflow-page');
  async function expectEditorToFit() {
    await expect
      .poll(() => content.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBe(0);
    await expect
      .poll(() => editor.evaluate((element) => element.getBoundingClientRect().bottom))
      .toBe(await content.evaluate((element) => element.getBoundingClientRect().bottom));
  }
  await expectEditorToFit();
  await expect(editor).toHaveCSS(
    'width',
    await content.evaluate((element) => getComputedStyle(element).width),
  );
  await page.getByRole('button', { name: 'Изменить название', exact: true }).click();
  await page.getByLabel('Название автоматизации', { exact: true }).fill('Edited workflow');
  await page.getByLabel('Название автоматизации', { exact: true }).press('Enter');
  await choose(page, 'Триггер', 'Изменение записи');
  await choose(page, 'Объект триггера', 'WorkItem');
  await page.getByRole('combobox', { name: 'Отслеживаемые поля', exact: true }).click();
  await page.getByRole('option', { name: 'name', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Изменить название', exact: true })).toHaveText(
    'Edited workflow',
  );
  await page.getByRole('tab', { name: 'История запусков', exact: true }).click();
  await expect(page.locator('.workflow-editor')).toHaveCount(0);
  await expectEditorToFit();
  await page.getByRole('tab', { name: 'Редактор', exact: true }).click();
  await expect(page.locator('[data-slot=itemText]').filter({ hasText: 'name' })).toBeVisible();
  await page.locator('[data-slot=itemDelete]').click();
  await expect(page.locator('[data-slot=itemText]')).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight),
  ).toBe(true);
  await page.screenshot({ path: 'client/.reports/workflow-editor-desktop.png' });
  await page.setViewportSize({ width: 720, height: 650 });
  await expectEditorToFit();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(
    await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight),
  ).toBe(true);
  await page.setViewportSize({ width: 390, height: 650 });
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?mobile`);
  await expectEditorToFit();
  const dockTop = await page
    .locator('.app-mobile-modes')
    .evaluate((element) => element.getBoundingClientRect().top);
  expect(
    await page
      .locator('.workflow-editor')
      .evaluate((element) => element.getBoundingClientRect().bottom),
  ).toBeLessThanOrEqual(dockTop);
});

test('canvas controls follow the light and dark themes', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  const controls = page.locator('.vue-flow__controls button');
  await expect(controls).toHaveCount(4);
  for (const theme of ['dark', 'light']) {
    await page.locator('html').evaluate((element, theme) => {
      element.dataset['theme'] = theme;
      element.classList.toggle('dark', theme === 'dark');
    }, theme);
    await expect(controls.first()).toHaveCSS(
      'background-color',
      await page
        .locator('.workflow-palette')
        .evaluate((element) => getComputedStyle(element).backgroundColor),
    );
  }
});

test('edge hover exposes a delete button and deletion survives saving', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await page.getByRole('button', { name: 'Согласование', exact: true }).click();
  await page.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
  await page
    .locator('.workflow-node--trigger .source')
    .dragTo(page.locator('.workflow-node--approval .target'));
  await page.getByRole('button', { name: 'Упорядочить' }).click();
  const edge = page.locator('.vue-flow__edge-path');
  await expect(edge).toHaveCSS('stroke-width', '2px');
  const point = await edge.evaluate((el) => {
    const path = el as SVGPathElement;
    const p = path.getPointAtLength(path.getTotalLength() / 2);
    const m = path.getScreenCTM()!;
    return { x: p.x * m.a + p.y * m.c + m.e, y: p.x * m.b + p.y * m.d + m.f };
  });
  await page.mouse.move(point.x, point.y);
  await page.getByRole('button', { name: 'Удалить связь', exact: true }).click();
  await expect(page.locator('.vue-flow__edge')).toHaveCount(0);
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  await page.getByRole('link', { name: 'Автоматизации', exact: true }).click();
  await page.getByRole('link', { name: /Проверка редактора/ }).click();
  await page.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
  await expect(page.locator('.vue-flow__edge')).toHaveCount(0);
});

test('record nodes hide versions and use a picker for relation fields', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await page.getByRole('button', { name: 'Обновить запись', exact: true }).click();
  await choose(page, 'Объект шага', 'WorkItem');
  await expect(page.getByText('Версия записи', { exact: true })).toHaveCount(0);
  await choose(page, 'Добавить поле шага', 'parent');
  const field = page.locator('.field-segments').filter({
    has: page.getByRole('combobox', { name: 'parent', exact: true }),
  });
  const actions = field.locator(':scope > button');
  await expect(actions.nth(0).locator('.tabler-icon-list-search')).toBeVisible();
  await expect(actions.nth(1)).toHaveAccessibleName('parent: выражение');
  await actions.nth(0).click();
  const picker = page.getByRole('dialog', { name: /^Выбрать:/ });
  await expect(picker.getByRole('button', { name: 'Запись для выбора' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await page.getByRole('combobox', { name: 'parent', exact: true }).fill('Запись');
  await page.getByRole('option', { name: 'Запись для выбора', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'parent 1', exact: true })).toHaveValue(
    'Запись для выбора',
  );
  await expect(page.getByRole('textbox', { name: 'Путь к результату', exact: true })).toHaveCount(
    0,
  );
  expect(errors).toEqual([]);
});

test('approval config offers standard field types and relation targets', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await page.getByRole('button', { name: 'Согласование', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  await choose(page, 'Тип поля задания 1', 'Связь');
  await page.getByRole('button', { name: 'Допустимые сущности', exact: true }).click();
  await page.getByRole('option', { name: 'WorkItem', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
});

for (const multiple of [false, true]) {
  test(`approval modal submits standard numeric values and a selected ${multiple ? 'multi-' : ''}relation`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const query = multiple ? 'tasks&typed&multiple-relation' : 'tasks&typed';
    await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?${query}`);
    await page.getByRole('button', { name: /Согласовать тестовый запрос/ }).click();
    await page.getByLabel('Количество', { exact: false }).fill('3');
    const picker = page.getByRole('button', { name: 'Выбрать запись…', exact: true });
    await expect(picker.locator('.tabler-icon-list-search')).toBeVisible();
    await picker.click();
    await page
      .getByRole(multiple ? 'option' : 'button', { name: 'Запись для выбора', exact: true })
      .click();
    await page.getByRole('button', { name: 'Согласовать', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test('numeric mappings offer only compatible predecessor results', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await page.getByRole('button', { name: 'Создать запись', exact: true }).click();
  await choose(page, 'Объект шага', 'WorkItem');
  await page.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
  await page
    .locator('.workflow-node--trigger .source')
    .dragTo(page.locator('.workflow-node--create .target'));
  await page.getByRole('button', { name: 'Обновить запись', exact: true }).click();
  await choose(page, 'Объект шага', 'WorkItem');
  await page.getByRole('button', { name: 'Закрыть настройки', exact: true }).click();
  await page.getByRole('button', { name: 'Упорядочить' }).click();
  await page
    .locator('.workflow-node--create .source')
    .dragTo(page.locator('.workflow-node--update .target'));
  await page.locator('.workflow-node--update').click();
  await choose(page, 'Добавить поле шага', 'quantity');
  await page.getByRole('button', { name: 'quantity: выражение', exact: true }).click();
  await page.getByRole('button', { name: 'quantity: вставить поле', exact: true }).click();
  const available = page.locator('.expression-catalog');
  await available.getByRole('searchbox').fill('Создать запись');
  await expect(available.locator('[data-source]')).toHaveText([
    'Создать запись → Служебные поля → Версия записи',
    'Создать запись → quantity',
  ]);
  await available.getByRole('treeitem', { name: 'Создать запись → quantity', exact: true }).click();
  await expect(
    page.getByRole('textbox', { name: 'quantity: текст выражения', exact: true }),
  ).toContainText('quantity');
  await expect(page.getByRole('textbox', { name: /путь к значению/ })).toHaveCount(0);
});

test('workflow palette applies one accepted touch drag and preserves click to add', async ({
  browser,
}) => {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 1400, height: 900 } });
  try {
    await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
    const palette = page.locator('.workflow-palette');
    const source = palette.getByRole('button', { name: 'HTTP-запрос', exact: true });
    const pane = page.locator('.vue-flow__pane');
    const graph = page.locator('.vue-flow__node');
    await expect(graph).toHaveCount(1);
    const original = await graph.count();
    await source.scrollIntoViewIfNeeded();
    const from = (await source.boundingBox())!;
    const to = (await pane.boundingBox())!;
    const session = await page.context().newCDPSession(page);
    const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
    const end = { x: to.x + to.width * 0.4, y: to.y + to.height * 0.4 };
    expect(
      await source.evaluate(
        (element, center) => element.contains(document.elementFromPoint(center.x, center.y)),
        start,
      ),
    ).toBe(true);
    expect(
      await page.evaluate(
        (center) =>
          Boolean(document.elementFromPoint(center.x, center.y)?.closest('.workflow-canvas')),
        end,
      ),
    ).toBe(true);
    async function touch(
      type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
      point?: { x: number; y: number },
    ) {
      await session.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: point ? [{ ...point, id: 1 }] : [],
      });
    }
    await touch('touchStart', start);
    await touch('touchMove', end);
    await touch('touchCancel');
    await expect(graph).toHaveCount(original);
    await touch('touchStart', start);
    await touch('touchMove', end);
    await touch('touchEnd');
    await expect(graph).toHaveCount(original + 1);
    await palette.getByRole('button', { name: 'HTTP-запрос', exact: true }).click();
    await expect(graph).toHaveCount(original + 2);
  } finally {
    await page.close();
  }
});
