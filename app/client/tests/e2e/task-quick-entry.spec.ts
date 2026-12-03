/** Real keyboard/form behavior with controlled HTTP responses; no CRM data is changed. */
import { test, expect, type Page } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');

async function captureCreates(page: Page) {
  const writes: { values: Record<string, unknown> }[] = [];
  await page.route('**/api/records/Task', async (route) => {
    expect(route.request().method()).toBe('POST');
    const body = route.request().postDataJSON() as { values: Record<string, unknown> };
    writes.push(body);
    await route.fulfill({
      json: {
        objectKey: 'Task',
        id: 'a0000000-0000-4000-8000-00000000000a',
        version: 1,
        createdAt: '',
        updatedAt: '',
        createdBy: null,
        updatedBy: null,
        deletedAt: null,
        values: body.values,
      },
    });
  });
  return writes;
}

const contexts = [
  {
    surface: 'kanban',
    values: {
      lists: ['20000000-0000-4000-8000-000000000002'],
      canonicalValue: 'Filtered value',
      boardId: '60000000-0000-4000-8000-000000000006',
      stageId: '70000000-0000-4000-8000-000000000007',
      typeId: '80000000-0000-4000-8000-000000000008',
      assignee: '90000000-0000-4000-8000-000000000009',
    },
  },
  {
    surface: 'subtask',
    values: {
      lists: ['20000000-0000-4000-8000-000000000002'],
      parent: '30000000-0000-4000-8000-000000000003',
    },
  },
  {
    surface: 'crm',
    values: {
      parent: '50000000-0000-4000-8000-000000000005',
      contexts: [{ objectKey: 'Project', recordId: '40000000-0000-4000-8000-000000000004' }],
    },
  },
] as const;

for (const { surface, values } of contexts) {
  test(`Enter creates a ${surface} task directly and preserves its destination`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const writes = await captureCreates(page);
    await page.goto(`${fixture}/tests/fixtures/task-quick-entry.html?surface=${surface}`);
    if (surface === 'crm') await page.getByRole('button', { name: 'Добавить задачу' }).click();
    const title = page.getByRole('textbox', { name: 'Название новой задачи' });
    await title.fill(`Quick ${surface} task`);
    await title.press('Enter');
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]?.values).toEqual({ ...values, name: `Quick ${surface} task` });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Добавить задачу' })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('the board type menu returns focus to the inline draft and preserves its selected type', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const writes = await captureCreates(page);
  await page.goto(`${fixture}/tests/fixtures/task-quick-entry.html?surface=board-toolbar`);
  await page.getByRole('button', { name: 'Browser board', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить задачу', exact: true }).click();
  const title = page.getByRole('textbox', { name: 'Название новой задачи' });
  await title.fill('Keep this toolbar draft');
  await page.getByRole('button', { name: 'Создать', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Meeting', exact: true }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(title).toBeFocused();
  await expect(title).toHaveValue('Keep this toolbar draft');
  await title.press('Enter');
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]?.values).toEqual({
    name: 'Keep this toolbar draft',
    lists: ['20000000-0000-4000-8000-000000000002'],
    boardId: '60000000-0000-4000-8000-000000000006',
    stageId: '70000000-0000-4000-8000-000000000007',
    typeId: 'meeting',
  });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('calendar creation stays in the record dialog until explicit save', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const writes = await captureCreates(page);
  await page.goto(`${fixture}/tests/fixtures/task-quick-entry.html?surface=calendar`);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const title = dialog.getByRole('textbox', { name: 'Название', exact: true });
  await expect(title).toHaveValue('Calendar task');
  await title.fill('Calendar task updated');
  const details = dialog.getByRole('textbox', { name: 'canonicalValue', exact: true });
  await details.fill('Calendar value');
  await details.press('Enter');
  expect(writes).toHaveLength(0);
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: /Сохранить|Save/, exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]?.values).toEqual(
    expect.objectContaining({
      name: 'Calendar task updated',
      canonicalValue: 'Calendar value',
      lists: ['20000000-0000-4000-8000-000000000002'],
    }),
  );
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});
