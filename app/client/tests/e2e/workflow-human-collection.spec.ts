import { test, expect, devices } from '@playwright/test';
const fixture = process.env['MP_CRM_WORKFLOW_FIXTURE_URL'];
test.skip(!fixture, 'Requires the workflow Vite fixture server');
for (const layout of ['desktop', 'medium', 'mobile'] as const)
  test(`inline form captures repeatable rows on ${layout}`, async ({ browser }) => {
    const context = await browser.newContext(
      layout === 'mobile'
        ? { ...devices['Pixel 7'] }
        : { viewport: { width: layout === 'medium' ? 920 : 1600, height: 1000 } },
    );
    try {
      const page = await context.newPage();
      await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?inline-form`);
      const dialog = page.getByRole('dialog', { name: 'Согласовать тестовый запрос' });
      await expect(dialog).toBeVisible();
      const add = dialog.getByRole('button', { name: 'Добавить строку', exact: true });
      await add.click();
      const table = dialog.getByRole('table', { name: 'Songs' });
      const cards = dialog.locator('[data-collection-card]');
      const rows = layout === 'desktop' ? table.locator('tbody tr') : cards;
      if (layout === 'desktop') {
        await expect(table.getByRole('columnheader', { name: 'Composer' })).toBeVisible();
        await expect(cards).toHaveCount(0);
      } else {
        await expect(table).toHaveCount(0);
        await expect(cards).toHaveCount(1);
      }
      const inputs = rows.first().getByRole('textbox');
      await expect(inputs).toHaveCount(4);
      const tops = await inputs.evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().top),
      );
      expect(new Set(tops).size).toBe(layout === 'desktop' ? 1 : 4);
      await inputs.first().fill('First');
      await add.click();
      await rows.nth(1).getByRole('textbox', { name: 'Song', exact: true }).fill('Second');
      await add.click();
      await rows.nth(2).getByRole('textbox', { name: 'Song', exact: true }).fill('Discard');
      await rows.nth(2).getByRole('button', { name: 'Удалить строку', exact: true }).click();
      await dialog.locator('button[type=submit]').click();
      await expect(dialog).toHaveCount(0);
      expect(await page.evaluate(() => Reflect.get(window, 'inlineWorkflowResponse')())).toEqual({
        songs: [{ name: 'First' }, { name: 'Second' }],
      });
    } finally {
      await context.close();
    }
  });

test('an unfinished typed collection cell survives a switch to row cards', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?inline-form&numeric-rows`);
  const dialog = page.getByRole('dialog', { name: 'Согласовать тестовый запрос' });
  await dialog.getByRole('button', { name: 'Добавить строку' }).click();
  await expect(dialog.getByRole('table')).toBeVisible();
  const song = dialog.getByRole('textbox', { name: 'Song', exact: true });
  const count = dialog.getByRole('textbox', { name: 'Count', exact: true });
  const submit = dialog.locator('button[type=submit]');
  await song.fill('Song');
  await count.fill('-');
  await expect(submit).toBeDisabled();

  await page.setViewportSize({ width: 400, height: 900 });
  await expect(dialog.locator('[data-collection-card]')).toBeVisible();
  await expect(count).toHaveValue('-');
  await expect(song).toHaveValue('Song');
  await expect(submit).toBeDisabled();
  await count.fill('2');
  await submit.click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, 'inlineWorkflowResponse')())).toEqual({
    songs: [{ name: 'Song', note: 2 }],
  });
});

test('designer persists inline delivery and typed collection columns', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`);
  await page.getByRole('button', { name: 'Запрос информации', exact: true }).click();
  async function textGeometry(name: string) {
    return page.getByRole('textbox', { name, exact: true }).evaluate((control) => {
      const box = (control.closest('.field-segments') ?? control).getBoundingClientRect();
      const bounds = control.getBoundingClientRect(),
        style = getComputedStyle(control);
      return {
        height: box.height,
        top: bounds.top - box.top + parseFloat(style.paddingTop),
        left: bounds.left - box.left + parseFloat(style.paddingLeft),
        font: style.fontFamily,
        size: style.fontSize,
        weight: style.fontWeight,
        line: style.lineHeight,
      };
    });
  }
  const nodeTitle = await textGeometry('Название');
  expect(await textGeometry('Заголовок задания')).toEqual(nodeTitle);
  expect(await textGeometry('Описание')).toEqual(nodeTitle);
  async function choose(label: string, option: string) {
    const select = page.getByRole('combobox', { name: label, exact: true });
    await select.click();
    await page.getByRole('option', { name: option, exact: true }).click();
  }
  const recipient = page.getByText('Кому отправить задание', { exact: true });
  await expect(recipient).toBeVisible();
  await choose('Способ показа формы', 'Открыть сразу');
  await expect(recipient).toHaveCount(0);
  await page.getByRole('button', { name: 'Добавить поле', exact: true }).click();
  await page.getByRole('combobox', { name: 'Тип поля задания 1', exact: true }).first().click();
  await page.getByRole('option', { name: 'Повторяемые строки', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить колонку', exact: true }).click();
  const columns = page.locator('.node-settings fieldset fieldset');
  await expect(columns).toHaveCount(2);
  await columns.first().getByRole('combobox').first().click();
  await page.getByRole('option', { name: 'Множественная связь', exact: true }).click();
  await columns.first().getByRole('button', { name: 'Допустимые сущности' }).click();
  await page.getByRole('option', { name: 'WorkItem', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText('Сохранено · редакция 2')).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        Reflect.get(window, 'workflowFixtureSnapshot')().graph.nodes.find(
          (node: { kind: string }) => node.kind === 'form',
        ).config,
    ),
  ).toMatchObject({
    delivery: 'inline',
    fields: [
      {
        kind: 'collection',
        columns: [{ kind: 'relation_many', allowedObjects: ['WorkItem'] }, { kind: 'short_text' }],
      },
    ],
  });
});

test('tags select and remove artists without stretching the adjacent song input', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 950 });
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?inline-form&artist-rows`);
  const dialog = page.getByRole('dialog', { name: 'Согласовать тестовый запрос' });
  await dialog.getByRole('button', { name: 'Добавить строку' }).click();
  const search = dialog.getByRole('combobox');
  await search.click();
  const option = page.getByRole('option', { name: 'Запись для выбора' });
  await option.click();
  const tag = dialog.locator('[data-slot="item"]:has([data-slot="itemDelete"])');
  await expect(tag).toHaveText('Запись для выбора');
  await expect(tag).toHaveClass(/rounded-sm/);
  await page.keyboard.press('Escape');
  await tag.locator('[data-slot="itemDelete"]').click();
  await expect(tag).toHaveCount(0);
  await search.click();
  await option.click();
  const title = dialog.getByRole('textbox', { name: /Song title/ });
  await title.fill('Песня');
  const box = (await title.boundingBox())!;
  expect(box.height).toBeLessThanOrEqual(36);
  expect(box.width).toBeLessThanOrEqual(320);
  await dialog.locator('button[type=submit]').click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, 'inlineWorkflowResponse')())).toEqual({
    songs: [{ artists: ['00000000-0000-4000-8000-000000000010'], song: 'Песня' }],
  });
});
