import { test, expect, type Page, type Locator } from '@playwright/test';
import type { WorkflowDefinition } from '@platform/automations/application/workflows-api';
const fixture = process.env['MP_CRM_WORKFLOW_FIXTURE_URL'];
test.skip(!fixture, 'Requires an isolated Vite workflow fixture server');
const viewNode = (page: Page, id: string) => page.locator(`.vue-flow__node[data-id="${id}"]`);
async function saved(page: Page): Promise<WorkflowDefinition> {
  return page.evaluate(() =>
    (Reflect.get(window, 'workflowFixtureSnapshot') as () => WorkflowDefinition)(),
  );
}
async function closeInspector(page: Page) {
  await expect(page.locator('.workflow-editor')).toBeVisible();
  const close = page.getByRole('button', { name: 'Закрыть настройки', exact: true });
  if (await close.count()) await close.click();
}
async function reopen(page: Page) {
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await expect(page.getByText(/Сохранено · редакция/)).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Fixture navigation' })
    .getByRole('link', { name: 'Автоматизации', exact: true })
    .click();
  await page.getByRole('link', { name: 'Проверка редактора', exact: true }).click();
  await expect(viewNode(page, 'outer')).toBeVisible();
}
async function insertOn(page: Page, edge: Locator, label: string) {
  const point = await edge.locator('.vue-flow__edge-path').evaluate((element) => {
    const path = element as SVGPathElement;
    const point = path.getPointAtLength(path.getTotalLength() / 2);
    const matrix = path.getScreenCTM()!;
    return {
      x: point.x * matrix.a + point.y * matrix.c + matrix.e,
      y: point.x * matrix.b + point.y * matrix.d + matrix.f,
    };
  });
  await page.mouse.move(point.x, point.y);
  const id = await edge.getAttribute('data-id');
  await page
    .locator(`[data-edge-controls="${id}"]`)
    .getByRole('button', { name: 'Вставить шаг', exact: true })
    .click();
  await page.locator('.workflow-palette').getByRole('button', { name: label, exact: true }).click();
}

test('inline loops: saved nested body stays on one canvas with scoped item and index sources', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1800, height: 1100 });
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?inline-loops`);
  await expect(page.locator('.vue-flow__node')).toHaveCount(7);
  await expect(page.locator('.workflow-node--trigger')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Открыть шаги цикла' })).toHaveCount(0);
  await closeInspector(page);
  await viewNode(page, 'outer/update').click();
  await expect(page.locator('.workflow-membership')).toContainText('Выбранные записи');
  await page.getByRole('button', { name: 'Запись: вставить поле', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Поиск поля или результата' }).fill('item.id');
  await expect(page.locator('[data-source="item.id"]')).toBeVisible();
  await expect(page.locator('[data-source="input.record.id"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await closeInspector(page);
  await viewNode(page, 'outer/inner/read').click();
  await expect(page.locator('.workflow-membership')).toContainText(
    'Выбранные записи / Связанные записи',
  );
  await expect(
    page.getByRole('textbox', {
      name: 'Запись (пусто — поиск по фильтрам): текст выражения',
      exact: true,
    }),
  ).toHaveText('Текущий элемент');
  await page
    .getByRole('button', { name: 'Запись (пусто — поиск по фильтрам): вставить поле', exact: true })
    .click();
  await expect(page.locator('[data-source="item"]')).toBeVisible();
  await expect(page.locator('[data-source="item.id"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await closeInspector(page);
  await viewNode(page, 'outer/check').click();
  await page
    .getByRole('button', { name: 'Проверяемое значение: вставить поле', exact: true })
    .click();
  await expect(page.locator('[data-source="index"]')).toBeVisible();
  await page.getByRole('searchbox', { name: 'Поиск поля или результата' }).fill('item.version');
  await expect(page.locator('[data-source="item.version"]')).toBeVisible();
  await page.keyboard.press('Escape');
  const original = await saved(page);
  await reopen(page);
  expect(await saved(page)).toEqual(original);
  await closeInspector(page);
  await page.screenshot({ path: info.outputPath('inline-nested-loops.png'), fullPage: true });
  for (const width of [1800, 1100]) {
    await page.setViewportSize({ width, height: 1000 });
    const rows = await page.locator('.workflow-palette-item').evaluateAll((buttons) =>
      buttons.map((button) => ({
        text: button.textContent?.trim(),
        justify: getComputedStyle(button).justifyContent,
        whiteSpace: getComputedStyle(button.lastElementChild!).whiteSpace,
        scrollWidth: button.scrollWidth,
        clientWidth: button.clientWidth,
      })),
    );
    expect(
      rows.filter(
        (row) =>
          !['flex-start', 'start', 'flow-start'].includes(row.justify) ||
          row.whiteSpace !== 'nowrap' ||
          row.scrollWidth > row.clientWidth + 1,
      ),
    ).toEqual([]);
  }
  expect(errors).toEqual([]);
});

test('inline loops: insertion on existing body edge preserves done path and saves without overlap', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1800, height: 1100 });
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?inline-loops`);
  const original = await saved(page);
  await closeInspector(page);
  await insertOn(
    page,
    page.locator('.vue-flow__edge[data-id="entry:outer/trigger:next"]'),
    'HTTP-запрос',
  );
  await page
    .locator('.workflow-inspector')
    .getByRole('textbox', { name: 'Название', exact: true })
    .fill('Перед проверкой');
  await reopen(page);
  const value = await saved(page);
  expect(value.graph.edges).toEqual(original.graph.edges);
  expect(value.graph.nodes.find((node) => node.id === 'after')).toEqual(
    original.graph.nodes.find((node) => node.id === 'after'),
  );
  const body = value.graph.nodes.find((node) => node.id === 'outer')!.body!;
  const inserted = body.nodes.find((node) => node.label === 'Перед проверкой')!;
  const old = body.nodes.find((node) => node.id === 'check')!;
  expect(body.edges).toEqual(
    expect.arrayContaining([
      { source: 'trigger', target: inserted.id, port: 'next' },
      { source: inserted.id, target: 'check', port: 'next' },
    ]),
  );
  expect(old.config).toEqual(original.graph.nodes[1]!.body!.nodes[1]!.config);
  expect(Math.abs(old.position.y - inserted.position.y)).toBeGreaterThanOrEqual(120);
  expect(value.trigger.config).toEqual({ actionId: '00000000-0000-4000-8000-000000000042' });
  await closeInspector(page);
  await expect(viewNode(page, `outer/${inserted.id}`)).toBeVisible();
  await page.screenshot({ path: info.outputPath('inline-body-insertion.png'), fullPage: true });
});

test('inline loops: branch insertion, nested empty loop and deletion keep scoped persistence', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1800, height: 1100 });
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html?inline-loops`);
  await closeInspector(page);
  await insertOn(
    page,
    page.locator('.vue-flow__edge[data-id="return:outer/check:false"]'),
    'Для каждого',
  );
  await page
    .locator('.workflow-inspector')
    .getByRole('textbox', { name: 'Название', exact: true })
    .fill('Дополнительный цикл');
  await page.getByRole('button', { name: 'Добавить шаг цикла', exact: true }).last().click();
  await page
    .locator('.workflow-palette')
    .getByRole('button', { name: 'HTTP-запрос', exact: true })
    .click();
  await page
    .locator('.workflow-inspector')
    .getByRole('textbox', { name: 'Название', exact: true })
    .fill('Вложенный вызов');
  await reopen(page);
  let value = await saved(page);
  const body = value.graph.nodes.find((node) => node.id === 'outer')!.body!;
  const loop = body.nodes.find((node) => node.label === 'Дополнительный цикл')!;
  expect(body.edges).toContainEqual({ source: 'check', target: loop.id, port: 'false' });
  const added = loop.body!.nodes.find((node) => node.label === 'Вложенный вызов')!;
  expect(loop.body!.edges).toEqual([{ source: 'trigger', target: added.id, port: 'next' }]);
  await closeInspector(page);
  await viewNode(page, `outer/${loop.id}/${added.id}`).click();
  await page.getByRole('button', { name: 'Удалить шаг', exact: true }).click();
  await reopen(page);
  value = await saved(page);
  expect(
    value.graph.nodes[1]!.body!.nodes.find((node) => node.id === loop.id)!.body!,
  ).toMatchObject({ nodes: [{ id: 'trigger' }], edges: [] });
  expect(
    value.graph.nodes[1]!.body!.nodes.find((node) => node.id === 'inner')!.body!.nodes.find(
      (node) => node.id === 'read',
    )!.config['recordId'],
  ).toEqual({ $expr: 'item' });
  await closeInspector(page);
  await page.screenshot({ path: info.outputPath('inline-branch-empty-loop.png'), fullPage: true });
});
