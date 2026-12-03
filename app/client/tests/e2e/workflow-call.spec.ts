import { test, expect } from '@playwright/test';

const fixture = process.env['MP_CRM_WORKFLOW_FIXTURE_URL'];
test.skip(!fixture, 'Requires the workflow Vite fixture server');

test('create a child with a parameter from the call inspector and return to the parent', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${fixture}/tests/fixtures/workflow-editor.html`, {
    waitUntil: 'domcontentloaded',
  });
  await page.getByRole('button', { name: 'Вызвать автоматизацию', exact: true }).click();
  const inspector = page.locator('.workflow-inspector');
  await inspector.getByRole('combobox').first().click();
  await page.getByRole('option', { name: 'Входные параметры' }).click();
  await inspector.getByRole('button', { name: 'Добавить параметр' }).click();
  await inspector.getByRole('textbox', { name: 'Ключ 1' }).fill('payload');
  await inspector.getByRole('textbox', { name: 'Значение 1' }).fill('data');
  await inspector
    .getByRole('textbox', { name: 'Название новой автоматизации' })
    .fill('Child procedure');
  await inspector.getByRole('button', { name: 'Создать и открыть' }).click();
  await expect(page.getByRole('button', { name: 'Изменить название' })).toHaveText(
    'Child procedure',
  );
  await page.locator('.vue-flow__node').first().click();
  await expect(page.getByRole('textbox', { name: 'Имя параметра' })).toHaveValue('payload');
  await page.getByRole('button', { name: 'К вызывающей автоматизации' }).click();
  await expect(page.getByRole('button', { name: 'Изменить название' })).toHaveText(
    'Проверка редактора',
  );
  await expect(
    page.locator('.vue-flow__node').filter({ hasText: 'Вызвать автоматизацию' }),
  ).toBeVisible();
});
