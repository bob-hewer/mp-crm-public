import { expect, type Page } from '@playwright/test'

// The caller supplies a fresh session on the disposable installation only.
export async function checkCardSources(page: Page, marker: string) {
  const auth = await page.request.get('/api/web/iam/auth')
  expect(auth.status()).toBe(200)
  const headers = { origin: new URL(page.url()).origin, 'x-csrf-token': (await auth.json()).csrfToken }
  const list = await page.request.post('/api/web/records/TaskList', {
    headers, data: { values: { name: 'columns-' + marker, private: true } },
  })
  expect(list.status()).toBe(201)
  const listId: string = (await list.json()).id
  const taskPath = '/crm/tasks/' + listId

  await page.goto('/crm/settings/Task')
  const create = page.getByRole('combobox', { name: /^(Create record · From Kanban|Создать запись · Из канбана)$/ })
  await expect(create).toHaveText(/^(Modal dialog|Модальная)$/)
  await create.click()
  const publish = page.waitForResponse(response =>
    response.request().method() === 'POST' && response.url().endsWith('/api/web/admin/metadata'))
  await page.getByRole('option', { name: /^(Side panel|Боковая)$/ }).click()
  expect((await publish).status()).toBe(200)
  await page.reload()
  await expect(create).toHaveText(/^(Side panel|Боковая)$/)
  const catalog = await page.request.get('/api/web/records')
  expect((await catalog.json()).items).toContainEqual(expect.objectContaining({
    object: 'Task', createBoardCard: 'panel', openBoardCard: 'dialog', openCalendarCard: 'dialog', createCalendarCard: 'dialog',
    openCard: 'panel', createCard: 'dialog', openRelatedCard: 'dialog', createRelatedCard: 'dialog',
  }))

  await page.goto(taskPath)
  const boards = page.getByRole('tab', { name: /^(Boards|Доски)$/ })
  await boards.click()
  // The first two new columns both keep the task open. Status alone would
  // send it to the first column and lose the user's actual selection.
  const lane = page.getByRole('region', { name: 'В работе', exact: true })
  const stageId = await lane.getAttribute('data-column')
  expect(stageId).toBeTruthy()
  const entry = lane.locator('header').getByRole('textbox', { name: /^(Add task|Добавить задачу)$/ })
  const quickName = 'quick-column-' + marker
  await entry.fill(quickName)
  await lane.getByRole('combobox', { name: /^(Priority|Приоритет)$/ }).click()
  await page.getByRole('option', { name: /^(High|Высокий)$/ }).click()
  await lane.getByRole('button', { name: /^(Tomorrow|Завтра)$/ }).click()
  const quickSaved = page.waitForResponse('**/records/Task/drafts/*/save')
  await entry.press('Enter')
  const quickResponse = await quickSaved
  expect(quickResponse.status()).toBe(201)
  const quick = await quickResponse.json()
  await expect(entry).toHaveValue('')
  await page.reload()
  await expect(lane.getByRole('button', { name: quickName, exact: true })).toBeVisible()
  const read = await page.request.post('/api/web/records/Task/query', {
    headers, data: { id: quick.id, fields: ['name', 'list', 'board', 'stage', 'priority', 'start', 'end', 'allDay', 'duration'], limit: 1 },
  })
  expect(read.status()).toBe(200)
  const { values } = (await read.json()).items[0]
  expect(values).toMatchObject({ name: quickName, listId, boardId: expect.any(String), stageId, priority: 'high', allDay: true,
    start: quick.values.start, end: quick.values.end })
  expect(values.duration).toBe((Date.parse(values.end) - Date.parse(values.start)) / 1000)

  // The toolbar still uses the configured Kanban creation mode, without a selected column.
  await page.locator('[data-shell=views]').getByRole('button', { name: /^(New record|Новая запись)$/ }).click()
  const name = 'kanban-' + marker
  const record = /^(Record|Карточка)$/
  const panel = page.getByRole('region', { name: record })
  await panel.locator('[data-placement=name]').getByRole('textbox').fill(name)
  const saved = page.waitForResponse('**/records/Task/drafts/*/save')
  await panel.getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
  const response = await saved
  expect(response.status()).toBe(201)
  const task = await response.json()
  expect(task.values).toMatchObject({ name, listId, boardId: values.boardId, status: 'open' })
  const dialog = page.getByRole('dialog', { name: record })
  async function close() {
    await expect(dialog.locator('[data-placement=name]').getByRole('textbox')).toHaveValue(name)
    await dialog.getByRole('button', { name: /^(Close|Закрыть)$/ }).click()
    await expect(dialog).toHaveCount(0)
  }
  await close()
  await expect(page).toHaveURL(taskPath)
  await page.reload()
  await expect(boards).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('button', { name, exact: true }).click()
  await close()

  const start = new Date().setUTCHours(12, 0, 0, 0)
  const updated = await page.request.patch('/api/web/records/Task/' + task.id, {
    headers, data: { version: task.version, values: {
      start: new Date(start).toISOString(), end: new Date(start + 3600000).toISOString(),
    } },
  })
  expect(updated.status()).toBe(200)
  await page.goto('/crm/calendar')
  const event = page.locator('.calendar-event').filter({ hasText: name }).first()
  await event.click()
  await expect(page).toHaveURL('/crm/Task/record/' + task.id)
  await close()
  await expect(page).toHaveURL('/crm/calendar')
  await expect(event).toBeVisible()
}
