import type { Page } from '@playwright/test'
import { expect, test } from './iam'

const task = 'ede08886-c59e-434d-bf36-30bf12e06c07'
const previous = 'b92ac30f-b9b4-43c9-b3f0-159831937f46'
const list = '95e91ce9-57c4-4858-8ff6-a30d92759293'
const folder = '7edf48d1-ec71-4383-8120-c0a2004ead72'
const member = '70856c2e-d298-4a59-9ef7-04ca5f558b96'

function field(key: string, type = 'short_text') {
  return { type, multiple: false, create: true, update: true,
    attributes: [{ key, role: 'value', kind: 'text', sortable: true }] }
}
function relation(key: string, target: string, multiple = false) {
  return { ...field(key, multiple ? 'relation_many' : 'relation'), relation: multiple ? 'many' : 'one', multiple,
    targets: [target], attributes: [
      { key: key + 'Id', role: 'id', kind: 'uuid', sortable: false },
      { key: key + 'Name', role: 'name', kind: 'text', sortable: false },
    ] }
}

const actions = ['read', 'create', 'update', 'relate', 'assign']
const shared = { revision: 'r', maxHops: 2, titleField: 'name' }
const schema = { ...shared, object: 'Task', fields: {
  name: field('name'), list: relation('list', 'TaskList'), assignee: relation('assignee', 'User'),
  status: { ...field('status', 'enum'), settings: { options: ['open', 'completed'] } },
  outcome: field('outcome', 'long_text'), predecessors: relation('predecessors', 'Task', true),
} }

test('Trash opens independently from Home, Tasks and settings and confirms both purge scopes', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const rail = page.locator('[data-shell=rail]')
  const trash = rail.getByRole('button', { name: 'Trash', exact: true })
  const area = page.getByTestId('work-area')
  const search = area.getByRole('button', { name: 'Search', exact: true })
  const input = area.getByRole('textbox', { name: 'Search', exact: true })
  const empty = area.getByRole('button', { name: 'Empty trash' })
  const items = [task, previous, member].map((id, index) => ({
    id, version: 5, values: { name: 'Deleted task ' + index }, deletedAt: '2026-02-02T10:10:00Z',
  }))
  const purges: string[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: [...actions, 'restore', 'purge'] },
    { object: 'Deal', navigation: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/trash', route => route.fulfill({ json: {
    items: items.length ? [{ object: 'Task', total: items.length }] : [],
  } }))
  await page.route('**/api/web/records/Task/trash?*', route => route.fulfill({ json: { items } }))
  await page.route('**/api/web/records/Task/capabilities', route => {
    const body = route.request().postDataJSON()
    const visible = body.ids.length === 1 && body.ids[0] === member ? items.slice(-1) : items
    expect(body).toEqual({ ids: visible.map(row => row.id), trash: true })
    return route.fulfill({ json: { revision: 'r', items: visible.map(({ id, version }) =>
      ({ id, version, actions: id === member ? ['restore'] : ['purge'] })) } })
  })
  await page.route('**/api/web/records/Task/' + member + '/lifecycle-preview', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 5, action: 'restore' })
    return route.fulfill({ json: { total: 1, counts: { Task: 1 } } })
  })
  await page.route('**/api/web/records/Task/trash/' + member + '/restore', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 5 })
    const restored = items.pop()!
    return route.fulfill({ json: { ...restored, version: 6 } })
  })
  await page.route('**/api/web/records/Task/trash/' + task + '/purge', route => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({ version: 5, confirm: true })
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    purges.push('one')
    items.shift()
    return route.fulfill({ status: 204 })
  })
  const job = 'bcf53bd8-9349-4bf1-9ab1-e3998997d35e'
  const queued = { mode: 'chunked', action: 'purge', state: 'queued', total: 1, processed: 0, jobId: job }
  await page.route('**/api/web/records/Task/trash/empty', route => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({ confirm: true })
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    purges.push('all')
    return route.fulfill({ status: 201, json: queued })
  })
  await page.route('**/api/web/records/Task/bulk/' + job, route => {
    items.length = 0
    return route.fulfill({ json: { ...queued, state: 'succeeded', processed: 1 } })
  })
  for (const path of ['/crm/dashboard', '/crm/tasks', '/crm/general']) {
    await page.goto(path)
    await trash.click()
    await expect(page).toHaveURL('/crm/trash')
    await expect(trash).toHaveAttribute('aria-current', 'page')
    await expect(page.getByTestId('work-area').getByRole('link', { name: /Tasks/ })).toBeVisible()
  }
  await expect(rail.getByRole('button', { name: 'Search' })).toHaveCount(0)
  await expect(empty).toHaveCount(0)
  await search.click()
  await input.fill('nothing')
  await expect(area.getByText('No matches', { exact: true })).toBeVisible()
  await input.fill(' TASKS ')
  await area.getByRole('link', { name: /Tasks/ }).click()
  await expect(page).toHaveURL('/crm/trash/Task')
  await page.reload()
  await expect(search).toBeVisible()
  await expect(empty).toBeVisible()
  const position = (await search.boundingBox())!
  const purge = (await empty.boundingBox())!
  expect(position.y + position.height / 2).toBeCloseTo(purge.y + purge.height / 2)
  await search.click()
  await input.fill('TASK 2')
  await expect(area.getByText('Deleted task 0')).toHaveCount(0)
  await expect(area.getByText('Deleted task 1')).toHaveCount(0)
  const restored = page.getByRole('row', { name: /Deleted task 2/ })
  await restored.getByRole('button', { name: 'Restore' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click()
  await expect(restored).toHaveCount(0)
  await area.getByRole('button', { name: 'Clear search' }).click()
  expect(iam.requests.some(request => new URL(request.url()).pathname === '/api/web/search')).toBe(false)
  const row = page.getByRole('row', { name: /Deleted task 0/ })
  await expect(row.getByRole('button', { name: 'Restore' })).toHaveCount(0)
  const remove = row.getByRole('button', { name: 'Delete permanently' })
  const dialog = page.getByRole('dialog')
  await remove.click()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(purges).toEqual([])
  await remove.click()
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(row).toHaveCount(0)
  await expect(page.getByText('Deleted task 1')).toBeVisible()
  await page.getByRole('button', { name: 'Empty trash' }).click()
  expect(purges).toEqual(['one'])
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('No records', { exact: true })).toBeVisible()
  expect(purges).toEqual(['one', 'all'])
  await trash.click()
  await expect(page.getByText('Trash is empty', { exact: true })).toBeVisible()
})

test('opening a service-only task keeps All tasks mounted without requesting Task views', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 1650, height: 900 })
  const row = { id: task, version: 1, values: { name: 'Send designs', status: 'open' } }
  const taskSchema = { ...schema, fields: { ...schema.fields, parentTask: relation('parentTask', 'Task') } }
  const child = { id: member, version: 1, values: { name: 'Confirm delivery', parentTaskId: task } }
  let created = false
  const deal = { id: previous, version: 1, values: { name: 'Prototype' } }
  let views = 0
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', actions, serviceOnly: true, navigation: false },
    { object: 'Deal', actions, navigation: true, label: 'Contract' },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: taskSchema }))
  await page.route('**/api/web/records/Task/drafts', route => route.fulfill({ json: { id: child.id, revision: 1, values: {} } }))
  await page.route('**/api/web/records/Task/drafts/' + child.id, route => {
    expect(route.request().postDataJSON()).toEqual({ revision: 1, values: child.values })
    return route.fulfill({ json: { id: child.id, revision: 2, values: child.values } })
  })
  await page.route('**/api/web/records/Task/drafts/' + child.id + '/save', route => {
    expect(route.request().postDataJSON()).toEqual({ revision: 2 })
    created = true
    return route.fulfill({ status: 201, json: child })
  })
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    ...shared, object: 'Deal', fields: { name: field('name') },
  } }))
  await page.route('**/api/web/records/*/views*', route => {
    views++
    return route.fulfill({ status: 404 })
  })
  await page.route('**/api/web/tasks/query', route => {
    const query = route.request().postDataJSON()
    if (query.scope === 'children' || query.scope === 'context') {
      const target = query.scope === 'children' ? { id: task } : { object: 'Deal', id: deal.id }
      expect(query).toEqual({ scope: query.scope, ...target, offset: 0, includeTotal: true })
      if (query.scope === 'children' && created) return route.fulfill({ json: { items: [child], total: 1 } })
      return route.fulfill({ json: { items: [], total: 0 } })
    }
    expect(query.scope).toBe('all')
    return route.fulfill({ json: { items: [row], total: 1 } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  await page.route('**/api/web/records/Deal/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: deal.id, version: deal.version, actions }],
  } }))
  await page.route('**/api/web/records/Deal/layouts/*', route => route.fulfill({ status: 404 }))
  const group = { title: 'Links', style: 'linear', labelWidth: 160, width: 'full', widget: 'taskContexts', rows: [] }
  await page.route('**/api/web/records/Task/layouts/compact', route => route.fulfill({ json: {
    schema: taskSchema, layout: { revision: 'r', version: 1, fields: [], content: [{ title: '', groups: [group] }] },
  } }))
  await page.route('**/api/web/records/*/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/tasks/contexts', route => route.fulfill({ json: {
    items: [{ id: deal.id, object: 'Deal', title: deal.values.name }],
  } }))
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.routeWebSocket('**/api/web/live', socket => {
    socket.onMessage(message => {
      const request = JSON.parse(String(message))
      if ('field' in request) return
      const record = request.id === deal.id ? deal : row
      socket.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1,
        page: { items: [record], order: [record.id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/tasks/all')
  const line = page.getByRole('listitem').getByRole('button', { name: row.values.name, exact: true })
  const original = await line.elementHandle()
  await page.getByRole('button', { name: 'Task actions · Send designs' }).click()
  await page.getByRole('menuitem', { name: 'Add subtask' }).click()
  await expect(page.getByRole('textbox', { name: 'Add subtask' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('textbox', { name: 'Add task' })).toBeVisible()
  const item = page.getByRole('listitem').filter({ has: page.locator('[data-record-title]', { hasText: row.values.name }) })
  await item.click({ position: { x: 4, y: 4 } })
  await expect(page).toHaveURL('/crm/Task/record/' + task)
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue(row.values.name)
  const panel = await card.elementHandle()
  await expect(line).toBeInViewport()
  expect(await original.evaluate(node => node.isConnected)).toBe(true)
  await card.getByRole('button', { name: 'Contract · Prototype' }).click()
  await expect(page).toHaveURL('/crm/Deal/record/' + deal.id)
  const linked = page.getByRole('dialog')
  await expect(linked.locator('[data-card-title]').getByRole('textbox')).toHaveValue(deal.values.name)
  expect(await panel.isVisible()).toBe(true)
  expect(await original.evaluate(node => node.isConnected)).toBe(true)
  await linked.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/Task/record/' + task)
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue(row.values.name)
  await card.getByRole('tab', { name: 'Tasks', exact: true }).click()
  const entry = card.getByRole('textbox', { name: 'Add subtask' })
  await entry.click()
  await entry.fill(child.values.name)
  await entry.press('Enter')
  await expect(card.getByRole('button', { name: child.values.name, exact: true })).toBeVisible()
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/tasks/all')
  await expect(card).toBeHidden()
  await expect(line).toBeInViewport()
  expect(await original.evaluate(node => node.isConnected)).toBe(true)
  expect(views).toBe(0)
})

test('the task list adds a related display field to a free slot and restores it on reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object: 'Task', navigation: true, actions: ['read'] }],
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/records/TaskList/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskList', fields: { name: field('name'), color: field('color') },
  } }))
  await page.route('**/api/web/tasks/query', route => {
    const body = route.request().postDataJSON()
    const row = { id: task, version: 1, values: { name: 'Send designs', status: 'open' } }
    if (!body.relatedFields) return route.fulfill({ json: { items: [row] } })
    expect(body.relatedFields).toEqual(['list.name'])
    expect(body.fields).not.toContain('list.name')
    return route.fulfill({ json: { items: [{ ...row, relatedValues: { 'list.name': 'Product team' } }] } })
  })
  await page.goto('/crm/tasks/all')
  await expect(page.getByText('Send designs')).toBeVisible()
  await page.getByRole('tab', { name: 'List' }).hover()
  await page.getByRole('button', { name: 'List options' }).click()
  await page.getByRole('menuitem', { name: 'View settings' }).click()
  const popup = page.locator('[data-visible-fields]')
  const related = page.getByRole('menu', { name: 'list' })
  // Pin the parent while focus returns from the submenu under the pointer.
  await page.getByRole('group', { name: 'Top row' }).getByRole('button', { name: 'Visible fields' }).click()
  await popup.locator('[data-field-group="list"]').hover()
  await related.getByRole('button', { name: 'name', pressed: false }).hover()
  await related.getByRole('button', { name: 'name', pressed: false }).click()
  await expect(related.getByRole('button', { name: 'name', pressed: true })).toBeVisible()
  await expect(related.getByRole('button', { name: 'color', pressed: false })).toBeDisabled()
  await related.getByRole('button', { name: 'name', pressed: true }).press('ArrowLeft')
  await expect(related).toBeHidden()
  await expect(popup.getByRole('button', { name: 'list.name', pressed: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('group', { name: 'Bottom row' }).getByRole('button', { name: 'Visible fields' }).click()
  await popup.locator('[data-field-group="list"]').click()
  await expect(related.getByRole('button', { name: 'color', pressed: false })).toBeEnabled()
  await expect(related.getByRole('button', { name: 'name' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  const saved = page.waitForRequest('**/api/web/workspace/preferences')
  await page.getByRole('button', { name: 'Apply' }).click()
  expect((await saved).postDataJSON().values['recordViews.Task'].tabs.list.listFields)
    .toEqual({ top: ['assignee', 'list.name'], bottom: ['list'] })
  await expect(page.getByText('Product team')).toBeVisible()
  await page.reload()
  await expect(page.getByText('Product team')).toBeVisible()
})

test('the task board inherits manual order and can return to the saved automatic sort', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const record = { id: task, version: 1, values: { name: 'Send designs', status: 'open' } }
  const sort = [{ field: 'name', desc: true }]
  const values = { 'recordViews.Task': { tabs: { board: { boardOrder: 'manual', sort } } } }
  const state = { workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 1, values: {} }, canManage: false }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    const body = route.request().postDataJSON()
    expect(body.values.taskViews.all).toEqual(['board'])
    if (state.personal.revision === 2) expect(body.values['recordViews.Task'].tabs.board).toEqual({ boardOrder: 'automatic' })
    if (state.personal.revision === 3) expect(body.values['recordViews.Task'].tabs.board).toMatchObject({
      groupBy: 'status', laneOrder: ['completed', 'open'],
    })
    state.personal = { revision: state.personal.revision + 1, values: body.values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [{ object: 'Task', navigation: true, actions }] } }))
  const status = { ...schema.fields.status, attributes: [{ ...field('status').attributes[0], operators: ['isNull', 'eq'] }] }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: { ...schema.fields, status } } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  let order = ''
  await page.route('**/api/web/presentation/kanban', route => {
    const body = route.request().postDataJSON()
    expect(body.groupBy).toBe('status')
    if (body.manual) expect(body.query.sort).toBeUndefined()
    else expect(body.query.sort).toEqual(sort)
    order = body.manual ? 'manual' : 'automatic'
    const columns = body.columns.map(({ value }: { value: string | null }) =>
      value === 'open' ? { items: [record], total: 1 } : { items: [], total: 0 })
    return route.fulfill({ json: { scope: { revision: 'r', acl: 1, cursor: 1, objects: ['Task'] }, columns, ...body.manual && { boardVersion: 5 } } })
  })
  await page.goto('/crm/tasks/all')
  const board = page.getByRole('tab', { name: 'Board' })
  await expect(board).toHaveCount(0)
  await page.getByRole('button', { name: 'Add tab' }).click()
  await page.getByRole('menuitem', { name: 'Board' }).click()
  await expect(page.locator('[data-column]')).toHaveCount(2)
  await expect(page.locator('[data-column] [data-lane-color]')).toHaveCount(2)
  await expect(page.locator('[data-column]').getByRole('textbox', { name: 'Add task' })).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Send designs' })).toBeVisible()
  expect(order).toBe('manual')
  await board.hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: /Automatic/ }).click()
  await expect.poll(() => state.personal.revision).toBe(3)
  await expect.poll(() => order).toBe('automatic')
  const columns = page.locator('[data-column]')
  await columns.first().locator('[data-board-handle]').dragTo(columns.last(), { steps: 15, targetPosition: { x: 220, y: 25 } })
  await expect(columns.first()).toHaveAttribute('aria-label', 'Completed')
  await expect.poll(() => state.personal.revision).toBe(4)
  await expect(columns.first().getByRole('button', { name: 'Column color · Completed' })).toHaveCount(0)
  await expect(columns.first().locator('[data-lane-color]')).toHaveAttribute('style', /--color-emerald-500/)
  await columns.first().getByRole('button', { name: 'Column settings · Completed' }).click()
  await expect(page.getByRole('menuitem', { name: 'Move right' })).toBeVisible()
})

test('a task board owns its named columns, order, quick entry and terminal moves', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const state = { workspace: { revision: 1, formatVersion: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: false }
  const columns: { id: string; version: number; values: { name: string; outcome: string; position: number } }[] = []
  const record = { id: task, version: 1, values: { name: 'Proofread', status: 'open', boardId: list, stageId: null as string | null } }
  let quick: object | undefined
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    state.personal = { revision: state.personal.revision + 1, values: route.request().postDataJSON().values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskBoard', 'TaskStage'].map(object => ({ object, navigation: false, serviceOnly: true, actions: [...actions, 'delete'] })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage') },
  } }))
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Editorial' } }],
  } }))
  await page.route('**/api/web/records/TaskStage**', route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.split('/').at(-1)
    if (path === 'schema') return route.fulfill({ json: { ...shared, object: 'TaskStage', fields: {
      name: field('name'), board: relation('board', 'TaskBoard'), outcome: field('outcome', 'enum'), position: field('position', 'integer'),
    } } })
    if (path === 'capabilities') return route.fulfill({ json: {
      revision: 'r', items: columns.map(({ id, version }) => ({ id, version, actions: ['update', 'delete'] })),
    } })
    if (path === 'query') {
      expect(request.postDataJSON()).toMatchObject({ filter: { field: 'board', op: 'has', value: list }, sort: [{ field: 'position' }] })
      return route.fulfill({ json: { items: columns.sort((a, b) => a.values.position - b.values.position) } })
    }
    if (path === 'TaskStage') {
      const { values } = request.postDataJSON()
      expect(values.boardId).toBe(list)
      const row = { id: columns.length ? member : previous, version: 1, values }
      columns.push(row)
      return route.fulfill({ json: row })
    }
    const index = columns.findIndex(column => column.id === path)
    const row = columns[index]
    if (request.method() === 'DELETE') {
      expect(url.searchParams.get('version')).toBe(String(row.version))
      columns.splice(index, 1)
      return route.fulfill({ status: 204 })
    }
    expect(request.postDataJSON().version).toBe(row.version)
    Object.assign(row.values, request.postDataJSON().values)
    return route.fulfill({ json: { ...row, version: ++row.version } })
  })
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: {
    items: route.request().postDataJSON().boardId === list ? [record] : [],
  } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: record.version, actions }],
  } }))
  await page.route('**/api/web/records/Task/drafts**', route => {
    if (route.request().url().endsWith('/save')) return route.fulfill({ json: { id: folder, version: 1, values: quick } })
    if (route.request().method() === 'PATCH') quick = route.request().postDataJSON().values
    return route.fulfill({ json: { id: folder, revision: quick ? 2 : 1, values: quick ?? {} } })
  })
  await page.route(/\/api\/web\/tasks\/(preview|apply)$/, route => {
    expect(route.request().postDataJSON().changes).toEqual([{ id: task, version: 1, values: { stageId: member } }])
    const next = { ...record, version: 2, values: { ...record.values, stageId: member, status: 'completed' } }
    if (route.request().url().endsWith('/apply')) Object.assign(record, next)
    return route.fulfill({ json: { items: [next] } })
  })
  await page.goto('/crm/tasks/all')
  await page.getByRole('button', { name: 'Add tab' }).click()
  await page.getByRole('menuitem', { name: 'Board' }).click()
  await page.getByRole('combobox', { name: 'Board', exact: true }).click()
  await page.getByRole('option', { name: 'Editorial' }).click()
  const title = page.getByRole('textbox', { name: 'Column name' })
  const save = page.getByRole('dialog').getByRole('button', { name: 'Apply' })
  const lanes = page.locator('[data-column]')
  await page.getByRole('button', { name: 'Set up custom columns' }).click()
  await title.fill('Draft')
  await save.click()
  await expect(lanes).toHaveCount(1)
  await expect(lanes.first()).toContainText('Proofread')
  await page.getByRole('button', { name: 'Add column' }).click()
  await title.fill('Signed off')
  await page.getByRole('combobox', { name: 'Task status' }).click()
  await page.getByRole('option', { name: 'Completes the task' }).click()
  await save.click()
  await expect(lanes).toHaveCount(2)
  await expect(lanes.getByRole('textbox', { name: 'Add task' })).toHaveCount(2)
  await page.getByRole('button', { name: 'Column settings · Draft' }).click()
  await page.getByRole('menuitem', { name: 'Edit column' }).click()
  await title.fill('Review')
  await save.click()
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Review')
  await lanes.first().locator('[data-board-handle]').dragTo(lanes.last(), { steps: 15, targetPosition: { x: 220, y: 25 } })
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Signed off')
  const add = lanes.first().getByRole('textbox', { name: 'Add task' })
  await add.fill('Published')
  await add.press('Enter')
  await expect.poll(() => quick).toEqual({ name: 'Published', stageId: member, boardId: list })
  const card = page.locator('[data-record="' + task + '"]')
  await expect(card).toHaveAttribute('tabindex', '0')
  await card.getByRole('button', { name: 'Proofread' }).dragTo(lanes.first().locator('[data-items]'), { steps: 20 })
  await expect.poll(() => record.values.status).toBe('completed')
  await expect(lanes.first()).toContainText('Proofread')
  await page.getByRole('button', { name: 'Column settings · Review' }).click()
  await page.getByRole('menuitem', { name: 'Delete column' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete column' }).click()
  await expect(lanes).toHaveCount(1)
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Signed off')
  await page.getByRole('button', { name: 'Column settings · Signed off' }).click()
  await expect(page.getByRole('menuitem', { name: 'Delete column' })).toBeDisabled()
  await page.getByRole('menuitem', { name: 'Edit column' }).click()
  await expect(page.getByRole('combobox', { name: 'Task status' })).toBeDisabled()
  await title.fill('Published')
  await save.click()
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Published')
  await expect(lanes.first()).toContainText('Proofread')
})

test('the task calendar uses the imported date and priority fields without removing planning', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const mapping = { startField: 'start', endField: 'end', titleField: 'name', colorField: 'priority',
    allDayField: 'allDay', durationField: 'duration' }
  const display = { period: 'day', startHour: 7, endHour: 21, allDayHeight: 55 }
  const values = { 'recordViews.Task': { tabs: { calendar: { calendar: mapping, display } } } }
  const state = {
    workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 0, values: {} }, canManage: false,
  }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    const request = route.request()
    expect(request.method()).toBe('PUT')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const update = request.postDataJSON()
    expect(update).toMatchObject({ workspaceRevision: state.workspace.revision, revision: state.personal.revision,
      values: { taskViews: { all: ['calendar'] } } })
    state.personal = { revision: state.personal.revision + 1, values: update.values }
    return route.fulfill({ json: state })
  })
  const scalar = (key: string, type: string) => ({
    ...field(key, type), attributes: [{ key, role: 'value', kind: type, sortable: true, operators: ['lt', 'gte', 'gt', 'isNull', 'eq'] }],
  })
  const fields = { ...schema.fields, start: scalar('start', 'datetime'), end: scalar('end', 'datetime'),
    allDay: scalar('allDay', 'boolean'), duration: scalar('duration', 'integer'),
    priority: { ...field('priority', 'enum'), settings: { options: [{ key: 'high', label: 'high', color: '#c2410c' }] } } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [{ object: 'Task', navigation: true, actions }] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: {
    scope: { revision: 'r', acl: 1, cursor: 1, objects: ['Task'] }, items: [], sources: [{}],
  } }))
  await page.goto('/crm/tasks/all')
  const request = page.waitForRequest('**/api/web/presentation/calendar')
  await page.getByRole('button', { name: 'Add tab' }).click()
  await page.getByRole('menuitem', { name: 'Calendar' }).click()
  expect((await request).postDataJSON().sources[0]).toMatchObject({ object: 'Task', ...mapping })
  await page.getByRole('button', { name: 'Add tab' }).click()
  await expect(page.getByRole('menuitem', { name: 'Gantt and resources', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-shell=views]').getByRole('button', { name: 'Next day' })).toBeVisible()
  await expect(page.locator('.calendar-all-day-row')).toHaveCSS('height', '55px')
})

test('the task menu creates a private list, separates CRM actions and applies the week setting', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const lists: { id: string; version: number; values: { name: string; private: boolean } }[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    { object: 'TaskList', navigation: false, serviceOnly: true, actions: [...actions, 'delete'] },
    { object: 'Deal', navigation: true, label: 'Contracts', tasksEnabled: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/records/TaskList/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskList', fields: { name: field('name'), private: field('private', 'boolean'), icon: field('icon'), color: field('color') },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: { items: lists } }))
  await page.route('**/api/web/records/TaskList', route => {
    const { values } = route.request().postDataJSON()
    expect(values).toEqual({ name: 'Research', private: true })
    lists.push({ id: list, version: 1, values })
    return route.fulfill({ json: lists[0] })
  })
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/tasks/week')
  const menu = page.locator('[data-shell=menu]')
  const group = (name: string) => menu.getByRole('group', { name, exact: true })
  await expect(group('CRM').getByRole('button', { name: /Create/ })).toHaveCount(0)
  await menu.getByRole('button', { name: 'Week settings' }).click()
  const week = page.waitForRequest(req => req.url().endsWith('/tasks/query') && req.postDataJSON().weekStart === 'today')
  await page.getByRole('menuitem', { name: 'Today and the next 6 days' }).click()
  expect((await week).postDataJSON()).toMatchObject({ scope: 'week', timeZone: expect.any(String) })
  await group('Personal').getByRole('heading').hover()
  await group('Personal').getByRole('button', { name: 'Create personal list' }).click()
  const dialog = page.getByRole('dialog', { name: 'Create personal list' })
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Research')
  await dialog.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL('/crm/tasks/' + list)
  await group('Personal').getByRole('button', { name: 'List actions · Research' }).click()
  await expect(page.getByRole('menuitem', { name: 'Delete list' })).toBeVisible()
  await page.keyboard.press('Escape')
  await group('CRM').getByRole('button', { name: 'List actions · Contracts' }).click()
  await expect(page.getByRole('menuitem', { name: /Rename/ })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Delete list' })).toHaveCount(0)
})

test('the task menu reorders writable lists by pointer and keyboard and keeps filters and CRM sources fixed', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const rows = [
    { id: list, version: 3, values: { name: 'Research', private: true, position: 10 } },
    { id: folder, version: 7, values: { name: 'Design', private: true, position: 20 } },
    { id: previous, version: 2, values: { name: 'Sales', private: false, position: 10 } },
    { id: member, version: 6, values: { name: 'Logistics', private: false, position: 20 } },
  ]
  const writes: string[] = []
  let conflict = false
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    { object: 'TaskList', navigation: false, serviceOnly: true, actions },
    { object: 'Deal', navigation: true, label: 'Contracts', tasksEnabled: true, actions },
    { object: 'Order', navigation: true, label: 'Orders', tasksEnabled: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/TaskList/*', route => {
    const request = route.request()
    const path = request.url().split('/').at(-1)!
    if (path === 'schema') return route.fulfill({ json: { ...shared, object: 'TaskList', fields: {
      name: field('name'), private: field('private', 'boolean'), position: field('position', 'integer'),
    } } })
    if (path === 'query') return route.fulfill({ json: { items: rows } })
    if (path === 'capabilities') return route.fulfill({ json: { revision: 'r',
      items: rows.map(({ id, version }) => ({ id, version, actions: id === previous ? ['read'] : actions })),
    } })
    const row = rows.find(item => item.id === path)!
    expect(request.method()).toBe('PATCH')
    expect(request.headers()['idempotency-key']).toBeTruthy()
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toEqual({ version: row.version, values: { position: expect.any(Number) } })
    writes.push(row.id)
    if (conflict) return route.fulfill({ status: 409, json: { error: 'conflict' } })
    row.values.position = request.postDataJSON().values.position
    row.version++
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/tasks/all')
  const menu = page.locator('[data-shell=menu]')
  const button = (name: string) => menu.getByRole('button', { name, exact: true })
  const personal = menu.getByRole('group', { name: 'Personal', exact: true }).getByRole('button', { name: /^(Research|Design)$/ })
  const sharedLists = menu.getByRole('group', { name: 'Shared', exact: true }).getByRole('button', { name: /^(Sales|Logistics)$/ })
  const design = button('Design')
  await expect(design).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowUp/)
  for (const name of ['Inbox', 'All tasks', 'Contracts', 'Orders', 'Sales']) {
    await expect(button(name)).toBeVisible()
    await expect(button(name)).not.toHaveAttribute('aria-keyshortcuts')
  }
  await expect(personal).toHaveText(['Research', 'Design'])
  const from = (await design.boundingBox())!
  const to = (await button('Research').boundingBox())!
  await page.mouse.move(from.x + 45, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + 45, to.y + 3, { steps: 12 })
  await page.mouse.up()
  await expect.poll(() => writes).toEqual([folder])
  await expect(personal).toHaveText(['Design', 'Research'])
  await expect(page).toHaveURL('/crm/tasks/all')
  await page.reload()
  await expect(design).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowDown/)
  await expect(personal).toHaveText(['Design', 'Research'])
  await design.press('Shift+ArrowDown')
  await expect(personal).toHaveText(['Research', 'Design'])
  await expect(button('Logistics')).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowUp/)
  await button('Logistics').press('Shift+ArrowUp')
  await expect(sharedLists).toHaveText(['Logistics', 'Sales'])
  await expect(button('Logistics')).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowDown/)
  conflict = true
  await button('Logistics').press('Shift+ArrowDown')
  await expect(page.getByRole('alert')).toContainText('The data has changed')
  await expect(sharedLists).toHaveText(['Logistics', 'Sales'])
  expect(writes).toEqual([folder, folder, member, member])
  await expect(page).toHaveURL('/crm/tasks/all')
})

test('a private list uses real task drafts, eligible members, predecessor preview and completion result', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const path = '/api/web/records'
  const values: Record<string, unknown> = {}
  let version = 0
  let discarded = 0
  let proposal: object | undefined
  const projected = () => ({ id: task, version, values, relationAccess: { list: { canOpen: true }, assignee: { canOpen: true } } })
  await page.route(/\/api\/web\/(records|tasks)(\/|$)/, async route => {
    const req = route.request()
    const endpoint = new URL(req.url()).pathname
    const send = (json: object) => route.fulfill({ json })
    const key = req.headers()['idempotency-key']
    if (req.method() !== 'GET') expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    switch (req.method() + ' ' + endpoint) {
      case 'GET ' + path: return send({ revision: 'r', items: ['Task', 'TaskList', 'TaskFolder'].map(object =>
        ({ object, actions, navigation: object === 'Task' })) })
      case 'GET ' + path + '/Task/schema': return send(schema)
      case 'GET ' + path + '/TaskList/schema':
        return send({ ...shared, object: 'TaskList', fields: {
          name: field('name'), private: field('private', 'boolean'), members: relation('members', 'User', true),
          board: relation('board', 'TaskBoard'), owner: relation('owner', 'User'),
        } })
      case 'POST ' + path + '/TaskList/query':
        if (req.postDataJSON().id === list) {
          expect(req.postDataJSON().fields).toContain('members')
          return send({ items: [{ id: list, version: 3, values: { name: 'Production', private: true, members: [{ id: member }] } }] })
        }
        return send({ items: [{ id: list, version: 3, values: { name: 'Production', private: true } }] })
      case 'POST ' + path + '/TaskFolder/query': return send({ items: [{ id: folder, version: 1, values: { name: 'Art studio' } }] })
      case 'POST ' + path + '/Task/drafts':
        expect(key).toBeTruthy()
        return send({ id: task, revision: 1, values: {} })
      case 'DELETE ' + path + '/Task/drafts/' + task:
        expect(new URL(req.url()).searchParams.get('revision')).toBe('1')
        discarded++
        return route.fulfill({ status: 204 })
      case 'POST ' + path + '/User/query':
        expect(req.postDataJSON()).toMatchObject({ candidateField: 'assignee', source: { object: 'Task', id: task, draftRevision: 1 } })
        return send({ items: [{ id: member, version: 1, values: { name: 'Anna' } }, { id: previous, version: 2, values: { name: 'Ben' } }] })
      case 'PATCH ' + path + '/Task/drafts/' + task:
        expect(req.postDataJSON()).toEqual({ revision: 1, values: { name: 'Send designs', listId: list, assigneeId: member } })
        Object.assign(values, req.postDataJSON().values)
        return send({ id: task, revision: 2, values })
      case 'POST ' + path + '/Task/drafts/' + task + '/save':
        expect(key).toBeUndefined()
        expect(req.postDataJSON()).toEqual({ revision: 2 })
        Object.assign(values, { status: 'open', listName: 'Production', assigneeName: 'Anna', predecessors: [] })
        version = 1
        return send(projected())
      case 'POST ' + path + '/Task/capabilities': return send({ revision: 'r', items: [{ id: task, version, actions }] })
      case 'POST ' + path + '/Task/query':
        if (req.postDataJSON().id === task) {
          expect(req.postDataJSON().limit).toBe(1)
          expect(req.postDataJSON().fields.length).toBeLessThan(Object.keys(schema.fields).length)
          return send({ items: [projected()] })
        }
        expect(req.postDataJSON()).toMatchObject({ candidateField: 'predecessors', source: { object: 'Task', id: task } })
        return send({ items: [{ id: previous, version: 2, values: { name: 'Approve draft' } }] })
      case 'POST /api/web/tasks/query':
        expect(req.postDataJSON()).toMatchObject({ scope: 'list', id: list })
        expect(req.postDataJSON().fields).not.toContain('outcome')
        return send({ items: version ? [projected()] : [], total: version ? 1 : 0 })
      case 'POST /api/web/tasks/preview':
        expect(key).toBeUndefined()
        proposal = req.postDataJSON()
        expect(proposal).toEqual({ changes: [{ id: task, version, values: version === 1 ?
          { predecessors: [{ id: previous }] } : { status: 'completed', outcome: 'Delivered' } }] })
        return send({ items: [{ ...projected(), version: version + 1,
          values: { ...values, ...req.postDataJSON().changes[0].values } }] })
      case 'POST /api/web/tasks/apply':
        expect(key).toBeTruthy()
        expect(req.postDataJSON()).toEqual(proposal)
        version++
        Object.assign(values, req.postDataJSON().changes[0].values)
        return send({ items: [projected()] })
      default: return route.fallback()
    }
  })
  await page.goto('/crm/tasks/' + list)
  await expect(page.locator('[data-shell=menu]')).toContainText('Production')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Task settings').click()
  await page.getByRole('menuitem', { name: 'Folders' }).click()
  await expect(page.getByRole('dialog').getByRole('list').getByRole('button', { name: 'Art studio' })).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  const entry = page.getByRole('textbox', { name: 'Add task' })
  await expect(entry).toHaveAttribute('placeholder', 'Add task')
  await entry.fill('Not ready')
  await entry.press('Escape')
  await expect(entry).toHaveValue('')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(discarded).toBe(1)
  await entry.fill('Send designs')
  await button('More task settings').click()
  await page.getByRole('combobox', { name: 'Assignee' }).click()
  await expect(page.getByRole('option', { name: 'Anna' })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Ben' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Anna' }).click()
  await page.keyboard.press('Escape')
  await button('Add').click()
  await expect(page.getByRole('listitem').filter({ hasText: 'Send designs' })).toContainText('Anna')
  await button('Task actions · Send designs').click()
  await page.getByRole('menuitem', { name: 'Dependencies' }).click()
  await page.getByRole('combobox', { name: 'Predecessors' }).click()
  await page.getByRole('option', { name: 'Approve draft' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('link', { name: 'Approve draft' })).toBeVisible()
  await button('Preview changes').click()
  await expect(page.getByRole('dialog').getByRole('term', { name: '' }).filter({ hasText: 'Predecessors' })).toBeVisible()
  await button('Apply changes').click()
  await button('Task actions · Send designs').click()
  await page.getByRole('menuitem', { name: 'Complete task' }).click()
  await page.getByRole('textbox', { name: 'Result' }).fill('Delivered')
  await button('Cancel').click()
  await expect(page.getByRole('dialog', { name: 'Leave without saving changes?' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('textbox', { name: 'Result' })).toHaveValue('Delivered')
  expect(discarded).toBe(1)
  await button('Preview changes').click()
  await expect(page.getByRole('dialog')).toContainText('Delivered')
  await button('Apply changes').click()
  await expect(page.getByRole('listitem').filter({ hasText: 'Send designs' })).toContainText('Completed')
  expect(version).toBe(3)
})

test('task list drops preview the server order and parent together and survive a reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  type Change = { id: string; version: number; values: { position?: number; parentTaskId?: string | null } }
  const rows = [task, previous, member].map((id, i) => ({
    id, version: 3, values: { name: ['First', 'Second', 'Third'][i], listId: list,
      parentTaskId: null as string | null, position: 10 * (i + 1) },
  }))
  const project = (row: typeof rows[number]) => ({ ...row, values: { ...row.values,
    parentTaskName: rows.find(item => item.id === row.values.parentTaskId)?.values.name ?? null },
    relationAccess: { list: { canOpen: true }, parentTask: { canOpen: true } } })
  let preview: Change[] = []
  let commits = 0
  await page.route(/\/api\/web\/(records|tasks)(\/|$)/, async route => {
    const req = route.request()
    const send = (json: object) => route.fulfill({ json })
    const key = req.headers()['idempotency-key']
    switch (req.method() + ' ' + new URL(req.url()).pathname.slice('/api/web/'.length)) {
      case 'GET records': return send({ revision: 'r', items: [{ object: 'Task', actions, navigation: true }] })
      case 'GET records/Task/schema': return send({ ...schema, fields: {
        ...schema.fields, parentTask: relation('parentTask', 'Task'), position: field('position', 'integer'),
      } })
      case 'POST records/Task/capabilities':
        return send({ revision: 'r', items: rows.map(({ id, version }) => ({ id, version, actions: id === previous ? ['read'] : actions })) })
      case 'POST tasks/query':
        expect(req.postDataJSON()).toMatchObject({ scope: 'all' })
        return send({ items: rows.map(project).sort((a, b) => a.values.position - b.values.position) })
      case 'POST tasks/preview':
      case 'POST tasks/apply': {
        expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
        const changes: Change[] = req.postDataJSON().changes
        const write = req.url().endsWith('/apply')
        if (write) {
          expect(key).toBeTruthy()
          expect(changes).toEqual(preview)
          commits++
        } else {
          expect(key).toBeUndefined()
          preview = changes
        }
        const items = changes.map(change => {
          const row = rows.find(item => item.id === change.id)!
          expect(change.version).toBe(row.version)
          const next = { ...row, version: row.version + 1, values: { ...row.values, ...change.values } }
          if (write) Object.assign(row, next)
          return project(next)
        })
        return send({ items })
      }
      default: return route.fallback()
    }
  })
  await page.goto('/crm/tasks/all')
  const item = (id: string) => page.locator('[data-record="' + id + '"]')
  const first = item(task)
  const third = item(member)
  const order = () => page.locator('li[data-record]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-record')))
  const dialog = page.getByRole('dialog', { name: 'Preview changes' })
  const apply = dialog.getByRole('button', { name: 'Apply changes' })
  await expect(third).toHaveAttribute('tabindex', '0')
  await expect(item(previous)).not.toHaveAttribute('tabindex')
  const from = (await third.boundingBox())!
  const to = (await first.boundingBox())!
  await page.mouse.move(from.x + 5, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(from.x + 22, from.y + from.height / 2, { steps: 4 })
  await expect(page.locator('[data-row-preview]')).toBeVisible()
  await page.mouse.move(to.x + 40, to.y + 2, { steps: 10 })
  await page.mouse.up()
  await expect(dialog).toContainText('Position')
  expect(preview).toEqual([{ id: member, version: 3, values: { position: expect.any(Number) } }])
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  expect(await order()).toEqual([task, previous, member])
  expect(commits).toBe(0)
  await third.press('Space')
  await page.keyboard.press('ArrowUp')
  await expect.poll(order).toEqual([task, member, previous])
  await page.keyboard.press('Enter')
  await expect(dialog).toBeVisible()
  expect(preview).toEqual([{ id: member, version: 3, values: { position: 15 } }])
  await apply.click()
  await expect.poll(order).toEqual([task, member, previous])
  await expect(third).toHaveAttribute('tabindex', '0')
  await third.press('Space')
  await page.keyboard.press('ArrowRight')
  await expect(third).toHaveAttribute('data-parent', task)
  await page.keyboard.press('Enter')
  await expect(dialog).toContainText('Parent task')
  await expect(dialog).toContainText('First')
  expect(preview).toEqual([{ id: member, version: 4, values: { parentTaskId: task } }])
  await apply.click()
  await expect(third).toHaveAttribute('data-parent', task)
  await page.reload()
  await expect(third).toHaveAttribute('data-parent', task)
  expect(await order()).toEqual([task, member, previous])
  expect(commits).toBe(2)
  await page.getByRole('tab', { name: 'List', exact: true }).hover()
  await page.getByRole('button', { name: 'List options' }).click()
  await page.getByRole('menuitem', { name: 'Show flat list' }).click()
  await expect(third).not.toHaveAttribute('data-parent')
  await expect(item(previous)).not.toHaveAttribute('tabindex')
  await third.press('Space')
  await page.keyboard.press('ArrowDown')
  await expect.poll(order).toEqual([task, previous, member])
  await page.keyboard.press('Enter')
  await expect(dialog).toContainText('Position')
  expect(preview).toEqual([{ id: member, version: 5, values: { position: expect.any(Number) } }])
  await apply.click()
  await expect.poll(order).toEqual([task, previous, member])
  expect(rows[2].values.parentTaskId).toBe(task)
  expect(commits).toBe(3)
})

async function liveTaskCard(page: Page, row: { id: string; version: number; values: { name: string } }, fields: typeof schema.fields) {
  const send = new Set<() => void>()
  await page.routeWebSocket('**/api/web/live', ws => {
    let count = 0
    const emit = () => ws.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: 1, cursor: ++count,
      page: { items: [row], order: [row.id], total: 1, nextCursor: '' } }))
    ws.onMessage(() => { if (!count) emit() })
    ws.onClose(() => send.delete(emit))
    send.add(emit)
  })
  await page.route('**/api/web/tasks/contexts', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route(/\/api\/web\/records(\/.*)?$/, route => {
    const req = route.request()
    const reply = (json: object) => route.fulfill({ json })
    switch (req.method() + ' ' + new URL(req.url()).pathname.slice('/api/web/records'.length)) {
      case 'GET ': return reply({ revision: 'r', items: [{ object: 'Task', actions, navigation: true }] })
      case 'GET /Task/schema': return reply({ ...schema, fields })
      case 'GET /Task/views': return reply({ items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false })
      case 'GET /Task/layouts/compact': case 'GET /Task/' + task + '/pipeline': return route.fulfill({ status: 404 })
      default: return route.fallback()
    }
  })
  return () => send.forEach(emit => emit())
}

test('task card writes only the selected real priority and the changed schedule through the field queue', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const fields = {
    ...schema.fields, start: field('start', 'datetime'), end: field('end', 'datetime'), deadline: field('deadline', 'datetime'),
    duration: field('duration', 'integer'),
    priority: { ...field('priority', 'enum'), settings: { label: 'Urgency', options: [
      { key: 'p1', label: 'Standard' }, { key: 'p2', label: 'Critical' }, { key: 'p3', label: 'Special' },
    ] } },
  }
  const row = { version: 3, id: task, values: { name: 'Delivery', status: 'open', priority: 'p1', deadline: null,
    start: '2026-03-20T08:30:00Z', end: '2026-03-20T09:30:00Z', duration: 3600 },
    ruleStates: { priority: { optionKeys: ['p1', 'p2'] } } }
  const refresh = await liveTaskCard(page, row, fields)
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const req = route.request()
    const reply = (json: object) => route.fulfill({ json })
    switch (req.method() + ' ' + new URL(req.url()).pathname.slice('/api/web/records'.length)) {
      case 'POST /Task/capabilities': return reply({ revision: 'r', items: [{ id: task, version: row.version, actions }] })
      case 'PATCH /Task/' + task: {
        const { version, values } = req.postDataJSON()
        expect(version).toBe(row.version)
        expect(req.headers()['idempotency-key']).toBeTruthy()
        expect(values).toEqual(version === 3 ? { priority: 'p2' } : { end: '2026-03-20T10:30:10Z', duration: 7210 })
        row.version++
        Object.assign(row.values, values)
        refresh()
        return reply(row)
      }
      default: return route.fallback()
    }
  })
  await page.goto('/crm/Task/record/' + task)
  const timing = page.locator('[data-card-timing]')
  const priority = timing.getByRole('combobox', { name: 'Urgency' })
  await priority.click()
  await expect(page.getByRole('option', { name: 'Special' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Critical' }).click()
  await expect(priority).toContainText('Critical')
  await timing.getByRole('button', { name: 'Dates and reminders' }).click()
  const dates = page.getByRole('dialog', { name: 'Dates and reminders' })
  await expect(dates.getByRole('checkbox', { name: 'All day' })).toHaveCount(0)
  const duration = dates.locator('[data-field-type=duration]').getByRole('textbox')
  await duration.press('Control+a')
  await duration.pressSequentially('00020010')
  await duration.press('Enter')
  await expect.poll(() => row.version).toBe(5)
  await timing.getByRole('checkbox', { name: 'Complete task' }).click()
  await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Result' })).toBeVisible()
})

test('task card links both directions through the owner and opens a linked task', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const fields = { ...schema.fields, successors: { ...relation('successors', 'Task', true), create: false, update: false } }
  const linked = { id: previous, name: 'Approve draft', canOpen: true }
  const hidden = { name: 'Restricted task', canOpen: false }
  const row = { version: 3, id: task, values: { name: 'Delivery', status: 'open',
    predecessors: [hidden, linked], successors: [] as typeof linked[] } }
  const other = { version: 7, id: previous, values: { name: linked.name, predecessors: [] } }
  let mayRelate = false
  const refresh = await liveTaskCard(page, row, fields)
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const req = route.request()
    const reply = (json: object) => route.fulfill({ json })
    switch (req.method() + ' ' + new URL(req.url()).pathname.slice('/api/web/records'.length)) {
      case 'POST /Task/capabilities': {
        const { id, version } = req.postDataJSON().ids[0] === task ? row : other
        return reply({ revision: 'r', items: [{ id, version, actions: id === task || mayRelate ? actions : ['read', 'update'] }] })
      }
      case 'POST /Task/query': {
        const query = req.postDataJSON()
        if (query.id) {
          expect(query).toMatchObject({ id: previous, fields: ['predecessors'] })
          return reply({ items: [other] })
        }
        return reply({ items: [row, other] })
      }
      case 'POST /Task/' + task + '/relations/predecessors/delta':
        expect(req.postDataJSON()).toEqual({ version: row.version, add: [], remove: [{ object: 'Task', id: previous }] })
        row.values.predecessors = [hidden]
        row.version++
        refresh()
        return reply(row)
      case 'POST /Task/' + previous + '/relations/predecessors/delta':
        expect(mayRelate).toBe(true)
        expect(req.postDataJSON()).toEqual({ version: other.version, add: [{ object: 'Task', id: task }], remove: [] })
        row.values.successors = [linked]
        row.version++
        other.version++
        refresh()
        return reply(other)
      default: return route.fallback()
    }
  })
  await page.goto('/crm/Task/record/' + task)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await expect(page.getByText('Task links', { exact: true })).toBeVisible()
  await expect(button('Unlink Restricted task')).toHaveCount(0)
  await button('Unlink Approve draft').click()
  await expect(button(linked.name)).toHaveCount(0)
  await expect(page.getByText('Restricted task')).toBeVisible()
  await button('Add dependent task').click()
  await page.getByRole('combobox', { name: 'Add dependent task' }).click()
  await expect(page.getByRole('option', { name: 'Delivery' })).toHaveCount(0)
  await page.getByRole('option', { name: linked.name }).click()
  await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
  mayRelate = true
  await page.getByRole('combobox', { name: 'Add dependent task' }).click()
  await page.getByRole('option', { name: linked.name }).click()
  await page.locator('[data-placement=successors]').getByRole('button', { name: linked.name, exact: true }).click()
  await expect(page).toHaveURL(new RegExp(previous))
})

test('a CRM task source selects the object instead of an unrelated task list', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: true, actions },
    { object: 'Deal', label: 'Recording sessions', navigation: true, actions, tasksEnabled: true },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/tasks/all')
  const query = page.waitForRequest(req => req.url().endsWith('/tasks/query') && req.postDataJSON().scope === 'crm')
  await page.getByText('Recording sessions', { exact: true }).first().click()
  expect((await query).postDataJSON()).toMatchObject({ scope: 'crm', object: 'Deal' })
  await expect(page).toHaveURL(/tasks\/crm-Deal$/)
})

test('task card loads CRM links once per visit and falls back when a list template is withdrawn', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const row = { version: 5, id: task, values: { name: 'Delivery', status: 'open', listId: list } }
  const template = 'compactList' + list.replaceAll('-', '')
  let requests = 0
  let published = true
  await page.routeWebSocket('**/api/web/live', ws => {
    ws.onMessage(() => ws.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1,
      page: { items: [row], order: [task], total: 1, nextCursor: '' } })))
  })
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/tasks/contexts', route => {
    expect(route.request().postDataJSON()).toEqual({ id: task, offset: 0 })
    requests++
    return route.fulfill({ json: { templates: { compact: template },
      items: [{ id: previous, object: 'Deal', title: 'Prototype' }] } })
  })
  await page.route(/\/api\/web\/records(\/.*)?$/, route => {
    const req = route.request()
    const reply = (json: object) => route.fulfill({ json })
    const path = new URL(req.url()).pathname.slice('/api/web/records'.length)
    switch (path) {
      case '': return reply({ revision: 'r', items: [{ object: 'Task', actions, navigation: true },
        { object: 'Deal', actions: ['read'], navigation: true, label: 'Contract' }] })
      case '/Task/schema': return reply(schema)
      case '/Task/views': return reply({ items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false })
      case '/Task/' + task + '/pipeline': return route.fulfill({ status: 404 })
      case '/Task/capabilities': return reply({ revision: 'r', items: [{ id: task, version: row.version, actions }] })
      case '/Task/layouts/' + template: case '/Task/layouts/compact': {
        if (!published && path.endsWith(template)) return route.fulfill({ status: 404 })
        const title = path.endsWith(template) ? 'Individual links' : 'General links'
        const group = { title, style: 'linear', labelWidth: 160, width: 'full', widget: 'taskContexts', rows: [] }
        return reply({ schema, layout: { revision: 'r', version: 1, fields: [], content: [{ title: '', groups: [group] }] } })
      }
      default: return route.fallback()
    }
  })
  await page.goto('/crm/Task/record/' + task)
  await expect(page.getByText('Individual links', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Contract · Prototype' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unlink' })).toHaveCount(0)
  expect(requests).toBe(1)
  published = false
  await page.reload()
  await expect(page.getByText('General links', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Contract · Prototype' })).toBeVisible()
  expect(requests).toBe(2)
})

test('the task menu opens a category directly and offers category creation', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items:
    ['Task', 'ResourceSection', 'PlanningResource'].map(object => ({ object, navigation: true, actions })) } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  let saved: unknown
  await page.route('**/api/web/records/PlanningResource/query', route => {
    const filter = route.request().postDataJSON().filter
    expect([previous, folder]).toContain(filter.value)
    return route.fulfill({ json: { items: [] } })
  })
  await page.route('**/api/web/records/ResourceSection/query', route => route.fulfill({ json: { items: [
    { id: previous, version: 1, values: { name: 'Studios', kind: 'place' } },
    { id: member, version: 1, values: { name: 'Mixing', kind: 'person' } },
    ...(saved ? [{ id: folder, version: 1, values: saved }] : []),
  ] } }))
  await page.route('**/api/web/records/ResourceSection/schema', route => route.fulfill({ json: { ...shared,
    object: 'ResourceSection', fields: { name: field('name'), kind: field('kind', 'enum'),
      requiresPresence: field('requiresPresence','boolean'), wipLimit: field('wipLimit','integer') } } }))
  await page.route('**/api/web/records/ResourceSection', route => {
    saved = route.request().postDataJSON().values
    return route.fulfill({ json: { id: folder, version: 1, values: saved } })
  })
  await page.goto('/crm/tasks/all')
  await expect(page.getByRole('button', { name: 'Mixing', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Studios', exact: true }).click()
  await expect(page).toHaveURL('/crm/ResourceSection/category/' + previous)
  await page.getByRole('button', { name: 'New resource category' }).click()
  const modal = page.getByRole('dialog', { name: 'New resource category' })
  await modal.getByRole('textbox', { name: 'Name' }).fill('Arrangers')
  await modal.getByRole('combobox').click()
  await page.getByRole('option', { name: 'Places' }).click()
  await expect(modal.getByText('Presence required')).toHaveCount(0)
  await modal.getByRole('combobox').click()
  await page.getByRole('option', { name: 'People', exact: true }).click()
  await modal.getByRole('textbox', { name: 'Category WIP limit' }).fill('3')
  await modal.getByRole('button', { name: 'Create category' }).click()
  await expect(page).toHaveURL('/crm/ResourceSection/category/' + folder)
  await expect(page.getByRole('button', { name: 'Arrangers', exact: true })).toBeVisible()
  await expect.poll(() => saved).toEqual({ name: 'Arrangers', kind: 'person', requiresPresence: false, wipLimit: 3 })
})
