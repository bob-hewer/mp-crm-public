import { expect, type Page } from '@playwright/test'

// The caller has already checked the disposable installation marker.
export async function checkCalendarCreation(page: Page, marker: string) {
  const session = await (await page.request.get('/api/web/iam/auth')).json()
  const headers = { origin: new URL(page.url()).origin, 'x-csrf-token': session.csrfToken }
  const added = await page.request.post('/api/web/records/TaskList', {
    headers, data: { values: { name: 'calendar-' + marker, private: true } },
  })
  expect(added.status()).toBe(201)
  const listId: string = (await added.json()).id
  const { workspace, personal } = await (await page.request.get('/api/web/workspace')).json()
  const display = { period: 'day', startHour: 8, endHour: 14 }
  const previous = personal.values['recordViews.Task']
  const update = await page.request.put('/api/web/workspace/preferences', { headers, data: {
    revision: personal.revision, workspaceRevision: workspace.revision, values: {
      ...personal.values, timeZone: 'Asia/Tokyo', calendar: { display },
      'recordViews.Task': { ...previous, tabs: { ...previous?.tabs, calendar: { display } } },
      taskViews: { ...personal.values.taskViews, [listId]: ['calendar'] },
    },
  } })
  expect(update.status()).toBe(200)
  await page.goto('/crm/settings/ContainerSave')
  const enable = page.getByRole('switch', { name: /^(Calendar|Календарь)$/ })
  const published = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/web/admin/metadata'))
  await enable.click()
  expect((await published).status()).toBe(200)

  const dialog = page.getByRole('dialog', { name: /^(Record|Карточка)$/ })
  const picker = dialog.getByRole('combobox', { name: /^(Object type|Тип объекта)$/ })
  const title = dialog.locator('[data-placement=name]').getByRole('textbox')
  const lanes = page.locator('.calendar-hour-lane')
  for (const minutes of [15, 270, 30]) {
    const global = minutes === 15
    const path = global ? '/crm/calendar' : '/crm/tasks/' + listId
    const scope = global ? 'inbox' : 'list'
    const name = scope + '-calendar-' + minutes + '-' + marker
    const range = page.waitForRequest(r => r.url().endsWith('/api/web/tasks/query') &&
      r.postDataJSON().scope === scope && !!r.postDataJSON().from)
    await page.goto(path)
    if (!global) await page.getByRole('tab', { name: /^(Calendar|Календарь)$/ }).click()
    await expect(lanes).toHaveCount(6)
    const { from } = (await range).postDataJSON()
    expect(from).toMatch(/T15:00:00.000Z$/)
    // Tokyo midnight is 15:00 UTC the previous day. Keep the click clear of
    // the longer event already present in the named list.
    const click = minutes === 30
    const start = Date.parse(from) + (click ? 8 : 9) * 3600000
    const slot = (await lanes.nth(click ? 0 : 1).boundingBox())!
    const x = slot.x + slot.width / 2
    if (click) await page.mouse.click(x, slot.y + slot.height / 2)
    else {
      const hour = (await lanes.nth(2).boundingBox())!.y - slot.y
      await page.mouse.move(x, slot.y + hour / 24)
      await page.mouse.down()
      await page.mouse.move(x, slot.y + hour * (minutes - 2.5) / 60, { steps: 12 })
      await page.mouse.up()
    }
    if (global) {
      await expect(picker).toBeEnabled()
      const task = /^(Task|Задача)$/
      const firstTask = task.test(await picker.innerText())
      await picker.click()
      await page.getByRole('option', { name: firstTask ? 'ContainerSave' : task }).click()
      if (firstTask) {
        await expect(picker).toHaveText('ContainerSave')
        await picker.click()
        await page.getByRole('option', { name: task }).click()
      }
      await expect(picker).toHaveText(task)
    }
    await title.fill(name)
    const saved = page.waitForResponse('**/records/Task/drafts/*/save')
    await dialog.getByRole('button', { name: /^(Save|Сохранить)$/ }).click()
    const response = await saved
    expect(response.status()).toBe(201)
    const task = await response.json()
    expect(task.values.listId ?? null).toBe(global ? null : listId)
    const actualStart = Date.parse(task.values.start)
    // Calendar selections snap to the 5-minute shell grid.
    expect(Math.abs(actualStart - start)).toBeLessThanOrEqual(300000)
    expect(Date.parse(task.values.end)).toBe(actualStart + minutes * 60000)
    const close = async () => {
      await expect(page).toHaveURL('/crm/Task/record/' + task.id)
      await expect(title).toHaveValue(name)
      await dialog.getByRole('button', { name: /^(Close|Закрыть)$/ }).click()
      await expect(page).toHaveURL(path)
    }
    await close()
    const event = page.locator('.calendar-event').filter({ hasText: name })
    await expect(event).toHaveCount(1)
    await page.reload()
    await expect(event).toHaveCount(1)
    await event.click()
    await close()
    const reply = await page.request.post('/api/web/tasks/query', { headers, data: {
      scope, ...!global && { id: listId }, fields: ['name', 'start', 'end', 'list'], limit: 200,
    } })
    expect(reply.status()).toBe(200)
    const tasks = (await reply.json()).items.filter((row: { values: { name: string } }) => row.values.name === name)
    expect(tasks).toHaveLength(1)
    expect(tasks[0].id).toBe(task.id)
    const savedStart = Date.parse(tasks[0].values.start)
    expect(Math.abs(savedStart - start)).toBeLessThanOrEqual(300000)
    expect(Date.parse(tasks[0].values.end)).toBe(savedStart + minutes * 60000)
  }
}
