import { expect, type Page } from '@playwright/test'
import { checkTaskColumnConditions } from './task-column-conditions-live'

const options = /^(View options|Настройки представления)$/
const configure = /^(Configure|Настроить)$/
const viewFilter = /^(View filter|Фильтр записей)$/
const close = /^(Close|Закрыть)$/
const searchBar = (tab: Page) => tab.getByRole('group', { name: /^(Filters and search|Фильтры и поиск)$/ })

export async function checkRecordBoard(page: Page, marker: string) {
  const auth = await page.request.get('/api/web/iam/auth')
  expect(auth.status()).toBe(200)
  const headers = { origin: new URL(page.url()).origin, 'x-csrf-token': (await auth.json()).csrfToken }
  const metadata = '/api/web/admin/metadata'
  const { revision } = await (await page.request.get(metadata)).json()
  const published = await page.request.post(metadata, { headers, data: { revision, objects: { Estimate: {
    fields: {
      name: { type: 'short_text', settings: { label: 'Estimate name' } },
      phase: { type: 'enum', settings: { label: 'Phase', options: ['draft', 'ready'] } },
      points: { type: 'integer', settings: { label: 'Points' } },
    },
  } } } })
  expect(published.status()).toBe(200)
  await page.goto('/crm/settings/Estimate')
  const manual = page.getByRole('switch', { name: /^(Allow manual creation|Разрешить ручное создание)$/ })
  await expect(manual).toBeChecked()
  const changed = page.waitForResponse(r => r.url().endsWith(metadata) && r.request().method() === 'POST')
  await manual.click()
  expect((await changed).status()).toBe(200)
  await page.reload()
  await expect(manual).not.toBeChecked()

  // Manual creation is a presentation setting. The same user can still write through the API.
  const path = '/api/web/records/Estimate'
  async function createEstimate(caption: string, points: number) {
    const row = await page.request.post(path, { headers, data: { values: { name: caption + ' ' + marker, points, phase: 'draft' } } })
    expect(row.status()).toBe(201)
  }
  await createEstimate('Team Copy', 7)
  await createEstimate('Team Design', 11)
  await createEstimate('Other Copy', 19)
  // The filtered lane still spans two pages. The client cannot sum the loaded prefix.
  for (let i = 0; i < 30; i++) await createEstimate('Team sample ' + i, 1)
  await page.goto('/crm/Estimate')
  const manualActions = page.getByRole('button', { name: /^(New record|Новая запись)/ })
  await expect(page.getByRole('button', { name: options })).toBeVisible()
  await expect(manualActions).toHaveCount(0)
  await page.getByRole('button', { name: options }).click()
  const add = /^(Add|Добавить)$/
  await page.getByRole('menuitem', { name: add }).hover()
  await page.getByRole('menuitem', { name: /^(Kanban|Канбан)$/ }).click()
  const create = page.getByRole('dialog', { name: /^(Create a Kanban board|Создать канбан)$/ })
  await create.getByRole('textbox', { name: /^(View name|Название представления)$/ }).fill('Estimates')
  await create.getByRole('combobox', { name: /^(Group by|Группировка)$/ }).click()
  await page.getByRole('option', { name: 'Phase', exact: true }).click()
  const newBoard = page.waitForResponse(r => r.url().endsWith(path + '/views') && r.request().method() === 'POST')
  await create.getByRole('button', { name: add }).click()
  const board = await newBoard
  expect(board.status()).toBe(201)
  const viewPath = path + '/views/' + (await board.json()).id
  const draft = page.getByRole('region', { name: 'draft', exact: true })
  const header = draft.locator('header')
  await expect(header.getByText('33', { exact: true })).toBeVisible()
  await expect(manualActions).toHaveCount(0)
  await page.getByRole('button', { name: options }).click()
  await page.getByRole('menuitem', { name: configure }).click()
  const settings = page.getByRole('dialog', { name: configure })
  await settings.getByRole('combobox', { name: /^(Column total|Итог по столбцу)$/ }).click()
  await page.getByRole('option', { name: 'Points', exact: true }).click()
  await settings.getByRole('button', { name: close }).click()
  await expect(header.getByText('67', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: options }).click()
  await page.getByRole('menuitem', { name: configure }).click()
  await settings.getByRole('button', { name: viewFilter }).click()
  const dialog = page.getByRole('dialog', { name: viewFilter })
  await dialog.getByRole('combobox', { name: /^(Field|Поле)$/ }).click()
  await page.getByRole('option', { name: 'Estimate name', exact: true }).click()
  await dialog.getByRole('combobox', { name: /^(Condition|Условие)$/ }).click()
  await page.getByRole('option', { name: /^(Contains|Содержит)$/ }).click()
  await dialog.getByRole('combobox', { name: /^(Value|Значение)$/ }).fill('Team')
  const save = page.waitForResponse(r => r.url().endsWith(viewPath) && r.request().method() === 'PUT')
  await dialog.getByRole('button', { name: /^(Apply|Применить)$/ }).click()
  const view = await save
  expect(view.status()).toBe(200)
  expect((await view.json()).filter).toMatchObject({ field: 'name', op: 'contains', value: 'Team' })
  await settings.getByRole('button', { name: close }).click()
  const selection = async (count: number, sum: number) => {
    await expect(header.getByText(String(count), { exact: true })).toBeVisible()
    await expect(header.getByText(String(sum), { exact: true })).toBeVisible()
    await expect(draft).not.toContainText('Other Copy')
  }
  await selection(32, 48)
  const bar = searchBar(page)
  await bar.getByRole('button', { name: /^(Search|Поиск)$/ }).click()
  const search = bar.getByRole('textbox')
  await search.fill('Copy')
  await selection(1, 7)
  await search.fill('')
  await selection(32, 48)
  await page.reload()
  await selection(32, 48)
  const next = page.waitForResponse(r => r.url().endsWith('/api/web/presentation/kanban') &&
    r.request().postDataJSON().columns.some((column: { cursor?: string }) => !!column.cursor))
  await draft.getByRole('article').first().hover()
  await page.mouse.wheel(0, 8000)
  const response = await next
  expect(response.status()).toBe(200)
  const [column] = (await response.json()).columns
  expect(column.total).toBe(32)
  expect(column.items).toHaveLength(2)
  await expect(draft.getByRole('button', { name: column.items[0].values.name, exact: true })).toBeVisible()
  await selection(32, 48)
}

// Both sessions belong to the disposable installation.
export async function checkKanban(page: Page, peer: Page, marker: string, csrfToken: string) {
  const headers = { origin: new URL(page.url()).origin, 'x-csrf-token': csrfToken }
  const list = await page.request.post('/api/web/records/TaskList', {
    headers, data: { values: { name: 'board-' + marker, private: false } },
  })
  expect(list.status()).toBe(201)
  const listId: string = (await list.json()).id
  const lane = (tab: Page, name: string) => tab.getByRole('region', { name, exact: true })
  const users = [page, peer]
  await Promise.all(users.map(async tab => {
    await tab.goto('/crm/tasks/' + listId)
    await tab.getByRole('tab', { name: /^(Boards|Доски)$/ }).click()
    await expect(lane(tab, 'В работе'), tab === page ? 'Owner board' : 'Reader board').toBeVisible()
  }))
  const title = 'Review ' + marker
  const entry = lane(page, 'Новый').getByRole('textbox', { name: /^(Add task|Добавить задачу)$/ })
  await expect(lane(peer, 'Новый').getByRole('textbox', { name: /^(Add task|Добавить задачу)$/ })).toHaveCount(0)
  await entry.fill(title)
  await lane(page, 'Новый').getByRole('button', { name: /^(Tomorrow|Завтра)$/ }).click()
  const quick = page.waitForResponse('**/records/Task/drafts/*/save')
  await entry.press('Enter')
  const response = await quick
  expect(response.status()).toBe(201)
  const task = await response.json()
  const current = await lane(page, 'Новый').getAttribute('data-column')
  expect(task.values).toMatchObject({ name: title, listId, stageId: current, status: 'open', allDay: true })
  await expect(entry).toHaveValue('')
  const card = (tab: Page, name: string) => lane(tab, name).getByRole('button', { name: title, exact: true })
  for (const tab of users) await expect(card(tab, 'Новый')).toBeVisible()
  const next = await lane(page, 'В работе').getAttribute('data-column')
  const apply = page.waitForResponse('**/api/web/tasks/apply')
  await card(page, 'Новый').dragTo(lane(page, 'В работе').locator('[data-items]'), { steps: 20 })
  const moved = await apply
  expect(moved.status()).toBe(200)
  expect((await moved.json()).items).toMatchObject([{ id: task.id, values: { stageId: next, status: 'open' } }])
  for (const tab of users) {
    await expect(card(tab, 'В работе')).toBeVisible()
    await expect(card(tab, 'Новый')).toHaveCount(0)
    await tab.reload()
    await expect(card(tab, 'В работе')).toBeVisible()
  }
  const hidden = (tab: Page) => lane(tab, 'Отменен')
  const menu = page.getByRole('button', { name: options })
  await menu.click()
  await page.getByRole('menuitem', { name: configure }).click()
  const settings = page.getByRole('dialog', { name: configure })
  const saved = page.waitForResponse('**/api/web/workspace/preferences')
  await settings.getByRole('checkbox', { name: 'Отменен', exact: true }).click()
  expect((await saved).status()).toBe(200)
  await settings.getByRole('button', { name: close }).click()
  await expect(hidden(page)).toHaveCount(0)
  await expect(hidden(peer)).toBeVisible()
  await menu.click()
  const shared = page.getByRole('menuitemcheckbox', { name: /^(Shared|Общая)$/ })
  await expect(shared).toHaveAttribute('aria-checked', 'false')
  const publish = page.waitForResponse(r => r.url().endsWith('/api/web/records/Task/views') && r.request().method() === 'POST')
  await shared.click()
  const view = await publish
  expect(view.status()).toBe(201)
  const board = await view.json()
  expect(board).toMatchObject({ scope: 'shared', taskBoard: task.values.boardId, display: { mode: 'board' } })
  await expect(hidden(peer)).toHaveCount(0)
  await peer.reload()
  await expect(card(peer, 'В работе')).toBeVisible()
  await expect(hidden(peer)).toHaveCount(0)
  const bar = searchBar(page)
  await bar.getByRole('button', { name: /^(Search|Поиск)$/ }).click()
  const input = bar.getByRole('textbox')
  await input.fill('Missing')
  await expect(card(page, 'В работе')).toHaveCount(0)
  await expect(card(peer, 'В работе')).toBeVisible()
  await input.fill('')
  await expect(card(page, 'В работе')).toBeVisible()
  await menu.click()
  await expect(shared).toHaveAttribute('aria-checked', 'true')
  const personal = page.waitForResponse(r => r.url().endsWith('/api/web/records/Task/views/' + board.id) && r.request().method() === 'PUT')
  await shared.click()
  const changed = await personal
  expect(changed.status()).toBe(200)
  expect(await changed.json()).toMatchObject({ id: board.id, scope: 'personal', display: board.display })
  await expect(hidden(peer)).toBeVisible()
  await page.reload()
  await expect(card(page, 'В работе')).toBeVisible()
  await expect(hidden(page)).toHaveCount(0)
  await checkTaskColumnConditions(page, { listId, id: task.id, title, headers })
}

async function publishBidRoute(page: Page, metadata: string, headers: Record<string, string>) {
  const workflow = '/api/web/admin/workflows/closeBalance'
  const definition = {
    label: 'Close balance', object: 'Bid', scope: 'record', trigger: { pipeline: true }, start: 'prepare',
    nodes: { prepare: { kind: 'command', commands: [{
      op: 'update', object: 'Bid', id: { ref: 'context.id' }, version: { ref: 'context.version' },
      values: { balance: { literal: 0 } },
    }] } },
  }
  const draft = await page.request.put(workflow, { headers, data: { revision: 0, definition } })
  expect(draft.status()).toBe(200)
  const active = await page.request.post(workflow + '/publish', { headers, data: { revision: (await draft.json()).revision, active: true } })
  expect(active.status()).toBe(200)

  const settings = page.getByRole('dialog', { name: configure })
  const route = page.getByRole('dialog', { name: /^(Edit transition|Изменить переход)$/ })
  const open = async () => {
    await page.getByRole('button', { name: options }).click()
    await expect(page.getByRole('menuitemcheckbox', { name: /^(Shared|Общий)$/ })).toHaveCount(0)
    await page.getByRole('menuitem', { name: configure }).click()
    await settings.getByRole('button', { name: 'draft → lost', exact: true }).click()
  }
  await open()
  await route.getByRole('button', { name: /^(Add condition|Добавить условие)$/ }).click()
  const filter = page.getByRole('dialog', { name: /^(Filter|Фильтр)$/ })
  const value = filter.getByRole('combobox', { name: /^(Value|Значение)$/ })
  await filter.getByRole('combobox', { name: /^(Field|Поле)$/ }).click()
  await page.getByRole('option', { name: 'Decision', exact: true }).click()
  await filter.getByRole('combobox', { name: /^(Condition|Условие)$/ }).click()
  await page.getByRole('option', { name: /^(Equals|Равно)$/ }).click()
  await value.fill('Declined')
  const apply = /^(Apply|Применить)$/
  await filter.getByRole('button', { name: apply }).click()
  await route.getByRole('combobox', { name: /^(Before saving|До сохранения)$/ }).click()
  const process = 'Close balance · closeBalance'
  await page.getByRole('option', { name: process, exact: true }).click()
  await page.keyboard.press('Escape')
  await route.getByRole('button', { name: apply }).click()

  const preview = page.waitForResponse('**' + metadata + '/preview')
  await settings.getByRole('button', { name: /^(Preview|Предпросмотр)$/ }).click()
  const checked = await preview
  expect(checked.status()).toBe(200)
  const proposed = checked.request().postDataJSON()
  expect(proposed.objects.Bid.settings.pipeline.transitions).toMatchObject([
    { from: 'draft', to: 'won' },
    { from: 'draft', to: 'lost', required: ['reason', 'decision'],
      conditions: [{ field: 'decision', op: 'eq', value: 'Declined' }],
      automations: [{ key: 'closeBalance', phase: 'before' }] },
  ])
  expect((await (await page.request.get(metadata)).json()).revision).toBe(proposed.revision)
  const publish = page.waitForResponse(r => r.url().endsWith(metadata) && r.request().method() === 'POST')
  await settings.getByRole('button', { name: /^(Publish|Опубликовать)$/ }).click()
  const saved = await publish
  expect(saved.status()).toBe(200)
  expect(saved.request().postDataJSON()).toEqual(proposed)
  expect((await saved.json()).revision).toBe((await checked.json()).candidate)
  await expect(settings).toHaveCount(0)

  await page.reload()
  await open()
  await expect(route.getByText(process, { exact: true })).toBeVisible()
  await route.getByRole('button', { name: /^(Edit condition|Изменить условие)$/ }).click()
  await expect(value).toHaveValue('Declined')
  for (const dialog of [filter, route, settings]) await dialog.getByRole('button', { name: close }).click()
}

// The route and the destination can both require the same field.
export async function checkPipelineBoard(page: Page, marker: string) {
  const auth = await page.request.get('/api/web/iam/auth')
  expect(auth.status()).toBe(200)
  const headers = { origin: new URL(page.url()).origin, 'x-csrf-token': (await auth.json()).csrfToken }
  const metadata = '/api/web/admin/metadata'
  const { revision } = await (await page.request.get(metadata)).json()
  const published = await page.request.post(metadata, { headers, data: { revision, objects: { Bid: {
    fields: {
      phase: { type: 'enum', settings: { options: ['draft', 'won', 'lost'] } },
      reason: { type: 'short_text', settings: { label: 'Reason', rules: {
        visible: [{ field: 'phase', op: 'eq', value: 'draft' }],
        editable: [{ field: 'phase', op: 'eq', value: 'draft' }],
        required: [{ field: 'phase', op: 'eq', value: 'lost' }],
      } } },
      decision: { type: 'short_text', settings: { label: 'Decision' } },
      balance: { type: 'integer', settings: { label: 'Balance' } },
    },
    settings: { pipeline: {
      label: 'Bids', field: 'phase',
      stages: [{ key: 'draft', kind: 'start' }, { key: 'won', kind: 'success' },
        { key: 'lost', kind: 'failure', required: ['reason', 'balance'], entry: [{ field: 'balance', op: 'eq', value: 0 }] }],
      transitions: [{ from: 'draft', to: 'won' }, { from: 'draft', to: 'lost', required: ['reason', 'decision'] }],
    } },
  } } } })
  expect(published.status()).toBe(200)
  const path = '/api/web/records/Bid'
  const name = 'Bid ' + marker
  const create = await page.request.post(path, { headers, data: { values: { name } } })
  expect(create.status()).toBe(201)
  const { id, version } = await create.json()
  await page.goto('/crm/Bid')
  await page.getByRole('tab', { name: 'Bids', exact: true }).click()
  await publishBidRoute(page, metadata, headers)
  const draftState = { reason: { visible: false, editable: false, required: false } }
  const savedState = { reason: { visible: true, editable: true, required: true } }
  const rowPath = path + '/' + id
  const draft = await page.request.get(rowPath)
  expect(draft.status()).toBe(200)
  expect(await draft.json()).toMatchObject({ id, version, values: { phase: 'draft' }, ruleStates: draftState })

  const origin = page.getByRole('region', { name: 'draft', exact: true })
  const lost = page.getByRole('region', { name: 'lost', exact: true })
  const card = origin.getByRole('button', { name, exact: true })
  const drag = () => card.dragTo(lost.locator('[data-items]'), { steps: 20 })
  const dialog = page.getByRole('dialog', { name: /^lost$/i })
  const missing = page.waitForResponse('**' + rowPath + '/transition-preview')
  await drag()
  const required = await missing
  expect(required.status()).toBe(400)
  expect((await required.json()).issues).toContainEqual(expect.objectContaining({
    id, object: 'Bid', field: 'reason', code: 'required', params: expect.objectContaining({ canSupply: true }),
  }))
  await expect(dialog.getByRole('textbox', { name: /Reason/ })).toBeEditable()
  await expect(dialog.getByRole('textbox')).toHaveCount(2)
  await expect(dialog.getByText('Balance', { exact: true })).toHaveCount(0)
  await dialog.getByRole('textbox', { name: /Reason/ }).fill('Discarded')
  await dialog.getByRole('button', { name: /^(Cancel|Отмена)$/ }).click()
  await expect(card).toBeVisible()
  const unchanged = async () => {
    const original = await (await page.request.get(rowPath)).json()
    expect(original).toMatchObject({ id, version, values: { phase: 'draft' }, ruleStates: draftState })
    for (const key of ['balance', 'reason', 'decision']) expect(original.values[key] ?? null).toBeNull()
    const result = await page.request.get(path + '/' + id + '/pipeline')
    expect(await result.json()).toMatchObject({ version, stage: 'draft', history: [{ stage: 'draft' }] })
  }
  await unchanged()

  await drag()
  const reason = dialog.getByRole('textbox', { name: /Reason/ })
  const decision = dialog.getByRole('textbox', { name: /Decision/ })
  const move = dialog.getByRole('button', { name: /^(Move|Перевести)$/ })
  const check = () => page.waitForResponse('**/records/Bid/' + id + '/transition-preview')
  await expect(reason).toHaveValue('')
  await reason.fill('No stock')
  await decision.fill('Pending')
  const invalid = check()
  await move.click()
  const refused = await invalid
  expect(refused.status()).toBe(400)
  expect(await refused.json()).toMatchObject({ issues: [{ code: 'pipeline_transition', field: 'phase' }] })
  await expect(page.getByRole('alert')).toContainText(/The transition conditions are not met|Условия перехода не выполнены/)
  await unchanged()
  await expect(reason).toHaveValue('No stock')
  await decision.fill('Declined')
  const preview = check()
  const saved = page.waitForResponse('**/records/Bid/' + id + '/transition')
  await move.click()
  const before = await preview
  const after = await saved
  expect(before.status()).toBe(200)
  expect(after.status()).toBe(200)
  const values = { reason: 'No stock', decision: 'Declined' }
  expect(after.request().postDataJSON()).toMatchObject({ version, to: 'lost', values })
  expect(after.request().postDataJSON()).toEqual(before.request().postDataJSON())
  const outcome = { id, version: version + 1, values: { ...values, phase: 'lost', balance: 0 }, ruleStates: savedState }
  expect(await before.json()).toMatchObject(outcome)
  expect(await after.json()).toMatchObject(outcome)
  await expect(lost.getByRole('button', { name, exact: true })).toBeVisible()
  await page.reload()
  await expect(lost.getByRole('button', { name, exact: true })).toBeVisible()
  expect(await (await page.request.get(rowPath)).json()).toMatchObject(outcome)
}
