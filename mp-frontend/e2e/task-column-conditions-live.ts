import { expect, type Page } from '@playwright/test'

// Continue the disposable two-session Kanban check with its existing parent.
export async function checkTaskColumnConditions(page: Page, { listId, id, title, headers }: {
  listId: string; id: string; title: string; headers: Record<string, string>
}) {
  const records = '/api/web/records/'
  const destination = page.getByRole('region', { name: 'Новый', exact: true })
  const stageId = await destination.getAttribute('data-column')
  const boardName = 'Я · Production'
  const board = await page.request.post(records + 'TaskBoard', { headers, data: { values: { name: boardName, listId } } })
  expect(board.status()).toBe(201)
  const boardId = (await board.json()).id
  const child = await page.request.post(records + 'Task', { headers, data: { values: {
    name: 'Proof ' + title, listId, boardId, parentTaskId: id,
  } } })
  expect(child.status()).toBe(201)
  const proof = await child.json()
  // The two API writes can refresh the board picker and detach an open column menu.
  await page.reload()
  const boards = page.getByRole('group', { name: /^(Board|Доска)$/ })
  await boards.getByRole('button', { name: boardName, exact: true }).click()
  await expect(destination.getByRole('button', { name: 'Proof ' + title, exact: true })).toBeVisible()
  await boards.getByRole('button', { name: 'Основная', exact: true }).click()
  const source = page.getByRole('region', { name: 'В работе', exact: true })
  await expect(source.getByRole('button', { name: title, exact: true })).toBeVisible()
  const edit = async () => {
    await destination.getByRole('button', { name: /^(Column settings|Настройки колонки) · Новый$/ }).click()
    await page.getByRole('menuitem', { name: /^(Column settings|Настройки колонки)$/ }).click()
  }
  await edit()
  const apply = /^(Apply|Применить)$/
  const filter = page.getByRole('dialog', { name: /^(Filter|Фильтр)$/ })
  const choose = async (name: RegExp, option: RegExp | string) => {
    await filter.getByRole('combobox', { name }).last().click()
    await page.getByRole('option', { name: option, exact: true }).click()
  }
  const target = /^(Check task|Проверять)$/
  const none = /^(No matching subtask|Нет подходящих подзадач)$/
  const field = /^(Field|Поле)$/
  const value = /^(Value|Значение)$/
  await page.getByRole('button', { name: /^(Add condition|Добавить условие)$/ }).click()
  await choose(target, none)
  await choose(field, /^(Board|Доска)$/)
  await choose(value, boardName)
  await filter.getByRole('button', { name: /^(Condition|Условие)$/ }).click()
  await choose(field, /^(Board column|Колонка доски)$/)
  await choose(value, 'Новый')
  await filter.getByRole('button', { name: apply }).click()
  const save = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/TaskStage/' + stageId))
  await page.getByRole('button', { name: apply }).click()
  expect((await save).status()).toBe(200)
  await page.reload()
  await edit()
  await page.getByRole('button', { name: /^(Edit condition|Изменить условие)$/ }).click()
  await expect(filter.getByRole('combobox', { name: target })).toHaveText(none)
  await expect(filter.getByRole('combobox', { name: value }).first()).toHaveValue(boardName)
  const path = records + 'Task/' + id
  const current = await (await page.request.get(path)).json()
  const move = () => page.request.patch(path, { headers, data: { version: current.version, values: { stageId } } })
  const denied = await move()
  expect(denied.status()).toBe(400)
  expect(await denied.text()).toContain('kanban_entry')
  const done = await page.request.patch(records + 'Task/' + proof.id, { headers, data: {
    version: proof.version, values: { status: 'completed' },
  } })
  expect(done.status()).toBe(200)
  expect((await move()).status()).toBe(200)
  await page.reload()
  await expect(destination.getByRole('button', { name: title, exact: true })).toBeVisible()
}
