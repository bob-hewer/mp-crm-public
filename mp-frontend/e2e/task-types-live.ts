import { expect, type Page } from '@playwright/test'

// The caller signs into the disposable installation and supplies its marker.
export async function checkTaskTypes(page: Page, marker: string) {
  const auth = await page.request.get('/api/web/iam/auth')
  expect(auth.status()).toBe(200)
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
  // Factory tasks use quick entry. Assign the type on the full card once the task has a placement.
  await page.getByRole('tab', { name: /^(Boards|Доски)$/ }).click()
  const lane = page.getByRole('region', { name: 'Новый', exact: true })
  const entry = lane.getByRole('textbox', { name: /^(Add task|Добавить задачу)$/ })
  await entry.fill(taskName)
  const placement = { listId, boardId: type.values.boardId, stageId: await lane.getAttribute('data-column') }
  expect(placement.stageId).toBeTruthy()
  const created = page.waitForResponse('**/records/Task/drafts/*/save')
  await entry.press('Enter')
  const savedTask = await created
  expect(savedTask.status()).toBe(201)
  const task = await savedTask.json()
  expect(task.values).toMatchObject({ name: taskName, ...placement })
  await lane.getByRole('button', { name: taskName, exact: true }).click()
  const field = page.locator('[data-placement=taskType]')
  await field.getByRole('combobox').click()
  const assigned = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/records/Task/' + task.id))
  await page.getByRole('option', { name: typeName, exact: true }).click()
  const updated = await assigned
  expect(updated.status()).toBe(200)
  expect((await updated.json()).values).toMatchObject({ taskTypeId: type.id, ...placement })
  await expect(field).toContainText(typeName)
  await page.goto(path)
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
    headers, data: { id: task.id, fields: ['taskType', 'board', 'list', 'stage'], limit: 1 },
  })
  expect(read.status()).toBe(200)
  expect((await read.json()).items[0].values).toMatchObject({
    taskTypeId: type.id, taskTypeName: typeName + '-2', ...placement,
  })
}
