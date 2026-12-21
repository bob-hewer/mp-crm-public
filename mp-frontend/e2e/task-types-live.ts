import { expect, type Page } from '@playwright/test'

// The caller signs into the disposable installation and supplies its marker.
export async function checkTaskTypes(page: Page, marker: string) {
  const auth = await page.request.get('/api/web/iam/auth')
  const headers = { origin: new URL(page.url()).origin, 'x-csrf-token': (await auth.json()).csrfToken }
  const listName = 'types-' + marker
  const list = await page.request.post('/api/web/records/TaskList', {
    headers, data: { values: { name: listName, private: true } },
  })
  expect(list.status()).toBe(201)
  const listId = (await list.json()).id
  const path = '/crm/tasks/' + listId
  const dialog = page.getByRole('dialog', { name: new RegExp(' · ' + listName + '$') })
  const typeName = 'listen-' + marker
  const title = dialog.getByRole('textbox', { name: /^(Name|Название)$/ })
  const menu = dialog.getByRole('button', { name: new RegExp(' · ' + typeName + '$') })
  async function open() {
    await page.locator('[data-shell=menu]').getByRole('button', { name: new RegExp(' · ' + listName + '$') }).click()
    await page.getByRole('menuitem', { name: /^(Settings|Настройки)$/ }).click()
    await dialog.getByRole('tab', { name: /^(Task types|Типы задач)$/ }).click()
  }
  await page.goto(path)
  await open()
  const create = dialog.getByRole('button', { name: /^(Create|Создать)$/ })
  await create.click()
  await title.fill(typeName)
  const workload = dialog.getByRole('combobox', { name: /^(Performer workload|Занятость исполнителя)$/ })
  await expect(workload).toContainText('WIP')
  await workload.click()
  await page.getByRole('option', { name: /^(Personal attendance|Личное присутствие)$/ }).click()
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await dialog.getByRole('combobox', { name: /^(Board|Доска)$/ }).click()
  await page.getByRole('option', { name: 'Основная' }).click()
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await dialog.getByRole('switch', { name: /^(Require a result|Требовать результат)$/ }).click()
  const saved = page.waitForResponse('**/records/TaskType')
  await create.click()
  const response = await saved
  expect(response.status()).toBe(201)
  const type = await response.json()
  expect(type.values).toMatchObject({ name: typeName, boardId: expect.any(String), personMode: 'booking', requireOutcome: true })
  await expect(menu).toBeVisible()
  await dialog.getByRole('button', { name: /^(Cancel|Отмена)$/ }).click()
  await expect(page).toHaveURL(path)

  const taskName = 'review-' + marker
  await page.getByRole('textbox', { name: /^(Add task|Добавить задачу)$/ }).fill(taskName)
  await page.getByRole('button', { name: /^(More task settings|Другие настройки задачи)$/ }).click()
  // Quick entry focuses the first editable picker in the popover.
  await page.getByRole('combobox', { name: /^(Assignee|Исполнитель)$/, expanded: true }).press('Escape')
  await page.getByRole('combobox', { name: /^(Task type|Тип задачи)$/ }).click()
  await page.getByRole('option', { name: typeName }).click()
  await page.keyboard.press('Escape')
  await page.getByRole('combobox', { name: /^(Board column|Колонка доски)$/ }).click()
  await page.getByRole('option', { name: 'Новый' }).click()
  const created = page.waitForResponse('**/records/Task/drafts/*/save')
  await page.getByRole('button', { name: /^(Add|Добавить)$/ }).click()
  const task = await (await created).json()
  expect(task.values).toMatchObject({ name: taskName, taskTypeId: type.id, boardId: type.values.boardId, listId })
  await page.reload()
  await open()
  await menu.click()
  await expect(page.getByRole('menuitem')).toHaveText([/^(Edit|Изменить)$/])
  await page.getByRole('menuitem', { name: /^(Edit|Изменить)$/ }).click()
  await title.fill(typeName + '-2')
  const changed = page.waitForResponse('**/records/TaskType/' + type.id)
  await dialog.getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
  expect((await changed).status()).toBe(200)
  await expect(dialog.getByRole('listitem').filter({ hasText: typeName + '-2' })).toContainText('Основная')
  const read = await page.request.post('/api/web/records/Task/query', {
    headers, data: { id: task.id, fields: ['taskType', 'board', 'list'], limit: 1 },
  })
  expect((await read.json()).items[0].values).toMatchObject({
    listId, taskTypeId: type.id, taskTypeName: typeName + '-2', boardId: type.values.boardId,
  })
}
