import { expect, test } from '@playwright/test';
const fixture = process.env['MP_CRM_CARD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated card fixture server');
test.use({ viewport: { width: 2560, height: 1440 }, reducedMotion: 'reduce' });

test('full card, discussion and related compact card keep adjacent columns without a table gap', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture}/tests/fixtures/card-panel-stack.html`);
  const parent = page.locator('[data-fixture-record="root"]');
  const full = page.locator('.docked-record-pane').filter({ has: parent });
  const list = page.locator('[data-background-list]');
  await expect.poll(async () => Math.round((await full.boundingBox())!.width)).toBe(1290);
  await expect(full).not.toHaveClass(/(?:enter|leave)-active/);
  await parent
    .getByRole('textbox', { name: 'name', exact: true })
    .fill('Сохранённый локальный черновик');
  const original = await parent.getByRole('textbox', { name: 'name', exact: true }).elementHandle();
  await parent.locator('[data-open-discussion]').click();
  const discussion = page.getByLabel('Панель карточки', { exact: true });
  await expect(discussion.getByText('Обсуждение записи', { exact: true })).toBeVisible();
  await expect.poll(async () => Math.round((await full.boundingBox())!.width)).toBe(1290);
  await expect
    .poll(async () => {
      const card = (await full.boundingBox())!;
      return Math.abs(card.x + card.width - (await discussion.boundingBox())!.x);
    })
    .toBeLessThanOrEqual(1);
  const a = (await full.boundingBox())!;
  const b = (await discussion.boundingBox())!;
  const background = (await list.boundingBox())!;
  expect(Math.abs(a.x + a.width - b.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(background.x + background.width - a.x)).toBeLessThanOrEqual(1);
  expect(background.width).toBeGreaterThan(200);
  await page.screenshot({ path: info.outputPath('full-with-discussion.png') });
  await discussion.getByRole('button', { name: 'Назад к карточке', exact: true }).click();
  await expect(discussion).toBeHidden();
  await parent.locator('[data-open-child]').click();
  const child = page
    .locator('.docked-record-pane')
    .filter({ has: page.locator('[data-fixture-record="child"]') });
  await expect(child).toBeVisible();
  await expect
    .poll(async () =>
      Math.abs(
        (await full.boundingBox())!.x +
          (await full.boundingBox())!.width -
          (await child.boundingBox())!.x,
      ),
    )
    .toBeLessThanOrEqual(1);
  await expect(child.getByRole('textbox', { name: 'description', exact: true })).toBeVisible();
  const edge = child.getByRole('separator', { name: 'Изменить ширину: Карточка записи' });
  await edge.press('End');
  await expect.poll(async () => (await child.boundingBox())!.width).toBeGreaterThan(650);
  await expect.poll(async () => Math.round((await full.boundingBox())!.width)).toBe(1290);
  await expect
    .poll(async () => {
      const card = (await full.boundingBox())!;
      return Math.abs(card.x + card.width - (await child.boundingBox())!.x);
    })
    .toBeLessThanOrEqual(1);
  await edge.press('Home');
  await expect.poll(async () => Math.round((await child.boundingBox())!.width)).toBe(650);
  await edge.press('ArrowLeft');
  await expect.poll(async () => Math.round((await child.boundingBox())!.width)).toBe(666);
  await expect(child).not.toHaveClass(/(?:enter|leave)-active/);
  await child.getByRole('button', { name: 'Назад к предыдущей карточке', exact: true }).click();
  await expect(child).toHaveCount(0);
  await expect(parent.getByRole('textbox', { name: 'name', exact: true })).toHaveValue(
    'Сохранённый локальный черновик',
  );
  expect(await original!.evaluate((node) => node.isConnected)).toBe(true);
  expect(errors).toEqual([]);
});

test('constrained discussion overlay keeps the full card mounted and restores it after closing', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(`${fixture}/tests/fixtures/card-panel-stack.html`);
  const parent = page.locator('[data-fixture-record="root"]');
  const pane = page.locator('.docked-record-pane').filter({ has: parent });
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(1290);
  await expect(pane).not.toHaveClass(/(?:enter|leave)-active/);
  await parent.getByRole('textbox', { name: 'name', exact: true }).fill('Не терять карточку');
  await parent.locator('[data-open-discussion]').click();
  const discussion = page.getByLabel('Панель карточки', { exact: true });
  await expect(discussion.getByText('Обсуждение записи', { exact: true })).toBeVisible();
  await expect(pane).toBeVisible();
  const workspace = (await page.locator('[data-panel-workspace]').boundingBox())!;
  await expect
    .poll(async () => {
      const panel = (await discussion.boundingBox())!;
      return panel.x + panel.width;
    })
    .toBeLessThanOrEqual(workspace.x + workspace.width + 1);
  const overlay = (await discussion.boundingBox())!;
  expect(overlay.x).toBeGreaterThanOrEqual(workspace.x);
  expect(overlay.x + overlay.width).toBeLessThanOrEqual(workspace.x + workspace.width + 1);
  await discussion.getByRole('button', { name: 'Назад к карточке', exact: true }).click();
  await expect(discussion).toBeHidden();
  await expect(pane).toBeVisible();
  await expect(parent.getByRole('textbox', { name: 'name', exact: true })).toHaveValue(
    'Не терять карточку',
  );
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(1290);
  await page.screenshot({ path: info.outputPath('constrained-restored-full.png') });
});

test('external chat and creation panes reserve their actual widths without replacing the full editor', async ({
  page,
}, info) => {
  await page.goto(`${fixture}/tests/fixtures/card-panel-stack.html`);
  const parent = page.locator('[data-fixture-record="root"]');
  const full = page.locator('.docked-record-pane').filter({ has: parent });
  const input = parent.getByRole('textbox', { name: 'name', exact: true });
  await input.fill('Черновик переживает внешние панели');
  const original = await input.elementHandle();
  await page.getByRole('button', { name: 'Открыть чат', exact: true }).click();
  const chat = page.getByLabel('Чат', { exact: true });
  await expect(chat).toBeVisible();
  const adjacent = async (panel: typeof chat) => {
    await expect
      .poll(async () => {
        const a = (await full.boundingBox())!;
        const b = (await panel.boundingBox())!;
        return Math.abs(a.x + a.width - b.x);
      })
      .toBeLessThanOrEqual(1);
  };
  await adjacent(chat);
  const chatEdge = chat.getByRole('separator', { name: 'Изменить ширину: Чат' });
  for (let step = 0; step < 10; step++) await chatEdge.press('ArrowLeft');
  await expect.poll(async () => Math.round((await chat.boundingBox())!.width)).toBe(810);
  await adjacent(chat);
  await page.screenshot({ path: info.outputPath('full-with-resized-external-chat.png') });
  await page.setViewportSize({ width: 1366, height: 900 });
  await expect(full).toBeVisible();
  await expect.poll(async () => Math.round((await full.boundingBox())!.width)).toBe(1290);
  await page.setViewportSize({ width: 2560, height: 1440 });
  await adjacent(chat);
  await chat.getByRole('button', { name: 'Закрыть чат', exact: true }).click();
  await expect(chat).toHaveCount(0);
  await page.locator('[data-open-create]').click();
  const creation = page.getByLabel('Создание записи', { exact: true });
  await expect(creation).toBeVisible();
  await adjacent(creation);
  const createEdge = creation.getByRole('separator', { name: 'Изменить ширину: Создание записи' });
  for (let step = 0; step < 10; step++) await createEdge.press('ArrowLeft');
  await expect.poll(async () => Math.round((await creation.boundingBox())!.width)).toBe(810);
  await adjacent(creation);
  await creation.getByRole('textbox', { name: 'Название создаваемой записи' }).fill('Новая запись');
  await page.screenshot({ path: info.outputPath('full-with-resized-create-column.png') });
  await page.getByRole('button', { name: 'Открыть чат', exact: true }).click();
  await expect(creation).toBeHidden();
  await adjacent(chat);
  await chat.getByRole('button', { name: 'Закрыть чат', exact: true }).click();
  await expect(chat).toHaveCount(0);
  await expect(creation).toBeVisible();
  await adjacent(creation);
  await expect(creation.getByRole('textbox', { name: 'Название создаваемой записи' })).toHaveValue(
    'Новая запись',
  );
  await creation.getByRole('button', { name: 'Закрыть карточку', exact: true }).click();
  await expect(creation).toHaveCount(0);
  await expect.poll(async () => Math.round((await full.boundingBox())!.width)).toBe(1290);
  const workspace = (await page.locator('[data-panel-workspace]').boundingBox())!;
  await expect
    .poll(async () => {
      const box = (await full.boundingBox())!;
      return Math.round(box.x + box.width);
    })
    .toBe(Math.round(workspace.x + workspace.width));
  await expect(input).toHaveValue('Черновик переживает внешние панели');
  expect(await original!.evaluate((element) => element.isConnected)).toBe(true);
});
