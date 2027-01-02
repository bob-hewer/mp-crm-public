import { routeLive } from './live-route'
import { expectEntrySubmit } from './workspace-fixture'
import type { Locator, Page } from '@playwright/test'
import type { RecordRow } from '../src/records'
import { expect, test } from './iam'
import { expectDanger, expectNonDestructive } from './danger'
import { columnWorkspace, expectListFit, openLiveWorkspace, watchWorkspace } from './workspace-fixture'
import { expectBoardFit } from './board-layout'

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
    await expect(area.getByRole('table', { name: 'Trash' }).getByRole('link', { name: /Tasks/ })).toBeVisible()
    await expect(area.getByRole('navigation', { name: 'Record pages' })).toContainText('Total records 1')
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
  await expect(area.getByRole('navigation', { name: 'Record pages' })).toContainText('Total records 3')
  await expect(empty).toBeVisible()
  const position = (await search.boundingBox())!
  const purge = (await empty.boundingBox())!
  expect(position.y + position.height / 2).toBeCloseTo(purge.y + purge.height / 2)
  await search.click()
  await input.fill('TASK 2')
  await expect(area.getByText('Deleted task 0')).toHaveCount(0)
  await expect(area.getByText('Deleted task 1')).toHaveCount(0)
  const restored = page.getByRole('row', { name: /Deleted task 2/ })
  await restored.getByRole('button', { name: 'Record actions · Deleted task 2' }).click()
  const restore = page.getByRole('menuitem', { name: 'Restore' })
  await expectNonDestructive(restore)
  await restore.click()
  await expectNonDestructive(page.getByRole('alertdialog').getByRole('button', { name: 'Confirm' }))
  await page.getByRole('alertdialog').getByRole('button', { name: 'Confirm' }).click()
  await expect(restored).toHaveCount(0)
  await area.getByRole('button', { name: 'Clear search' }).click()
  expect(iam.requests.some(request => new URL(request.url()).pathname === '/api/web/search')).toBe(false)
  const row = page.getByRole('row', { name: /Deleted task 0/ })
  const rowMenu = row.getByRole('button', { name: 'Record actions · Deleted task 0' })
  await rowMenu.click()
  const remove = page.getByRole('menuitem', { name: 'Delete permanently' })
  await expect(remove).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Restore' })).toHaveCount(0)
  await expectDanger(remove)
  await expectDanger(empty)
  const dialog = page.getByRole('alertdialog')
  await remove.click()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(purges).toEqual([])
  await rowMenu.click()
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

for (const mode of ['light', 'dark']) test('task boards share favorite filters with the list and keep search local in ' + mode, async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode }
  const measure = { field: 'points', op: 'sum' }
  await columnWorkspace(page, {}, { 'recordViews.Task': { tabs: { board: { boardTotal: measure } } } })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: [{ object: 'Task', navigation: false, serviceOnly: true, actions: ['read', 'create'] }],
  } }))
  const status = { ...schema.fields.status, attributes: [{ ...schema.fields.status.attributes[0], operators: ['eq', 'isNull'] }] }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, status, points: { ...field('points', 'decimal'), settings: { label: 'Points' },
      attributes: [{ key: 'points', kind: 'decimal', role: 'value', sortable: true, operators: ['eq'] }] } },
  } }))
  const filter = { field: 'status', op: 'eq', value: 'open' }
  let preferences: { version: number; favorites: string[] } = { version: 1, favorites: [] }
  await page.route('**/api/web/records/Task/views', route => route.fulfill({ json: {
    items: [{ id: member, name: 'In progress', smartFilter: true, scope: 'shared', editable: false, version: 1, filter }],
    preferences, canCreatePersonal: true, canCreateShared: false,
  } }))
  await page.route('**/api/web/records/Task/views/preferences', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 1, favorites: [member] })
    preferences = { version: 2, favorites: [member] }
    return route.fulfill({ json: preferences })
  })
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { key: 'review', label: 'Review tasks', object: 'Task', scope: 'object', placements: ['button'], version: 1,
      button: { placement: mode === 'light' ? 'toolbar' : 'menu' } },
  ] } }))
  const requests: object[] = []
  await page.route('**/api/web/tasks/query', route => {
    const query = route.request().postDataJSON()
    requests.push(query)
    const items = [
      { id: task, version: 1, values: { name: 'Send designs', status: 'open', points: 13 } },
      { id: previous, version: 1, values: { name: 'Check designs', status: 'completed', points: 21 } },
    ].filter(({ values }) => (!query.filter || values.status === query.filter.value) && (!query.search || values.name.includes(query.search)))
    return route.fulfill({ json: { items, columns: query.groupBy && items.map(({ values }) => ({
      id: values.status, total: 1, revision: 'r', aggregate: String(values.points),
    })) } })
  })
  await page.goto('/crm/tasks/inbox')
  const bar = page.locator('[data-shell=views]')
  const tools = page.getByRole('group', { name: 'Filters and search' })
  await tools.getByRole('button', { name: 'Filters' }).press('Enter')
  const editor = page.getByRole('dialog', { name: 'Filter', exact: true })
  await editor.getByRole('button', { name: 'Add to favorite filters · In progress' }).click()
  await expect(editor.getByRole('button', { name: 'Remove from favorite filters · In progress' })).toBeVisible()
  await editor.getByRole('button', { name: 'Close', exact: true }).click()
  const tag = page.getByRole('group', { name: 'Quick filters' }).getByRole('button', { name: 'In progress' })
  await tag.press('Space')
  await expect.poll(() => requests.at(-1)).toMatchObject({ scope: 'inbox', filter })
  await bar.getByRole('tab', { name: 'Boards' }).click()
  await expect(bar.getByRole('button', { name: 'New record' })).toBeVisible()
  const menu = bar.getByRole('group').getByRole('button', { name: 'Actions' })
  if (mode === 'light') {
    await expect(bar.getByRole('button', { name: 'Review tasks' })).toBeVisible()
    await expect(menu).toHaveCount(0)
  } else {
    await menu.click()
    await expect(page.getByRole('menuitem', { name: 'Review tasks' })).toBeVisible()
    await page.keyboard.press('Escape')
  }
  await expect(tag).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Send designs' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Check designs' })).toHaveCount(0)
  const header = page.locator('[data-column="open"] header')
  const total = header.getByText('13', { exact: true })
  await expect(total).toBeVisible()
  const input = header.getByRole('textbox', { name: 'Add task' })
  await expect(input).toBeVisible()
  const bounds = (await total.boundingBox())!
  expect((await input.boundingBox())!.y).toBeGreaterThanOrEqual(bounds.y + bounds.height)
  await tools.getByRole('button', { name: 'Search' }).press('Enter')
  const search = tools.getByRole('textbox')
  await search.fill('Check')
  await expect.poll(() => requests.at(-1)).toMatchObject({ scope: 'inbox', groupBy: 'status', measure, filter, search: 'Check' })
  await expect(page.getByRole('button', { name: 'Send designs' })).toHaveCount(0)
  await tools.getByRole('button', { name: 'Filters' }).click()
  await editor.getByRole('button', { name: 'Clear', exact: true }).click()
  await expect(tag).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByRole('button', { name: 'Check designs' })).toBeVisible()
  await expect(page.locator('[data-column="completed"] header').getByText('21', { exact: true })).toBeVisible()
  await bar.getByRole('tab', { name: 'List', exact: true }).click()
  await expect(tools.getByRole('button', { name: 'Search' })).toBeVisible()
  await page.reload()
  await expect(tag).toHaveAttribute('aria-pressed', 'false')
})

test('opening a service-only task keeps All tasks mounted and reads its filter catalog once', async ({ page, iam }) => {
  iam.preferences = { mode: 'light' }
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 1650, height: 900 })
  const row = { id: task, version: 1, values: { name: 'Send designs', status: 'open' } }
  const taskSchema = { ...schema, fields: { ...schema.fields, parentTask: relation('parentTask', 'Task'),
    status: { ...schema.fields.status, settings: { options: ['open', 'completed', 'cancelled'] } } } }
  const child = { id: member, version: 1, values: { name: 'Confirm delivery', parentTaskId: task } }
  const leaf = { id: previous, version: 1, values: { name: 'Verify colors', parentTaskId: folder, status: 'completed' } }
  const descendants = [
    { id: list, version: 1, values: { name: 'Prepare files', parentTaskId: task, status: 'open' } },
    { id: folder, version: 1, values: { name: 'Export artwork', parentTaskId: list, status: 'open' } },
    leaf,
  ]
  let created = false
  const deal = { id: previous, version: 1, values: { name: 'Prototype' } }
  let views = 0
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', actions, serviceOnly: true, navigation: false },
    { object: 'Deal', actions, navigation: true, label: 'Contract', color: '#16a34a' },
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
    expect(route.request().url()).toContain('/Task/views')
    return route.fulfill({ json: { items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false } })
  })
  await page.route('**/api/web/tasks/query', route => {
    const query = route.request().postDataJSON()
    if (query.scope === 'openChildren') {
      expect(query.id).toBe(list)
      return route.fulfill({ json: { items: [descendants[1]] } })
    }
    if (query.scope === 'subtree') {
      expect(query).toEqual({ scope: 'subtree', id: task, offset: 0, includeTotal: true })
      const items = created ? [...descendants, { ...child, values: { ...child.values, status: 'open' } }] : descendants
      return route.fulfill({ json: { items, total: items.length } })
    }
    expect(query.scope).toBe('all')
    return route.fulfill({ json: { items: [row], total: 1 } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => {
    const { ids } = route.request().postDataJSON()
    const items = [row, ...descendants, child].filter(record => ids.includes(record.id))
      .map(({ id, version }) => ({ id, version, actions: id === child.id ? ['read'] : actions }))
    return route.fulfill({ json: { revision: 'r', items } })
  })
  const changes: string[] = []
  const mutations: string[] = []
  let reject!: () => void
  const firstWrite = new Promise<void>(resolve => { reject = resolve })
  await page.route('**/api/web/tasks/{preview,apply}', async route => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1)!
    if (action === 'preview') {
      const status = changes.length ? 'cancelled' : 'completed'
      expect(route.request().postDataJSON()).toEqual({ changes: [{ id: list, version: 1, values: { status } }] })
      changes.push(status)
      return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [{ code: 'task_parent' }] } })
    }
    mutations.push(action)
    expect(action).toBe('apply')
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: previous, version: 1, values: { status: 'open' } }] })
    if (mutations.length === 1) {
      await firstWrite
      return route.fulfill({ status: 422, json: { error: 'validation', issues: [{ code: 'task_dependency' }] } })
    }
    const next = { ...leaf, version: 2, values: { ...leaf.values, status: 'open' } }
    if (action === 'apply') Object.assign(leaf, next)
    return route.fulfill({ json: { items: [next] } })
  })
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
  await routeLive(page, socket => {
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
  // Loading row permissions replaces the initial static item with a sortable one.
  await expect(page.getByRole('listitem', { name: 'Move branch · ' + row.values.name, exact: true })).toBeVisible()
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
  const bar = page.locator('[data-shell=filters]')
  await expect.poll(async () => (await bar.boundingBox())!.width).toBeLessThan(960)
  await expectListFit(bar, page.locator('form').filter({ has: page.getByRole('textbox', { name: 'Add task' }) }), item)
  expect(await original.evaluate(node => node.isConnected)).toBe(true)
  const tag = card.locator('[data-card-block=main] [data-placement="@crm"] .tag-frame')
  const contact = tag.getByRole('link', { name: 'Prototype', exact: true })
  await expect(tag).toHaveCSS('height', '24px')
  await expect(tag).toHaveCSS('font-size', '12px')
  await expect(tag).toHaveCSS('--color-control-accent', '#16a34a')
  await expect(contact).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
  await contact.click()
  await expect(page).toHaveURL('/crm/Deal/record/' + deal.id)
  const linked = page.getByRole('dialog')
  await expect(linked.locator('[data-card-title]').getByRole('textbox')).toHaveValue(deal.values.name)
  expect(await panel.isVisible()).toBe(true)
  expect(await original.evaluate(node => node.isConnected)).toBe(true)
  await linked.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/Task/record/' + task)
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue(row.values.name)
  await expect(card.getByRole('tab', { name: /^(Tasks|Subtasks|CRM links|Links)$/ })).toHaveCount(0)
  const main = card.getByRole('tabpanel')
  const toggle = main.getByRole('button', { name: 'Subtasks', exact: true })
  const subtasks = main.getByRole('heading').filter({ hasText: 'Subtasks' })
  const entry = main.getByRole('textbox', { name: 'Add subtask' })
  await expect(subtasks).toHaveText('Subtasks3')
  await expect(entry).toBeVisible()
  await toggle.click()
  await expect(entry).toBeHidden()
  await toggle.click()
  const tree = main.getByRole('list', { name: 'Subtasks' })
  const rows = tree.getByRole('listitem')
  await expect(rows).toHaveCount(3)
  await expect(tree).not.toContainText(row.values.name)
  await expect(rows.nth(2)).toHaveAttribute('aria-level', '3')
  await expect(rows.nth(2)).toHaveCSS('margin-inline-start', '16px')
  const [first, second, third] = await rows.evaluateAll(items => items.map(item => item.getBoundingClientRect().x))
  expect(second).toBeGreaterThan(first)
  expect(third).toBeGreaterThan(second)
  await tree.getByRole('button', { name: 'Collapse subtasks Prepare files · 0/1' }).click()
  await expect(rows).toHaveCount(1)
  await expect(subtasks).toHaveText('Subtasks3')
  const parentCheck = tree.getByRole('checkbox', { name: 'Complete task · Prepare files' })
  await parentCheck.click()
  const childLink = page.getByRole('alert').getByRole('link', { name: 'Export artwork' })
  await expect(childLink).toHaveAttribute('href', '/crm/Task/record/' + folder)
  await expect(parentCheck).not.toBeChecked()
  await expect(tree.getByRole('button', { name: 'Task actions · Prepare files' })).toBeVisible()
  await tree.getByRole('button', { name: 'Task actions · Prepare files' }).click()
  await page.getByRole('menuitem', { name: 'Cancel task' }).click()
  await expect.poll(() => changes).toEqual(['completed', 'cancelled'])
  await expect(childLink).toBeVisible()
  await expect(rows).toHaveCount(1)
  await expect(rows.first().locator('[data-record-title]')).toHaveCSS('text-decoration-line', 'none')
  expect(mutations).toEqual([])
  await tree.getByRole('button', { name: 'Expand subtasks Prepare files · 0/1' }).click()
  await expect(tree.getByRole('button', { name: 'Verify colors' })).toBeVisible()
  const reopen = tree.getByRole('checkbox', { name: 'Reopen task · Verify colors' })
  await expect(reopen).toBeChecked()
  await reopen.click()
  const complete = tree.getByRole('checkbox', { name: 'Complete task · Verify colors' })
  await expect(complete).toBeDisabled()
  await expect(complete).not.toBeChecked()
  await expect(complete).toHaveAttribute('aria-busy', 'true')
  await expect(tree.getByRole('button', { name: 'Collapse subtasks Export artwork · 0/1' })).toBeVisible()
  await expect(rows.nth(2).locator('[data-record-title]')).toHaveCSS('text-decoration-line', 'none')
  reject()
  await expect(page.getByRole('alert')).toContainText('Check predecessor dates and completion.')
  await expect(reopen).toBeChecked()
  await expect(tree.getByRole('button', { name: 'Collapse subtasks Export artwork · 1/1' })).toBeVisible()
  await expect(rows.nth(2).locator('[data-record-title]')).toHaveCSS('text-decoration-line', 'line-through')
  await reopen.click()
  await expect(complete).toBeEnabled()
  await expect(complete).not.toBeChecked()
  await expect(tree.getByRole('button', { name: 'Collapse subtasks Export artwork · 0/1' })).toBeVisible()
  await expect(rows.nth(2).getByText('Open', { exact: true })).toBeVisible()
  await expect(rows.nth(2).locator('[data-record-title]')).toHaveCSS('text-decoration-line', 'none')
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(mutations).toEqual(['apply', 'apply'])
  await expect(page).toHaveURL('/crm/Task/record/' + task)
  await entry.click()
  await entry.fill(child.values.name)
  await entry.press('Enter')
  await expect(subtasks).toHaveText('Subtasks4')
  await expect(main.getByRole('button', { name: child.values.name, exact: true })).toBeVisible()
  const restricted = main.getByRole('checkbox', { name: 'Complete task · Confirm delivery' })
  await expect(restricted).toBeDisabled()
  await expect(restricted.locator(':scope > span')).toHaveCSS('width', '16px')
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/tasks/all')
  await expect(card).toBeHidden()
  await expect(line).toBeInViewport()
  expect(await original.evaluate(node => node.isConnected)).toBe(true)
  expect(views).toBe(1)
})

test('task quick entry and rows share the same width and keep their actions on a narrow screen', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 1650, height: 900 })
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object: 'Task', navigation: true, actions: ['read', 'create'] }],
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, parentTask: relation('parentTask', 'Task') },
  } }))
  const row = { id: task, version: 1, values: { name: 'Send designs', status: 'open' } }
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [row], total: 1 } }))
  await page.goto('/crm/tasks/all')
  const bar = page.locator('[data-shell=filters]')
  const prompt = page.getByRole('textbox', { name: 'Add task' })
  const entry = page.locator('form').filter({ has: prompt })
  const item = page.getByRole('listitem').filter({ hasText: row.values.name })
  await expectListFit(bar, entry, item)
  await page.setViewportSize({ width: 360, height: 760 })
  await prompt.click()
  await expectListFit(bar, entry, item)
  await expect(entry.getByRole('button', { name: 'Add', exact: true })).toBeInViewport({ ratio: 1 })
  await expectEntrySubmit(entry.getByRole('button', { name: 'Add', exact: true }), false)
  await page.keyboard.press('Escape')
  await item.getByRole('button', { name: 'Task actions · Send designs' }).click()
  await page.getByRole('menuitem', { name: 'Add subtask' }).click()
  await expect(page.getByRole('textbox', { name: 'Add subtask' })).toBeFocused()
})

for (const mode of ['light', 'dark']) test('task sections keep completed rows and action focus legible in ' + mode, async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode }
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object: 'Task', navigation: true, actions }],
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, parentTask: relation('parentTask', 'Task'),
      status: { ...schema.fields.status, settings: { options: ['open', 'completed', 'cancelled'] } } },
  } }))
  const rows = [
    { id: task, version: 1, values: { name: 'Print', status: 'open' } },
    { id: previous, version: 1, values: { name: 'Draft', status: 'completed', parentTaskId: task } },
    { id: member, version: 1, values: { name: 'Sketch', status: 'cancelled', parentTaskId: previous } },
  ]
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: rows } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: rows.map(({ id, version }) => ({ id, version, actions })),
  } }))
  await page.goto('/crm/tasks/all')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const menu = button('Task actions · Draft')
  const clear = 'rgba(0, 0, 0, 0)'
  await expect(menu).toHaveCSS('background-color', clear)
  const row = (name: string) => page.getByRole('listitem').filter({ has: button(name) })
  const background = (item: Locator) => item.evaluate(node => getComputedStyle(node).backgroundColor)
  const color = (item: Locator) => item.evaluate(node => getComputedStyle(node).color)
  expect(await background(row('Draft'))).not.toBe(await background(row('Print')))
  expect(await background(row('Sketch'))).toBe(await background(row('Draft')))
  expect(await color(button('Print'))).toBe('oklch(0.623 0.214 259.815)')
  expect(await color(button('Draft'))).toBe(await color(button('Print')))
  await expect(button('Draft')).toHaveCSS('text-decoration-line', 'line-through')
  expect(await color(button('Sketch'))).toBe(await color(button('Draft')))
  const mark = (name: string) => row(name).getByRole('checkbox').locator(':scope > span')
  expect(await background(mark('Draft'))).toBe(await background(mark('Sketch')))
  const printMenu = button('Task actions · Print')
  await button('Print').hover()
  await expect(printMenu).toHaveCSS('opacity', '1')
  await expect(menu).toHaveCSS('opacity', '0')
  const arrow = row('Print').locator('button[aria-expanded] svg').first()
  const left = (item: Locator) => item.evaluate(node => node.getBoundingClientRect().left)
  expect(Math.abs(await left(arrow.locator('path')) - await left(mark('Print')))).toBeLessThanOrEqual(1)
  await menu.hover()
  await expect(menu).toHaveCSS('opacity', '1')
  await expect(menu).not.toHaveCSS('background-color', clear)
  await menu.press('ArrowDown')
  await expect(menu).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('menuitem', { name: 'Reopen task' })).toBeVisible()
  await page.mouse.move(0, 0)
  await page.keyboard.press('Escape')
  await expect(menu).toBeFocused()
  await expect(menu).not.toHaveCSS('box-shadow', 'none')
  await expect(menu).toHaveCSS('background-color', clear)
  await button('View options').click()
  await page.getByRole('menuitem', { name: 'Show flat list' }).click()
  await expect(button('Sketch')).toBeHidden()
  await button('Completed').click()
  await button('Open').click()
  await expect(button('Print')).toBeHidden()
  await expect(button('Draft')).toBeVisible()
  await expect(button('Sketch')).toBeVisible()
})

test('the task list ignores a saved related field without requesting it on reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object: 'Task', navigation: true, actions: ['read'] }],
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await columnWorkspace(page, {}, { 'recordViews.Task': { tabs: { list: {
    listFields: { top: ['list.name'], bottom: [] },
  } } } })
  await page.route('**/api/web/tasks/query', route => {
    const body = route.request().postDataJSON()
    expect(body.relatedFields ?? []).toEqual([])
    expect(body.fields).not.toContain('list.name')
    return route.fulfill({ json: { items: [{ id: task, version: 1, values: { name: 'Send designs', status: 'open' } }] } })
  })
  await page.goto('/crm/tasks/all')
  await expect(page.getByText('Send designs')).toBeVisible()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  await expect(page.getByRole('dialog', { name: 'Configure' })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Top row' })).toHaveCount(0)
  await page.reload()
  await expect(page.getByText('Send designs')).toBeVisible()
})

test('task groups keep independent branches and counts across offsets and hide out-of-scope choices', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  const category = { ...field('category', 'enum'), settings: { label: 'Category', options: ['Production', 'Review'] } }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, parentTask: relation('parentTask', 'Task'), category,
      other: { ...field('other', 'enum'), settings: { label: 'Another list', options: ['Internal'] } } },
    taskFieldScopes: { other: 'list:' + list },
  } }))
  await columnWorkspace(page, {}, { 'recordViews.Task': { tabs: { list: {
    listFields: { badge: null, endBadge: 'status', top: ['outcome'], bottom: [] },
  } } } })
  const rows = Array.from({ length: 54 }, (_, i) => ({
    id: String(i).padStart(8, '0') + task.slice(8), version: 1, values: {
      name: 'Track ' + i, outcome: 'Proof', status: 'open', category: i < 3 || i > 49 ? 'Production' : 'Review',
      parentTaskId: [1, 3, 50].includes(i) ? '00000000' + task.slice(8) : null,
    },
  }))
  await page.route('**/api/web/tasks/query', route => {
    const { offset, limit, fields } = route.request().postDataJSON()
    const items = rows.slice(offset, offset + limit).map(row => fields.includes('category') ? row :
      { ...row, values: { ...row.values, category: undefined } })
    return route.fulfill({ json: { items, ...!offset && { nextOffset: limit, unseen: [rows[1].id] } } })
  })
  await page.goto('/crm/tasks/all')
  const panel = page.getByRole('tabpanel', { name: 'List' })
  await expect(panel.getByRole('listitem')).toHaveCount(50)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const dialog = page.getByRole('dialog', { name: 'Configure' })
  await dialog.getByRole('combobox', { name: 'Group by' }).click()
  await expect(page.getByRole('option', { name: 'Another list' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Category' }).click()
  await dialog.getByRole('button', { name: 'Apply' }).click()
  const group = panel.getByRole('region', { name: 'Production' })
  const other = panel.getByRole('region', { name: 'Review' })
  await expect(other.getByRole('listitem').first()).toHaveAttribute('aria-level', '1')
  await expect(group.getByRole('listitem').nth(1)).toHaveAttribute('aria-level', '2')
  await group.getByRole('button', { name: 'Collapse subtasks Track 0 · 0/1' }).click()
  await group.getByRole('button', { name: 'Production 3' }).click()
  await other.getByRole('listitem').last().scrollIntoViewIfNeeded()
  await expect(group.getByRole('button', { name: 'Production 7', expanded: false })).toBeVisible()
  await expect(group).toHaveCount(1)
  await group.getByRole('button', { name: 'Production 7' }).click()
  await expect(group.getByRole('listitem')).toHaveCount(5)
  await group.getByRole('button', { name: 'Expand subtasks Track 0 · 0/2' }).click()
  await expect(group.getByRole('listitem')).toHaveCount(7)
  const titleX = async (name: string) => (await group.getByRole('button', { name, exact: true }).boundingBox())!.x
  expect(await titleX('Track 1') - await titleX('Track 0')).toBe(14)
  const nested = group.getByRole('listitem').nth(1)
  await expect(nested.getByText('New assignment')).toBeVisible()
  await expect(nested.getByText(/Proof|Open/)).toHaveCount(0)
  const parentBox = (await group.getByRole('listitem').first().boundingBox())!
  const childBox = (await nested.boundingBox())!
  expect(childBox.x - parentBox.x).toBe(14)
  expect(childBox.x + childBox.width).toBe(parentBox.x + parentBox.width)
  await expect(group.getByRole('listitem').nth(2)).toHaveAttribute('data-parent', rows[0].id)
  await expect(group.getByRole('listitem').nth(2)).not.toHaveAttribute('tabindex')
  await page.setViewportSize({ width: 390, height: 820 })
  expect(await titleX('Track 1') - await titleX('Track 0')).toBe(8)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Show flat list' }).click()
  await expect(group.getByRole('listitem').nth(2)).not.toHaveAttribute('aria-level')
  await page.reload()
  await expect(group.getByRole('button', { name: 'Production 3 Loaded rows only' })).toBeVisible()
  await expect(group.getByRole('listitem').nth(1)).not.toHaveAttribute('aria-level')
})

test('nested tasks ignore legacy list thumbnails while the board uses the authorized cover', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await columnWorkspace(page, {}, { 'recordViews.Task': { tabs: { list: {
    listFields: { image: 'cover', top: [], bottom: [] },
  } } } })
  const photo = { ...field('photo', 'image'), settings: { mode: 'cover' } }
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] }],
  } }))
  const model = { ...schema, fields: { ...schema.fields, photo, parentTask: relation('parentTask', 'Task') } }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: model }))
  await page.route('**/api/web/records/Task/layouts/compact', route => route.fulfill({ json: {
    schema: model, layout: { revision: 'r', version: 1, fields: ['photo'], content: [{ title: '', groups: [
      { title: '', widget: 'fields', style: 'tile', labelWidth: 160, width: 'full', rows: [['photo']] },
    ] }] },
  } }))
  const images: string[] = []
  await page.route('**/api/web/attachments/*', route => {
    images.push(route.request().url().split('/').at(-1)!)
    return route.fulfill({ contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') })
  })
  const query = '**/api/web/tasks/query'
  await page.route(query, route => {
    const body = route.request().postDataJSON()
    const cover = (id: string) => body.includeCover ? { id, width: 1, height: 1 } : undefined
    return route.fulfill({ json: { items: [
      { id: task, version: 1, values: { name: 'Print', status: 'open' }, cover: cover(member) },
      { id: previous, version: 1, values: { name: 'Review', parentTaskId: task, status: 'open' },
        ruleStates: { photo: { visible: false }, status: { visible: false } }, cover: cover(folder) },
      { id: list, version: 1, values: { name: 'Ship' } },
    ] } })
  })
  await page.goto('/crm/tasks/all')
  const rows = page.locator('li[data-record]')
  await expect(rows).toHaveCount(3)
  await expect(rows.locator('img')).toHaveCount(0)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const dialog = page.getByRole('dialog', { name: 'Configure' })
  await expect(dialog.getByRole('combobox', { name: 'Row image' })).toHaveCount(0)
  await page.reload()
  await expect(rows).toHaveCount(3)
  await expect(rows.locator('img')).toHaveCount(0)
  expect(images).toEqual([])
  await expect(rows.first().getByRole('checkbox')).toBeDisabled()
  await expect(rows.nth(1)).toHaveAttribute('aria-level', '2')
  await expect(rows.nth(1).getByRole('checkbox')).toHaveCount(0)
  await expect(rows.nth(1).locator('img')).toHaveCount(0)
  for (const [index, title] of ['Review', 'Ship'].entries()) {
    const row = rows.nth(index + 1)
    const button = row.getByRole('button', { name: title, exact: true })
    expect((await button.boundingBox())!.x - (await row.boundingBox())!.x).toBe(7)
  }
  await page.setViewportSize({ width: 375, height: 800 })
  await expect(rows.nth(1)).toBeInViewport({ ratio: 1 })
  await rows.first().getByRole('button', { expanded: true }).click()
  await expect(rows).toHaveCount(2)
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const cards = page.getByRole('article')
  await cards.filter({ hasText: 'Print' }).scrollIntoViewIfNeeded()
  await expect(cards.filter({ hasText: 'Print' }).locator('img')).toBeVisible()
  await expect(cards.filter({ hasText: 'Review' })).toBeVisible()
  await expect(cards.filter({ hasText: 'Review' }).locator('img')).toHaveCount(0)
  expect(new Set(images)).toEqual(new Set([member]))
})

test('status transitions use only the factory Task override and preserve unrelated fields', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const revision = 'a'.repeat(64)
  const candidate = 'b'.repeat(64)
  const settings = { taskFieldScopes: { brief: 'inbox' } }
  const fields = { brief: { type: 'short_text' } }
  const item = { key: 'Task', open: true, instance: false, addFields: true, addRelations: true,
    overrideSource: { fields, settings }, properties: [{ path: '/settings/kanbanColumns', editable: true }] }
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision, items: [{ object: 'Task', navigation: true, actions }],
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, revision,
    kanban: { manage: true, transitions: true, entryRequired: true, entryConditions: false, exitConditions: false } } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/metadata', route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ json: { revision, objects: [item], relationTargets: [], fieldTypes: [] } })
  })
  let rules = true
  await page.route('**/api/web/admin/metadata/preview', route => {
    expect(route.request().postDataJSON()).toEqual({ revision, objects: {
      Task: { fields, settings: { ...settings, kanbanColumns: [{ field: 'status', key: 'open', ...rules ? { required: ['name'] } : { disabledTargets: ['completed'] } }] } },
    } })
    return route.fulfill({ json: { revision, candidate, objects: [item] } })
  })
  await page.goto('/crm/tasks/inbox')
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  await page.getByRole('button', { name: /Column settings · open/i }).click()
  await page.getByRole('menuitem', { name: 'Column settings' }).click()
  const settingsDialog = page.getByRole('dialog', { name: 'Column settings' })
  await expect(settingsDialog.getByRole('textbox', { name: 'Column name' })).toHaveCount(0)
  await settingsDialog.getByRole('combobox', { name: 'Required on entry' }).click()
  await page.getByRole('option', { name: /^name$/i }).click()
  await page.keyboard.press('Escape')
  await settingsDialog.getByRole('button', { name: 'Preview' }).click()
  await expect(settingsDialog.getByRole('button', { name: 'Publish' })).toBeVisible()
  await settingsDialog.getByRole('button', { name: 'Cancel' }).click()
  rules = false
  await page.getByRole('button', { name: /Column settings · open/i }).click()
  await page.getByRole('menuitem', { name: 'Allowed transitions' }).hover()
  await page.getByRole('menuitemcheckbox', { name: /completed/i }).click()
  const dialog = page.getByRole('dialog', { name: 'Allowed transitions' })
  await page.keyboard.press('Escape')
  await dialog.getByRole('button', { name: 'Preview' }).click()
  await expect(dialog.getByRole('button', { name: 'Publish' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
})

test('task board scope follows the board display across reloads without changing the source', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { locale: 'ru' }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: [{ object: 'Task', navigation: true, actions }] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/presentation/kanban', route => route.fulfill({ json: {
    scope: { revision: 'r', acl: 1, cursor: 1, objects: ['Task'] }, boardVersion: 1,
    columns: route.request().postDataJSON().columns.map(() => ({ items: [], total: 0 })),
  } }))
  let stored: { id: string; version: number; scope: string } | undefined
  await page.route('**/api/web/records/Task/views**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items: stored ? [stored] : [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: true,
    } })
    expect(req.method()).toBe(stored ? 'PUT' : 'POST')
    const body = req.postDataJSON()
    expect(body).toMatchObject({ taskBoard: 'task:boards:all', display: { mode: 'board' } })
    if (stored) {
      expect(body.version).toBe(stored.version)
      expect(req.url()).toContain('/views/' + stored.id)
    }
    stored = { ...body, id: previous, version: (stored?.version ?? 0) + 1, editable: true }
    return route.fulfill({ status: body.version ? 200 : 201, json: stored })
  })
  await page.goto('/crm/tasks/all')
  const tab = page.getByRole('tab', { name: 'Доски', exact: true })
  const menu = page.getByRole('button', { name: 'Настройки представления', exact: true })
  for (const shared of [false, true]) {
    await tab.click()
    await menu.click()
    const item = page.getByRole('menuitemcheckbox', { name: 'Общая', exact: true })
    await expect(item).toHaveAttribute('aria-checked', String(shared), { timeout: 5000 })
    await expect(item.locator('svg')).toHaveCount(shared ? 1 : 0)
    await item.click()
    await expect.poll(() => stored?.scope).toBe(shared ? 'personal' : 'shared')
    await page.reload()
  }
})

test('the manual status board preserves its anchor through a late result request and a conflicting drop', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const row = { id: task, version: 3, values: { name: 'Print', status: 'open' } }
  const anchor = { id: previous, version: 1, values: { name: 'Export', status: 'completed' } }
  const values = { 'recordViews.Task': { tabs: { board: { boardOrder: 'manual' } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values }, personal: { revision: 1, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: [{ object: 'Task', navigation: true, actions }] } }))
  const status = { ...schema.fields.status, attributes: [{ ...field('status').attributes[0], operators: ['isNull', 'eq'] }] }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: { ...schema.fields, status } } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }, { id: previous, version: 1, actions: ['read'] }],
  } }))
  let boardVersion = 5
  await page.route('**/api/web/presentation/kanban', route => {
    const columns = route.request().postDataJSON().columns.map(({ value }: { value: string }) => {
      const items = [anchor, row].filter(item => item.values.status === value)
      return { items, total: items.length }
    })
    return route.fulfill({ json: { scope: { revision: 'r', acl: 1, cursor: 1, objects: ['Task'] }, columns, boardVersion } })
  })
  const commands: string[] = []
  const result = 'Printed'
  let resume!: () => void
  const slow = new Promise<void>(resolve => { resume = resolve })
  await page.route('**/api/web/tasks/preview', async route => {
    commands.push('preview')
    const [change] = route.request().postDataJSON().changes
    expect(change).toMatchObject({ id: task, version: 3, values: { status: 'completed' } })
    if (!change.values.outcome) {
      await slow
      return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [{ code: 'task_outcome' }] } })
    }
    expect(change.values.outcome).toBe(result)
    return route.fulfill({ json: { items: [{ ...row, version: 4, values: { ...row.values, ...change.values } }] } })
  })
  await page.route('**/api/web/presentation/kanban/move', route => {
    commands.push('move')
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    expect(route.request().postDataJSON()).toEqual({ object: 'Task', id: task, version: 3, groupBy: 'status',
      value: 'completed', taskOutcome: result, position: { boardVersion, after: previous } })
    if (boardVersion++ === 5) return route.fulfill({ status: 409, json: { error: 'record_version_conflict' } })
    row.version++
    Object.assign(row.values, { status: 'completed', outcome: result })
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/tasks/all')
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const source = page.locator('[data-column]').first()
  const target = page.locator('[data-column]').last()
  const drop = () => source.getByRole('button', { name: 'Print' }).dragTo(target.locator('[data-items]'), { steps: 20 })
  const apply = page.getByRole('dialog').getByRole('button', { name: 'Apply changes' })
  const outcome = page.getByRole('dialog').getByRole('textbox', { name: 'Result' })
  await expect(source.locator('[data-record]')).toHaveAttribute('tabindex', '0')
  await expect(target.getByRole('group', { name: /Move.*Export/ })).toHaveCount(0)
  await drop()
  await expect.poll(() => commands).toEqual(['preview'])
  await expect(source).not.toContainText('Print')
  await expect(target).toContainText('Print')
  resume()
  await outcome.fill(result)
  await apply.click()
  await expect(page.getByRole('alert')).toContainText('The data has changed')
  await expect(source).toContainText('Print')
  expect(commands).toEqual(['preview', 'preview', 'move'])
  await drop()
  await expect(outcome).toHaveValue('')
  await outcome.fill(result)
  await apply.click()
  await expect(target.locator('[data-record]').last()).toContainText('Print')
  await expect(source).not.toContainText('Print')
  await expect.poll(() => commands).toEqual(['preview', 'preview', 'move', 'preview', 'preview', 'move'])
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
    expect(body.values.taskViews).toBeUndefined()
    if (state.personal.revision === 1) expect(body.values['recordViews.Task'].tabs['task:boards:all']).toEqual({ boardOrder: 'automatic' })
    if (state.personal.revision === 2) expect(body.values['recordViews.Task'].tabs['task:boards:all']).toMatchObject({
      groupBy: 'status', laneOrder: ['completed', 'open'],
    })
    state.personal = { revision: state.personal.revision + 1, values: body.values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [{ object: 'Task', navigation: true, actions }] } }))
  const status = { ...schema.fields.status, attributes: [{ ...field('status').attributes[0], operators: ['isNull', 'eq'] }] }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: { ...schema.fields, status } } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: record.version, actions }],
  } }))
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
  const board = page.getByRole('tab', { name: 'Boards', exact: true })
  await expect(page.getByRole('tab')).toHaveText(['List', 'By assignee', 'Week', 'Boards'])
  const bar = page.locator('[data-shell=views]')
  await expect(bar).toHaveCSS('border-bottom-width', '0px')
  await expect(bar.locator('[data-tab-pill]')).toBeVisible()
  await expect(bar.getByRole('button', { name: 'Add tab' })).toHaveCount(0)
  const options = bar.getByRole('button', { name: 'View options' })
  await expect(options.locator('.tabler-icon-dots-vertical')).toBeVisible()
  await options.click()
  await expect(page.getByRole('menuitem', { name: 'Add', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await board.click()
  await expect(board).toHaveAttribute('aria-selected', 'true')
  await expect(bar.locator('.tabler-icon-dots-vertical')).toHaveCount(1)
  await expect(page.locator('[data-column]')).toHaveCount(2)
  await expect(page.locator('[data-column] [data-lane-color]')).toHaveCount(2)
  await expect(page.locator('[data-column]').getByRole('textbox', { name: 'Add task' })).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Send designs' })).toBeVisible()
  expect(order).toBe('manual')
  await options.click()
  await expect(page.getByRole('menuitem', { name: 'Show flat list' })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'Remove', exact: true })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const dialog = page.getByRole('dialog', { name: 'Configure' })
  await dialog.getByRole('combobox', { name: 'Card order' }).click()
  await page.getByRole('option', { name: /Automatic/ }).click()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(() => state.personal.revision).toBe(2)
  await expect.poll(() => order).toBe('automatic')
  const columns = page.locator('[data-column]')
  await columns.first().locator('[data-board-handle]').dragTo(columns.last(), { steps: 15, targetPosition: { x: 220, y: 25 } })
  await expect(columns.first()).toHaveAttribute('aria-label', 'Completed')
  await expect.poll(() => state.personal.revision).toBe(3)
  await expect(columns.first().getByRole('button', { name: 'Column color · Completed' })).toHaveCount(0)
  await expect(columns.first().locator('[data-lane-color]')).toHaveAttribute('style', /--color-emerald-500/)
  await expect(columns.first().getByRole('button', { name: 'Column settings · Completed' })).toHaveCount(0)
  await expect(page.locator('[data-column][data-dnd-dragging]')).toHaveCount(0)
  await columns.first().locator('[data-board-handle]').press('Shift+ArrowRight')
  await expect.poll(() => state.personal.revision).toBe(4)
  await expect(columns.last()).toHaveAttribute('aria-label', 'Completed')
})

async function openQuickBoard(page: Page) {
  await page.setViewportSize({ width: 870, height: 640 })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: [{ object: 'Task', navigation: false, serviceOnly: true, actions: ['read', 'create'] }],
  } }))
  const schedule = { start: 'start', end: 'end', duration: 'duration', allDay: 'allDay', deadline: 'deadline' }
  const priority = { ...field('priority', 'enum'), settings: { options: [
    { key: 'normal', label: 'Normal' }, { key: 'high', label: 'High' },
  ] } }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, schedule, fields: { ...schema.fields, priority, start: field('start', 'datetime'), end: field('end', 'datetime'),
      allDay: field('allDay', 'boolean'), deadline: field('deadline', 'datetime'), duration: field('duration', 'integer') },
  } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/tasks/inbox')
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const lane = page.getByRole('region', { name: 'Open', exact: true })
  const form = lane.locator('header form')
  const title = form.getByRole('textbox', { name: 'Add task' })
  const submit = form.getByRole('button', { name: 'Add', exact: true })
  const dates = form.getByRole('button', { name: 'Dates and reminders' })
  await expect(title).toBeVisible()
  return { lane, form, title, submit, dates }
}

for (const mode of ['light', 'dark']) test('quick task popups stay above the board in ' + mode, async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode }
  const { lane, form, title, submit, dates } = await openQuickBoard(page)
  // Equivalent theme colors can serialize as rgb, oklch or achromatic oklch.
  const background = (element: Locator) => element.evaluate(node => {
    const context = document.createElement('canvas').getContext('2d')!
    context.fillStyle = getComputedStyle(node).backgroundColor
    context.fillRect(0, 0, 1, 1)
    return [...context.getImageData(0, 0, 1, 1).data].join(',')
  })
  const neutral = await background(lane)
  await expect.poll(() => background(form)).toBe(neutral)
  await title.focus()
  await expect(submit).toBeDisabled()
  await form.getByRole('combobox', { name: 'Priority' }).click()
  const menu = page.getByRole('listbox')
  await expect(menu.getByRole('option', { name: 'High' })).toBeInViewport()
  const surface = await background(menu)
  expect(surface).not.toBe(neutral)
  await expect.poll(() => background(form)).toBe(surface)
  await page.keyboard.press('Escape')
  await dates.click()
  const dialog = page.getByRole('dialog', { name: 'Dates and reminders' })
  await expect.poll(() => background(dialog)).toBe(surface)
  // The right side extends beyond this column, over the next drag handle and cards.
  await expect.poll(() => dialog.evaluate(node => {
    const { top, right } = node.getBoundingClientRect()
    return node.contains(document.elementFromPoint(right - 10, top + 10))
  })).toBe(true)
  await dialog.getByRole('checkbox', { name: 'All day' }).click()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(submit).toBeVisible()
  await title.press('Shift+ArrowRight')
  await expect(page.locator('[data-column]').first()).toHaveAttribute('aria-label', 'Open')
  await expect(page.locator('[data-column][data-dnd-dragging]')).toHaveCount(0)
  await title.press('Escape')
  await expect(submit).toHaveCount(0)
  await expect.poll(() => background(form)).toBe(neutral)
})

test('quick task entry follows the creation choices for each grouping', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await columnWorkspace(page, {}, { 'recordViews.Task': { tabs: {
    board: { groupBy: 'status', createInOptions: ['open'] },
    'task:assignee:inbox': { groupBy: 'assignee', createInOptions: [member] },
  } } })
  await openQuickBoard(page)
  const entry = (name: string) => page.getByRole('region', { name, exact: true }).getByRole('textbox', { name: 'Add task' })
  await expect(entry('Completed')).toHaveCount(0)
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [
    { id: task, version: 1, values: { name: 'Proofread', assigneeId: member, assigneeName: 'Alex' } },
  ] } }))
  await page.getByRole('tab', { name: 'By assignee' }).click()
  await expect(entry('Alex')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Unassigned' })).toBeVisible()
  await expect(entry('Unassigned')).toHaveCount(0)
})

for (const compact of [false, true]) test(`quick entry opens downward before its disabled controls spread, and respects reduced motion in the ${compact ? 'board' : 'list'}`, async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { kanbanColumnWidth: 240 }
  const { lane } = await openQuickBoard(page)
  if (!compact) await page.getByRole('tab', { name: 'List', exact: true }).click()
  const header = compact ? lane.locator('header') : page.locator('[data-quick-entry]')
  const title = header.getByRole('textbox', { name: 'Add task' })
  const submit = header.getByRole('button', { name: 'Add', exact: true })
  async function reveal() {
    return header.evaluate(async header => {
      const collapsed = header.getBoundingClientRect().height
      header.querySelector<HTMLInputElement>('form input')!.focus()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const add = header.querySelector<HTMLButtonElement>('button[type="submit"]')!
      const dates = header.querySelector<HTMLButtonElement>('[data-card-schedule]')!
      const priority = header.querySelector<HTMLButtonElement>('[data-entry-actions] [role=combobox]')
      const animations = header.getAnimations({ subtree: true })
      const center = (node: Element) => {
        const rect = node.getBoundingClientRect()
        return rect.left + rect.width / 2
      }
      // Inspect the rendered frames without depending on the machine's frame rate.
      function at(time: number) {
        for (const animation of animations) animation.currentTime = time
        return { height: header.getBoundingClientRect().height, distance: center(add) - center(dates),
          priorityDistance: priority ? center(add) - center(priority) : 0, disabled: add.disabled, opacity: getComputedStyle(add).opacity }
      }
      return { collapsed, first: at(0), opening: at(60), spread: at(200), end: at(400) }
    })
  }
  const motion = await reveal()
  await expect(title).toBeFocused()
  await expect(title.locator('..')).toHaveCSS('outline-style', 'none')
  await expect(title.locator('xpath=ancestor::form')).not.toHaveCSS('box-shadow', 'none')
  await expect(header.getByRole('button', { name: 'More task settings' })).toHaveCount(0)
  expect(motion.first.height).toBe(motion.collapsed)
  expect(motion.opening.height).toBeGreaterThan(motion.collapsed)
  expect(motion.opening.height).toBeLessThan(motion.end.height)
  expect(Math.abs(motion.opening.distance)).toBeLessThan(1)
  await expect(submit.locator('.tabler-icon-arrow-down')).toBeVisible()
  await expect(submit).toHaveText('')
  if (compact) {
    expect(Math.abs(motion.opening.priorityDistance)).toBeLessThan(1)
    expect(motion.end.priorityDistance).toBeGreaterThan(1)
    expect(motion.end.priorityDistance).toBeLessThan(motion.end.distance)
    const priority = (await header.getByRole('combobox', { name: 'Priority' }).boundingBox())!
    const arrow = (await submit.boundingBox())!
    const dates = (await header.locator('[data-card-schedule]').boundingBox())!
    expect([priority.height, arrow.height, dates.height]).toEqual([32, 32, 32])
    expect(Math.abs(priority.y + priority.height / 2 - arrow.y - arrow.height / 2)).toBeLessThan(1)
    expect(Math.abs(priority.y + priority.height / 2 - dates.y - dates.height / 2)).toBeLessThan(1)
  }
  expect(motion.spread.height).toBe(motion.end.height)
  expect(motion.spread.distance).toBeGreaterThan(1)
  expect(motion.spread.distance).toBeLessThan(motion.end.distance)
  for (const frame of [motion.first, motion.opening, motion.spread, motion.end]) {
    expect(frame).toMatchObject({ disabled: true, opacity: '0.5' })
  }
  await title.press('Escape')
  await title.focus()
  await title.press('Escape')
  await expect(submit).toHaveCount(0)
  await expect.poll(() => header.evaluate(node => node.getBoundingClientRect().height)).toBe(motion.collapsed)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const instant = await reveal()
  expect(instant.first).toEqual(motion.end)
  expect(instant.end).toEqual(motion.end)
})

test('a quick task cancels a blank draft and retains a rejected schedule for a single retry', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await columnWorkspace(page, { timeZone: 'Europe/Berlin' })
  await page.clock.setFixedTime(new Date('2026-03-28T12:00:00Z'))
  const { form, title, submit, lane } = await openQuickBoard(page)
  const records: RecordRow[] = []
  let saves = 0
  let revision = 1
  let values: RecordRow['values'] = {}
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: records } }))
  await page.route('**/api/web/records/Task/drafts**', route => {
    const request = route.request()
    if (request.method() === 'DELETE') return route.fulfill({ status: 204 })
    if (request.url().endsWith('/save')) {
      expect(request.postDataJSON()).toEqual({ revision })
      if (++saves === 1) return route.fulfill({ status: 403 })
      const record = { id: task, version: 1, values }
      records.push(record)
      return route.fulfill({ status: 201, json: record })
    }
    if (request.method() === 'PATCH') {
      expect(request.postDataJSON().revision).toBe(revision)
      revision++
      values = request.postDataJSON().values
    }
    return route.fulfill({ json: { id: task, revision, values } })
  })
  await title.fill('   ')
  await expectEntrySubmit(submit, false)
  for (const name of ['Dates and reminders', 'Today', 'Tomorrow', 'Next week']) {
    await expect(form.getByRole('button', { name, exact: true })).toHaveCSS('height', '32px')
  }
  await title.press('Enter')
  const discarded = page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().includes('/Task/drafts/'))
  await title.press('Escape')
  expect((await discarded).status()).toBe(204)
  await expect(title).toHaveValue('')
  expect(saves).toBe(0)
  await title.fill('  Check print  ')
  await expectEntrySubmit(submit, true)
  await form.getByRole('combobox', { name: 'Priority' }).click()
  await page.getByRole('option', { name: 'High' }).click()
  await form.getByRole('button', { name: 'Tomorrow' }).click()
  // A second submit in the same turn must not race the first draft revision.
  await form.evaluate(node => {
    const form = node as HTMLFormElement
    form.requestSubmit()
    form.requestSubmit()
  })
  await expect(form.getByRole('alert')).toBeVisible()
  await expect(title).toHaveValue('Check print')
  await expect(form.getByRole('combobox', { name: 'Priority' })).toContainText('High')
  await expect(form.getByRole('button', { name: 'Dates and reminders' })).toContainText('03/29/2026')
  expect(saves).toBe(1)
  await submit.click()
  await expect(title).toHaveValue('')
  await expect(lane.getByRole('button', { name: 'Check print', exact: true })).toBeVisible()
  expect(saves).toBe(2)
  expect(records).toEqual([{ id: task, version: 1, values: {
    name: 'Check print', status: 'open', priority: 'high', allDay: true,
    start: '2026-03-28T23:00:00Z', end: '2026-03-29T22:00:00Z', duration: 82800,
  } }])
})

test('Enter in quick task dates keeps an independent deadline and a precise duration until the title submits', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await columnWorkspace(page, { timeZone: 'UTC' })
  await page.clock.setFixedTime(new Date('2026-03-01T12:00:00Z'))
  const { form, title, dates } = await openQuickBoard(page)
  const saved: RecordRow['values'][] = []
  let values: RecordRow['values'] = {}
  await page.route('**/api/web/records/Task/drafts**', route => {
    const request = route.request()
    if (request.url().endsWith('/save')) {
      saved.push(values)
      return route.fulfill({ status: 201, json: { id: task, version: 1, values } })
    }
    if (request.method() === 'PATCH') values = request.postDataJSON().values
    return route.fulfill({ json: { id: task, revision: request.method() === 'PATCH' ? 2 : 1, values } })
  })
  await title.fill('Record')
  await form.getByRole('button', { name: 'Next week' }).click()
  await dates.click()
  const dialog = page.getByRole('dialog', { name: 'Dates and reminders' })
  await dialog.getByRole('checkbox', { name: 'All day' }).uncheck()
  await dialog.getByRole('textbox', { name: 'Duration', exact: true }).fill('00:01:30:15')
  const deadline = dialog.getByRole('textbox', { name: 'Deadline' })
  await deadline.fill('03/04/2026, 18:00')
  await deadline.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect(dates).toContainText('09:00–10:30:15')
  expect(saved).toEqual([])
  await title.press('Enter')
  await expect(title).toHaveValue('')
  expect(saved).toEqual([{
    name: 'Record', status: 'open', allDay: false, start: '2026-03-02T09:00:00Z',
    end: '2026-03-02T10:30:15Z', duration: 5415, deadline: '2026-03-04T18:00:00Z',
  }])
})

test('one schedule replaces saved date fields in the task list and summary board', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const schedule = { start: 'start', end: 'end', duration: 'duration', allDay: 'allDay', deadline: 'deadline' }
  const parts = Object.fromEntries(Object.values(schedule).map(key => {
    const kind = key === 'duration' ? 'integer' : key === 'allDay' ? 'boolean' : 'datetime'
    return [key, { ...field(key, kind), componentOnly: true, settings: { label: 'Part ' + key },
      attributes: [{ key, role: 'value', kind, sortable: true }] }]
  }))
  const tabs = { list: { listFields: { top: ['start', 'end'], bottom: ['deadline', 'duration'] } },
    'task:boards:all': { groupBy: 'start', extra: ['start', 'deadline'] } }
  const state = { workspace: { revision: 1, formatVersion: 1, values: {} }, canManage: false, personal: { revision: 1,
    values: { taskViews: { all: ['board'] }, 'recordViews.Task': { tabs } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: [{ object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] }],
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, schedule, fields: { ...schema.fields, ...parts },
  } }))
  const projections: string[][] = []
  await page.route('**/api/web/tasks/query', route => {
    const { fields } = route.request().postDataJSON()
    projections.push(fields)
    return route.fulfill({ json: { items: [{ id: task, version: 1, values: { name: 'Proofread', status: 'open',
      start: '2026-04-06T10:00:00Z', end: '2026-04-06T11:00:00Z', duration: 3600, allDay: false,
    } }] } })
  })
  const options = page.getByRole('button', { name: 'View options' })
  const popup = page.locator('[data-visible-fields]')
  const selected = popup.getByRole('button', { name: 'Schedule', pressed: true })
  await page.goto('/crm/tasks/all')
  const item = page.getByRole('listitem').filter({ hasText: 'Proofread' })
  await expect(item).toContainText('04/06/2026')
  await expect(item.getByText(/04\/06\/2026/)).toHaveCount(1)
  await options.click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  await expect(page.getByRole('group', { name: 'Top row' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const lane = page.locator('[data-column][aria-label="Monday"]')
  await expect(lane).toContainText('Proofread')
  await expect(lane).toContainText('04/06/2026')
  await options.click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await expect(selected).toBeVisible()
  await expect(popup.getByRole('button', { name: /^Part / })).toHaveCount(0)
  expect(projections.length).toBeGreaterThanOrEqual(2)
  for (const fields of projections) {
    expect(fields).toEqual(expect.arrayContaining(Object.values(schedule)))
    expect(fields).not.toContain('schedule')
    expect(new Set(fields).size).toBe(fields.length)
  }
})

const summaryScopes = { all: 'All tasks', inbox: 'Inbox', mine: 'My tasks', unassigned: 'Unassigned', today: 'Today', week: 'Week', overdue: 'Overdue' }
for (const group of ['grouping', 'defaults']) test('summary boards group tasks independently without loading or changing actual boards · ' + group, async ({ page, iam }) => {
  iam.state = 'authenticated'
  const scopes = Object.keys(summaryScopes)
  const taskViews = Object.fromEntries(scopes.map(scope => [scope, ['board']]))
  const state = { workspace: { revision: 1, formatVersion: 1, values: {} }, personal: { revision: 1, values: { taskViews } }, canManage: false }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  const preferences = new Map<string, string>()
  await page.route('**/api/web/workspace/preferences', route => {
    const values = route.request().postDataJSON().values
    for (const scope of scopes) preferences.set(scope, values['recordViews.Task'].tabs['task:boards:' + scope]?.groupBy)
    state.personal = { revision: state.personal.revision + 1, values }
    return route.fulfill({ json: state })
  })
  const violations: string[] = []
  await page.route(/\/api\/web\/(records\/Task(Board|Stage)|tasks\/(preview|apply))/, route => {
    violations.push(route.request().url())
    return route.fulfill({ status: 400 })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskBoard', 'TaskStage'].map(object => ({
      object, navigation: false, serviceOnly: true, actions: object === 'Task' ? ['read'] : actions,
    })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: {
    ...schema.fields, board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage'),
    start: field('start', 'datetime'), deadline: field('deadline', 'datetime'),
  } } }))
  await page.route('**/api/web/tasks/query', route => {
    const { scope, boardId, fields } = route.request().postDataJSON()
    expect(scopes).toContain(scope)
    expect(boardId).toBeUndefined()
    const own = scope === 'mine'
    const unassigned = scope === 'unassigned'
    const dates = fields.includes('start') && fields.includes('deadline')
    return route.fulfill({ json: { items: [
      { id: task, version: 1, values: { name: 'Proofread', status: 'open',
        ...dates && { start: '2026-04-06', deadline: '2026-04-09' },
        ...fields.includes('assignee') && (unassigned ? { assigneeId: null } : { assigneeId: member, assigneeName: 'Alex' }) } },
      { id: previous, version: 1, values: { name: 'Format', status: 'open',
        ...fields.includes('assignee') && (own ? { assigneeId: member, assigneeName: 'Alex' } : { assigneeId: null }) } },
    ] } })
  })
  const grouping = page.getByRole('combobox', { name: 'Group by' })
  const configure = async () => {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Configure' }).click()
  }
  const close = () => page.getByRole('dialog', { name: 'Configure' }).getByRole('button', { name: 'Close', exact: true }).click()
  const board = page.getByRole('tab', { name: 'Boards', exact: true })
  const column = (name: string) => page.locator('[data-column][aria-label="' + name + '"]')
  await page.goto('/crm/tasks/all')
  const menu = page.locator('[data-shell=menu]')
  for (const [scope, label] of Object.entries(summaryScopes)) {
    const customize = ['all', 'inbox', 'overdue'].includes(scope)
    if (customize !== (group === 'grouping')) continue
    if (scope !== 'all') {
      await menu.getByRole('button', { name: label, exact: true }).click()
      await expect(page).toHaveURL('/crm/tasks/' + scope)
    }
    await board.click()
    await configure()
    await expect(grouping).toHaveText('State')
    await close()
    await expect(page.getByRole('button', { name: 'New board' })).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: 'Board', exact: true })).toHaveCount(0)
    await expect(column('Open')).toContainText('Proofread')
    if (scope === 'all') {
      await configure()
      await grouping.click()
      await page.getByRole('option', { name: 'Day of week' }).click()
      await close()
      await expect(page.locator('[data-column]')).toHaveCount(8)
      await expect(column('Monday')).toContainText('Proofread')
      await expect(column('No date')).toContainText('Format')
      await expect.poll(() => preferences.get(scope)).toBe('start')
    }
    if (scope === 'inbox' || scope === 'overdue') {
      await configure()
      await grouping.click()
      await page.getByRole('option', { name: 'Assignee' }).click()
      await close()
      await expect(column('Alex')).toContainText('Proofread')
      await expect(column('Unassigned')).toContainText('Format')
      await expect.poll(() => preferences.get(scope)).toBe('assignee')
    }
  }
  if (group === 'grouping') {
    await page.goto('/crm/tasks/all')
    await board.click()
    await configure()
    await expect(grouping).toHaveText('Day of week')
    await close()
    await expect(column('Monday')).toContainText('Proofread')
    expect(preferences.get('overdue')).toBe('assignee')
  }
  expect(violations).toEqual([])
})

test('the tag button keeps its shape across draft creation and expands in quick entry and list rows', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark' }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, tagField: 'tags', fields: { ...schema.fields, tags: { ...field('tags', 'multi_enum'), multiple: true } },
  } }))
  const row = { id: task, version: 1, values: { name: 'Send designs', status: 'open', tags: ['orange'] } }
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [row] } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: 1, actions }],
  } }))
  await page.route('**/api/web/tags', route => route.fulfill({ json: {
    version: 1, items: [{ key: 'orange', label: 'Orange', color: 'orange', active: true }],
  } }))
  let drafts = 0
  await page.route('**/api/web/records/Task/drafts**', route => {
    if (route.request().method() === 'DELETE') return route.fulfill({ status: 204 })
    drafts++
    return route.fulfill({ json: { id: previous, revision: 1, values: {} } })
  })
  await page.goto('/crm/tasks/inbox')
  const title = page.getByRole('textbox', { name: 'Add task' })
  const quick = page.locator('[data-quick-entry]')
  const add = quick.getByRole('button', { name: 'Add tag' })
  const appearance = (button: Locator) => button.evaluate(node => {
    const style = getComputedStyle(node)
    return [style.width, style.height, style.backgroundColor, style.border, style.borderRadius]
  })
  await title.focus()
  await expect(add).toHaveCSS('width', '32px')
  await expect(add).toHaveCSS('height', '32px')
  const initial = await appearance(add)
  expect(drafts).toBe(0)
  await add.click()
  const input = quick.getByRole('combobox', { name: 'Tag name' })
  await expect(input).toBeFocused()
  await expect(input).toHaveCSS('animation-name', 'tag-input-in')
  await expect(quick.locator('[data-tag-entry]')).toHaveCSS('width', '128px')
  await page.getByRole('option', { name: 'Orange' }).click()
  await input.press('Escape')
  await expect(add).toBeFocused()
  await title.hover()
  await title.fill('Prepare notes')
  await expect.poll(() => appearance(add)).toEqual(initial)
  expect(drafts).toBe(1)
  const tags = page.locator('[data-list-tags]')
  const check = page.getByRole('listitem').filter({ has: tags }).getByRole('checkbox').locator(':scope > span')
  expect(await tags.locator('.tag-frame').first().evaluate(node => node.getBoundingClientRect().left))
    .toBe(await check.evaluate(node => node.getBoundingClientRect().left))
  for (const container of [quick, tags]) {
    const tag = container.locator('.tag-frame').filter({ hasText: 'Orange' })
    await expect(tag).toHaveCSS('font-size', '11px')
    const accent = await tag.evaluate(node => {
      // Compare computed colors in the same color space as the badge.
      const probe = document.createElement('span')
      probe.style.color = 'color-mix(in oklab, var(--color-control-accent) 100%, transparent)'
      node.append(probe)
      const color = getComputedStyle(probe).color
      probe.remove()
      return color
    })
    await expect(tag.getByText('Orange', { exact: true })).toHaveCSS('color', accent)
    await expect(tag.getByRole('button', { name: 'Remove tag Orange' })).toHaveCSS('color', accent)
  }
  await title.press('Escape')
  await tags.getByRole('button', { name: 'Add tag' }).click()
  const picker = tags.getByRole('combobox', { name: 'Tag name' })
  await expect(picker).toBeFocused()
  await expect(picker).toHaveCSS('animation-name', 'tag-input-in')
  await picker.press('Escape')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await tags.getByRole('button', { name: 'Add tag' }).click()
  await expect(picker).toHaveCSS('animation-name', 'none')
  await expect(tags.locator('[data-tag-entry]')).toHaveCSS('transition-duration', '0s')
})

test('dated quick entries start with one reminder and keep its explicit removal across date changes', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await columnWorkspace(page, { timeZone: 'UTC' })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
  ] } }))
  const fields = { ...schema.fields, start: field('start', 'datetime'), end: field('end', 'datetime'),
    allDay: field('allDay', 'boolean'), reminderMinutes: field('reminderMinutes', 'integer'),
    reminderOffsets: { ...field('reminderOffsets', 'string_array'), multiple: true } }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  const writes: RecordRow['values'][] = []
  await page.route('**/api/web/records/Task/drafts**', route => {
    const request = route.request()
    if (request.url().endsWith('/save')) return route.fulfill({ json: { id: task, version: 1, values: writes.at(-1) } })
    const patch = request.method() === 'PATCH'
    if (patch) writes.push(request.postDataJSON().values)
    return route.fulfill({ json: { id: task, revision: patch ? 2 : 1, values: patch ? writes.at(-1) : {} } })
  })
  const title = page.getByRole('textbox', { name: 'Add task' })
  const entry = page.locator('[data-quick-entry]')
  const toggle = entry.getByRole('button', { name: 'Dates and reminders' })
  const popup = page.getByRole('dialog', { name: 'Dates and reminders' })
  for (const scope of ['today', 'week']) {
    await page.goto('/crm/tasks/' + scope)
    await title.fill(scope)
    await toggle.click()
    await expect(popup.getByRole('combobox', { name: 'Reminder', exact: true })).toHaveText('At start')
    if (scope === 'week') await popup.getByRole('button', { name: 'Remove reminder' }).click()
    await toggle.click()
    if (scope === 'week') await entry.getByRole('button', { name: 'Tomorrow' }).click()
    await title.press('Enter')
    await expect(title).toHaveValue('')
  }
  expect(writes).toEqual([
    expect.objectContaining({ name: 'today', reminderMinutes: 0 }),
    expect.objectContaining({ name: 'week', reminderMinutes: null }),
  ])
  for (const patch of writes) expect(patch).not.toHaveProperty('reminderOffsets')
})

test('Inbox quick entry repairs a required assignee on the same draft after a rejected save', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  const draft = { id: task, revision: 1, values: {} }
  const writes: object[] = []
  const saves: number[] = []
  let opened = 0
  const path = '**/api/web/records/Task/drafts'
  await page.route(path, route => {
    opened++
    return route.fulfill({ json: draft })
  })
  await page.route(path + '/' + task, route => {
    const patch = route.request().postDataJSON()
    expect(route.request().method()).toBe('PATCH')
    expect(patch.revision).toBe(draft.revision)
    writes.push(patch.values)
    Object.assign(draft.values, patch.values)
    draft.revision++
    return route.fulfill({ json: draft })
  })
  await page.route(path + '/' + task + '/save', route => {
    saves.push(route.request().postDataJSON().revision)
    if (saves.length === 1) return route.fulfill({ status: 422, json: { error: 'validation', issues: [
      { object: 'Task', id: task, field: 'assignee', code: 'required', params: { canSupply: true } },
    ] } })
    return route.fulfill({ json: { id: task, version: 1, values: draft.values } })
  })
  await page.route('**/api/web/records/User/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({
      candidateField: 'assignee', source: { object: 'Task', id: task, draftRevision: 2 },
    })
    return route.fulfill({ json: { items: [{ id: member, version: 1, values: { name: 'Anna' } }] } })
  })
  await page.goto('/crm/tasks/inbox')
  const title = page.getByRole('textbox', { name: 'Add task' })
  await title.fill('Triage')
  await title.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Add task' })
  const save = dialog.getByRole('button', { name: 'Save' })
  const assignee = dialog.getByRole('combobox', { name: 'Assignee' })
  await expect(assignee).toBeFocused()
  await assignee.press('Escape')
  await expect(save).toBeDisabled()
  await assignee.click()
  await page.getByRole('option', { name: 'Anna' }).click()
  await save.click()
  await expect(dialog).toBeHidden()
  await expect(title).toHaveValue('')
  expect(opened).toBe(1)
  expect(writes).toEqual([{ name: 'Triage' }, { assigneeId: member }])
  expect(saves).toEqual([2, 3])
})

test('Inbox quick entry leaves the task unassigned while My tasks selects the current user', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.subjectId = member
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read', 'create', 'assign'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  const writes: unknown[] = []
  let id = task
  await page.route('**/api/web/records/Task/drafts**', route => {
    const request = route.request()
    if (request.url().endsWith('/drafts')) id = crypto.randomUUID()
    if (request.url().endsWith('/save')) return route.fulfill({ json: { id, version: 1, values: writes.at(-1) } })
    const patch = request.method() === 'PATCH'
    if (patch) writes.push(request.postDataJSON().values)
    return route.fulfill({ json: { id, revision: patch ? 2 : 1, values: patch ? writes.at(-1) : {} } })
  })
  const entry = page.getByRole('textbox', { name: 'Add task' })
  await page.goto('/crm/tasks/inbox')
  await entry.fill('Triage')
  await entry.press('Enter')
  await expect(entry).toHaveValue('')
  expect(writes).toEqual([{ name: 'Triage' }])
  await page.getByRole('tab', { name: 'By assignee' }).click()
  await expect(page.getByRole('region', { name: 'Unassigned' }).getByRole('textbox', { name: 'Add task' })).toBeVisible()
  await page.goto('/crm/tasks/mine')
  await entry.fill('Review')
  await entry.press('Enter')
  await expect(entry).toHaveValue('')
  expect(writes.at(-1)).toEqual({ name: 'Review', assigneeId: member })
})

test('the assignee tab moves only the visible assignment with fresh permissions and keeps the system filter', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 1680, height: 840 })
  const editor = 'b35775b4-7701-4bae-a4b4-fb4106121284'
  const alex = { assigneeId: member, assigneeName: 'Alex' }
  const anna = { assigneeId: editor, assigneeName: 'Anna' }
  const free = { assigneeId: null, assigneeName: null }
  const work = { id: task, version: 1, values: { name: 'Proofread', position: 10, status: 'open', ...alex } }
  const items = [
    work,
    { id: previous, version: 1, values: { name: 'Blocked', ...anna, status: 'open' } },
    { id: folder, version: 1, values: { name: 'Private', assigneeName: 'Hidden', status: 'open' } },
    { id: list, version: 1, values: { name: 'Waiting', ...free, status: 'open' }, ruleStates: { assignee: { editable: false } } },
  ]
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read', 'update', 'assign', 'relate'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: {
    ...schema.fields, position: field('position', 'integer'), board: relation('board', 'TaskBoard'),
  } } }))
  await page.route('**/api/web/tasks/query', route => {
    const body = route.request().postDataJSON()
    expect(body.fields).toContain('assignee')
    expect(body).not.toHaveProperty('boardId')
    if (body.scope === 'mine') return route.fulfill({ json: { items: [items[1]] } })
    if (body.scope === 'unassigned') return route.fulfill({ json: { items: [items[3]] } })
    expect(body).toMatchObject({ scope: 'list', id: list })
    return route.fulfill({ json: { items } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: items.map(({ id, version }) => ({ id, version,
      actions: id === previous ? ['read', 'update', 'relate'] : ['read', 'update', 'assign'] })),
  } }))
  const writes: string[] = []
  const destinations = [anna, free, anna]
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    const apply = route.request().url().endsWith('/apply')
    const { assigneeId, assigneeName } = destinations[work.version - 1]
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: task, version: work.version, values: { assigneeId } }] })
    writes.push(apply ? 'apply' : 'preview')
    if (work.version === 3) return route.fulfill({ status: 403, json: { error: 'forbidden' } })
    const next = { ...work, version: work.version + 1, values: { ...work.values, assigneeId, assigneeName } }
    if (apply) {
      expect(route.request().headers()['idempotency-key']).toBeTruthy()
      Object.assign(work, next)
    }
    return route.fulfill({ json: { items: [next] } })
  })
  await page.goto('/crm/tasks/' + list)
  const byAssignee = page.getByRole('tab', { name: 'By assignee' })
  const column = (name: string) => page.getByRole('region', { name, exact: true })
  const card = page.getByRole('group', { name: /Move.*Proofread/ }).getByRole('button', { name: 'Proofread' })
  await pickUpTask(page)
  await dragOver(page, byAssignee)
  await expect(column('Alex')).toContainText('Proofread')
  await expect(column('Column unavailable')).toContainText('Private')
  await expect(column('Unassigned')).toContainText('Waiting')
  await expect(column('Unassigned')).not.toContainText('Private')
  await expect(page.getByRole('group', { name: /Move.*Proofread/ })).toBeVisible()
  await expect(page.getByRole('group', { name: /Move.*(Private|Blocked|Waiting)/ })).toHaveCount(0)
  expect(writes).toEqual([])
  const drop = (name: string) => card.dragTo(column(name).locator('[data-items]'), { steps: 20 })
  await dragOver(page, column('Anna'))
  expect(writes).toEqual([])
  await page.mouse.up()
  await expect(column('Anna')).toContainText('Proofread')
  await expect(column('Alex')).toHaveCount(0)
  await drop('Unassigned')
  await expect(column('Unassigned')).toContainText('Proofread')
  await expect.poll(() => work.version).toBe(3)
  await drop('Anna')
  await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
  await expect(column('Unassigned')).toContainText('Proofread')
  expect(writes).toEqual(['preview', 'apply', 'preview', 'apply', 'preview'])
  const menu = page.locator('[data-shell=menu]')
  await menu.getByRole('button', { name: 'My tasks', exact: true }).click()
  await byAssignee.click()
  await expect(column('Anna')).toContainText('Blocked')
  await expect(column('Unassigned')).not.toContainText('Waiting')
  await menu.getByRole('button', { name: 'Unassigned', exact: true }).click()
  await byAssignee.click()
  await expect(column('Unassigned')).toContainText('Waiting')
  await expect(column('Anna')).toHaveCount(0)
})

test('the week tab moves just the deadline across local dates and the backlog and handles a denied drop', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 2680, height: 840 })
  await page.clock.setFixedTime(new Date('2026-03-04T01:00:00Z'))
  const schedule = { start: '2026-03-02T18:00:00Z', end: '2026-03-05T01:00:00Z' }
  const work = { id: task, version: 1, values: { name: 'Proofread', status: 'open', ...schedule, deadline: '2026-03-07T01:00:00Z' } }
  const items = [work, { id: previous, version: 1, values: { name: 'Waiting', ...schedule, deadline: null },
    ruleStates: { deadline: { editable: false } } }]
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values: { timeZone: 'America/Los_Angeles', firstDayOfWeek: 'sunday' } },
    personal: { revision: 1, values: { taskNavigation: { weekStart: 'monday' } } }, canManage: false,
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read', 'update'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: {
    ...schema.fields, start: field('start', 'datetime'), end: field('end', 'datetime'), deadline: field('deadline', 'datetime'),
  } } }))
  await page.route('**/api/web/tasks/query', route => {
    const body = route.request().postDataJSON()
    expect(body.scope).toBe('mine')
    if (body.deadlineWeek) expect(body).toMatchObject({ fields: expect.arrayContaining(['deadline']),
      timeZone: 'America/Los_Angeles', weekStart: 'monday' })
    return route.fulfill({ json: { items } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: items.map(({ id, version }) => ({ id, version, actions: ['read', 'update'] })),
  } }))
  const deadlines = ['2026-03-09T00:00:00Z', null, '2026-03-07T07:59:00Z', null]
  const writes: string[] = []
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    const apply = route.request().url().endsWith('/apply')
    const deadline = deadlines[work.version - 1]
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: task, version: work.version, values: { deadline } }] })
    writes.push(apply ? 'apply' : 'preview')
    if (apply && work.version === 4) return route.fulfill({ status: 403, json: { error: 'forbidden' } })
    const next = { ...work, version: work.version + 1, values: { ...work.values, deadline } }
    if (apply) Object.assign(work, next)
    return route.fulfill({ json: { items: [next] } })
  })
  await page.goto('/crm/tasks/mine')
  await pickUpTask(page)
  await dragOver(page, page.getByRole('tab', { name: 'Week' }))
  const column = (name: string) => page.getByRole('region', { name, exact: true })
  const card = page.getByRole('group', { name: /Move.*Proofread/ }).getByRole('button', { name: 'Proofread' })
  const drop = (name: string) => card.dragTo(column(name).locator('[data-items]'), { steps: 20 })
  await expect(column('Fri, Mar 6')).toContainText('Proofread')
  await expect(page.getByRole('button', { name: 'Proofread' })).toHaveCount(1)
  await expect(column('No deadline')).toContainText('Waiting')
  await expect(page.getByRole('group', { name: /Move.*Waiting/ })).toHaveCount(0)
  await dragOver(page, column('Sun, Mar 8'))
  expect(writes).toEqual([])
  await page.mouse.up()
  await expect(column('Sun, Mar 8')).toContainText('Proofread')
  // Placement is immediate. Each subsequent drag requires the new version.
  await expect.poll(() => work.version).toBe(2)
  await drop('No deadline')
  await expect(column('No deadline')).toContainText('Proofread')
  await expect.poll(() => work.version).toBe(3)
  await drop('Fri, Mar 6')
  await expect(column('Fri, Mar 6')).toContainText('Proofread')
  await expect.poll(() => work.version).toBe(4)
  await drop('No deadline')
  await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
  await expect(column('Fri, Mar 6')).toContainText('Proofread')
  expect(writes).toEqual(Array(4).fill(['preview', 'apply']).flat())
})

test('task List continues through short pages, keeps rows on failure and retries only the failed offset', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  const model = { ...schema, fields: { ...schema.fields, parentTask: relation('parentTask', 'Task') } }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: model }))
  const tasks = Array.from({ length: 218 }, (_, index) => ({
    id: index.toString().padStart(8, '0') + task.slice(8), version: 1, values: { name: 'Task ' + index, status: 'open' },
  }))
  // The first retry reveals a child of the preceding page's final task.
  Object.assign(tasks[52].values, { parentTaskId: tasks[51].id })
  const offsets: number[] = []
  await page.route('**/api/web/tasks/query', route => {
    const { scope, offset, limit } = route.request().postDataJSON()
    expect(scope).toBe('mine')
    offsets.push(offset)
    if (offset === 52 && offsets.length === 3) return route.fulfill({ status: 503 })
    const end = offset + (offset === 0 ? 2 : limit)
    return route.fulfill({ json: { items: tasks.slice(offset, end), ...end < tasks.length && { nextOffset: end } } })
  })
  await page.goto('/crm/tasks/mine')
  const panel = page.getByRole('tabpanel', { name: 'List' })
  const rows = panel.locator('[data-record]')
  await expect(rows).toHaveCount(52)
  await expect(panel.getByRole('button', { name: 'More', exact: true })).toHaveCount(0)
  await rows.last().scrollIntoViewIfNeeded()
  await expect(panel.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(rows).toHaveCount(52)
  await expect(rows.last()).toBeInViewport()
  await panel.getByRole('button', { name: 'Retry' }).click()
  for (const count of [102, 152, 202, 218]) {
    await expect(rows).toHaveCount(count)
    await rows.last().scrollIntoViewIfNeeded()
  }
  expect(await rows.evaluateAll(items => items.map(row => row.getAttribute('data-record')))).toEqual(tasks.map(row => row.id))
  await expect(rows.nth(52)).toHaveAttribute('aria-level', '2')
  await rows.nth(51).getByRole('button', { expanded: true }).click()
  await expect(rows).toHaveCount(217)
  await rows.nth(51).getByRole('button', { expanded: false }).click()
  await expect(rows).toHaveCount(218)
  expect(offsets).toEqual([0, 2, 52, 52, 102, 152, 202])
})

test('task board pages continue one column, retry and preserve the neighbouring viewport on live updates', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.emulateMedia({ colorScheme: 'dark' })
  const measure = { field: 'points', op: 'sum' }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    aclRevision: 1, adminActions: { tasks: ['read'] }, workspace: { revision: 1, formatVersion: 1, values: {} }, canManage: false,
    personal: { revision: 1, values: { kanbanColumnWidth: 320, taskViews: { mine: ['board'] },
      'recordViews.Task': { tabs: { board: { boardTotal: measure } } } } },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, openCard: 'dialog', openBoardCard: 'panel', actions: ['read', 'update'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, points: { ...field('points', 'decimal'), settings: { label: 'Points' },
      attributes: [{ key: 'points', kind: 'decimal', role: 'value', sortable: true, operators: ['eq'] }] } },
  } }))
  const tasks = Array.from({ length: 235 }, (_, index) => ({
    id: index.toString().padStart(8, '0') + task.slice(8), version: 1,
    values: { name: 'Task ' + (index + 1), status: index < 200 ? 'open' : 'completed' },
  }))
  const channel = await watchWorkspace(page, (socket, body) => {
    const row = tasks.find(item => item.id === body.id)
    if (row) socket.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1,
      page: { items: [row], order: [row.id], total: 1, nextCursor: '' } }))
  })
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/Task/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Task/layouts/compact', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/tasks/contexts', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: tasks.filter(row => route.request().postDataJSON().ids.includes(row.id))
      .map(({ id, version }) => ({ id, version, actions: ['read', 'update'] })),
  } }))
  const requests: string[] = []
  let fail = true
  let refreshError = 503
  let revision = 1
  await page.route('**/api/web/tasks/query', route => {
    const { scope, column, offset = 0, limit, groupBy } = route.request().postDataJSON()
    if (scope === 'subtree') return route.fulfill({ json: { items: [], total: 0 } })
    expect(scope).toBe('mine')
    if (!groupBy) return route.fulfill({ json: { items: tasks.slice(0, limit), nextOffset: limit } })
    expect(groupBy).toBe('status')
    expect(route.request().postDataJSON().measure).toEqual(measure)
    expect(limit).toBe(30)
    if (refreshError && !column) return route.fulfill({ status: refreshError })
    if (column) {
      requests.push(column + ':' + offset)
      if (fail) {
        fail = false
        return route.fulfill({ status: 503 })
      }
    }
    const items: RecordRow[] = []
    const columns = (column ? [column] : ['open', 'completed']).map(id => {
      const rows = tasks.filter(row => row.values.status === id)
      const end = offset + limit
      items.push(...rows.slice(offset, end))
      return { id, revision: String(revision), total: rows.length, aggregate: String(rows.length * 3), ...end < rows.length && { nextOffset: end } }
    })
    return route.fulfill({ json: { items, columns, acl: 1 } })
  })
  await page.goto('/crm/tasks/mine')
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const panel = page.getByRole('tabpanel')
  const board = panel.getByRole('region', { name: 'Kanban', exact: true })
  const open = panel.locator('[data-column="open"]')
  const done = panel.locator('[data-column="completed"]')
  const view = (lane: Locator) => lane.locator('[data-items]').locator('..')
  const scroll = (lane: Locator) => view(lane).evaluate(el => el.scrollTop)
  const failure = panel.getByRole('alert')
  await expect(failure.getByRole('heading', { name: /Service unavailable/ })).toBeVisible()
  await expect(open.locator('header')).toHaveText('Open')
  await expect(done.locator('header')).toHaveText('Completed')
  await expect(open).toHaveCSS('width', '320px')
  await expect(panel.locator('[data-column] :is(button, [data-items])')).toHaveCount(0)
  refreshError = 0
  await failure.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(open.locator('header')).toContainText('Open200')
  await expect(done.locator('header')).toContainText('Completed35')
  await expect(open.locator('header').getByText('Points · Sum')).toBeVisible()
  await expect(open.locator('header').getByText('600')).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Load more' })).toHaveCount(0)
  await expect(board.getByRole('button', { name: /^New record · / })).toHaveCount(0)
  await expectBoardFit(panel)
  // Read both boxes in the same task, before the virtualizer can remeasure.
  await expect(open.locator('[data-record]').nth(1)).toBeVisible()
  const gap = await open.evaluate(lane => {
    const [first, second] = lane.querySelectorAll<HTMLElement>('[data-record]')
    first.style.paddingBottom = '96px'
    const distance = second.getBoundingClientRect().top - first.getBoundingClientRect().bottom
    first.style.removeProperty('padding-bottom')
    return distance
  })
  expect(gap).toBeGreaterThan(0)
  await view(done).evaluate(el => { el.scrollTop = 350 })
  await expect.poll(() => scroll(done)).toBeGreaterThan(200)
  const neighbour = await scroll(done)
  const viewportHeight = () => view(open).evaluate(el => el.clientHeight)
  const height = await viewportHeight()
  await view(open).evaluate(el => { el.scrollTop = el.scrollHeight })
  const retry = open.getByRole('button', { name: /Refresh/ })
  await expect(retry).toBeVisible()
  expect(await viewportHeight()).toBe(height)
  await expect(open.locator('header')).toContainText('Open200')
  await expect(open.locator('header').getByText('600')).toBeVisible()
  expect(requests).toEqual(['open:30'])
  await retry.click()
  await expect(open.getByText('Task 31', { exact: true })).toHaveCount(1)
  await expect(retry).toHaveCount(0)
  expect(requests).toEqual(['open:30', 'open:30'])
  expect(await scroll(done)).toBe(neighbour)
  revision++
  tasks[0].values.status = 'completed'
  channel.notify('tasks')
  await expect(done.locator('header')).toContainText('Completed36')
  await expect(open.locator('header')).toContainText('Open199')
  await expect(open.locator('header').getByText('597')).toBeVisible()
  await expect(done.locator('header').getByText('108')).toBeVisible()
  await expect(open.getByText('Task 31', { exact: true })).toHaveCount(1)
  await expect.poll(() => scroll(open)).toBeGreaterThan(500)
  await expect.poll(() => scroll(done)).toBeGreaterThanOrEqual(neighbour)
  const readingPosition = await scroll(done)
  await open.getByRole('button', { name: 'Task 31', exact: true }).click()
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue('Task 31')
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(card).toHaveCount(0)
  expect(await scroll(done)).toBe(readingPosition)
  await expect(open.getByText('Task 31', { exact: true })).toBeInViewport()
  await page.setViewportSize({ width: 1650, height: 900 })
  expect((await board.boundingBox())!.width).toBeGreaterThan(960)
  const boardBounds = await board.boundingBox()
  refreshError = 503
  channel.notify('tasks')
  const refresh = page.getByRole('alert').getByRole('button', { name: /Refresh/ })
  await expect(refresh).toBeVisible()
  expect(await board.boundingBox()).toEqual(boardBounds)
  await expect(open.getByText('Task 31', { exact: true })).toBeInViewport()
  refreshError = 0
  await refresh.click()
  await expect(refresh).toHaveCount(0)
  await expect(open.getByText('Task 31', { exact: true })).toBeInViewport()
  refreshError = 403
  channel.notify('tasks')
  await expect(board).toHaveCount(0)
  await expect(panel.getByRole('heading', { name: 'Access denied or the item is no longer available' })).toBeVisible()
  await expect(panel.locator('[data-column]')).toHaveCount(0)
  refreshError = 0
  await refresh.click()
  await expect(board).toBeVisible()
  await expect(done.locator('header')).toContainText('Completed36')
})

test('a board drop stays in its destination while the result and status are saved together', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values: {} }, canManage: false,
    personal: { revision: 1, values: { taskViews: { mine: ['board'] } } },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, kanban: { manage: false, entryConditions: false, exitConditions: false, entryRequired: true, exitRequired: false },
    fields: { ...schema.fields, reference: { ...field('reference'), settings: { label: 'Reference' } }, position: field('position', 'integer') },
  } }))
  const row = { id: task, version: 3, values: { name: 'Print', status: 'open', position: 5 },
    ruleStates: { status: { requiresOutcome: true } } }
  const before = { id: previous, version: 4, values: { name: 'Export', status: 'completed', position: 20 } }
  const items = [row, before]
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: items.map(({ id, version }) => ({ id, version, actions })),
  } }))
  const commands: string[] = []
  let resume!: () => void
  const slow = new Promise<void>(resolve => { resume = resolve })
  await page.route('**/api/web/tasks/{preview,apply}', async route => {
    const op = route.request().url().endsWith('/preview') ? 'preview' : 'apply'
    const patch = route.request().postDataJSON().changes[0].values
    if (!patch.reference) {
      expect(op).toBe('preview')
      expect(patch).toEqual({ status: 'completed', position: 30 })
      return route.fulfill({ status: 400, json: { error: 'INVALID_RECORD', issues: [
        { object: 'Task', id: task, field: 'reference', code: 'required' }, { object: 'Task', code: 'task_outcome' },
      ] } })
    }
    commands.push(op)
    const values = { status: 'completed', position: 30, outcome: 'Printed', reference: 'Invoice' }
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: task, version: 3, values }] })
    const next = { id: task, version: 4, values: { ...row.values, ...values } }
    if (op === 'apply') {
      expect(route.request().headers()['idempotency-key']).toBeTruthy()
      await slow
      Object.assign(row, next)
      items.reverse()
    }
    return route.fulfill({ json: { items: [next] } })
  })
  await page.goto('/crm/tasks/mine')
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const source = page.locator('[data-column="open"]')
  const target = page.locator('[data-column="completed"]')
  const drop = () => source.getByRole('button', { name: 'Print' }).dragTo(target.locator('[data-items]'), { steps: 20 })
  await expect(source.locator('[data-record]')).toHaveAttribute('tabindex', '0')
  await drop()
  const dialog = page.getByRole('dialog')
  const result = dialog.getByRole('textbox', { name: 'Result' })
  await expect(dialog.getByRole('textbox', { name: 'Reference' })).toHaveCount(1)
  await expect(target).toContainText('Print')
  await expect(source).not.toContainText('Print')
  await result.fill('Draft')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(source).toContainText('Print')
  expect(commands).toEqual([])
  const sourceBounds = await source.boundingBox()
  await drop()
  await dialog.getByRole('textbox', { name: 'Reference' }).fill('Invoice')
  await result.fill('  ')
  await expect(dialog.getByRole('button', { name: 'Apply changes' })).toBeDisabled()
  await result.fill('Printed')
  await dialog.getByRole('button', { name: 'Apply changes' }).click()
  await expect.poll(() => commands).toEqual(['preview', 'apply'])
  expect(await source.boundingBox()).toEqual(sourceBounds)
  await expect(source).not.toContainText('Print')
  await expect(target).toContainText('Print')
  resume()
  await expect(target.locator('[data-record]')).toHaveCount(2)
  await expect(target.locator('[data-record]').last()).toContainText('Print')
  await expect(source).not.toContainText('Print')
  expect(commands).toEqual(['preview', 'apply'])
})

test('a slow task board drop rolls back after ten seconds and waits for a manual retry', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.clock.install()
  const row = { id: task, version: 3, values: { name: 'Print', status: 'open' } }
  const versions: number[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => {
    if (route.request().postDataJSON().groupBy === 'status') versions.push(row.version)
    return route.fulfill({ json: { items: [row] } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: row.id, version: row.version, actions }],
  } }))
  const commands: string[] = []
  const failures: string[] = []
  page.on('requestfailed', request => {
    if (request.url().endsWith('/tasks/apply')) failures.push(request.failure()!.errorText)
  })
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    const op = route.request().url().endsWith('/preview') ? 'preview' : 'apply'
    commands.push(op)
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: task, version: 3, values: { status: 'completed' } }] })
    const next = { ...row, version: 4, values: { ...row.values, status: 'completed' } }
    if (op === 'apply') {
      if (commands.length === 2) return // Leave the first write pending until the client aborts it.
      Object.assign(row, next)
    }
    return route.fulfill({ json: { items: [next] } })
  })
  await page.goto('/crm/tasks/mine')
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const source = page.locator('[data-column="open"]')
  const target = page.locator('[data-column="completed"]')
  const card = source.getByRole('group', { name: /Move.*Print/ })
  async function drag() {
    await card.press('Space')
    await expect(card).toHaveAttribute('aria-grabbed', 'true')
    await page.keyboard.press('ArrowRight')
    await expect(target.getByText('Print')).toBeVisible()
  }
  await drag()
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000))
  await page.keyboard.press('Space')
  await expect.poll(() => commands).toEqual(['preview', 'apply'])
  await expect(target.getByText('Print')).toBeVisible()
  await expect(source.locator('[data-record]')).toHaveCount(0)
  await page.clock.fastForward(9999)
  await expect(target.getByText('Print')).toBeVisible()
  expect(failures).toEqual([])
  const reads = versions.length
  await page.clock.fastForward(1)
  await expect.poll(() => failures).toEqual(['net::ERR_ABORTED'])
  await expect.poll(() => versions.length).toBeGreaterThan(reads)
  await expect(card).toBeVisible()
  await expect(target.locator('[data-record]')).toHaveCount(0)
  await expect(page.getByRole('alert')).toContainText('Save outcome unknown')
  await page.clock.fastForward(10000)
  await page.clock.resume()
  expect(commands).toEqual(['preview', 'apply'])
  await drag()
  await page.keyboard.press('Space')
  await expect.poll(() => versions.at(-1)).toBe(4)
  expect(commands).toEqual(['preview', 'apply', 'preview', 'apply'])
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(target.getByText('Print')).toBeVisible()
  await expect(source.locator('[data-record]')).toHaveCount(0)
})

test('a keyboard drop at a loading boundary saves the position between both neighbours with the result', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, position: field('position', 'integer') },
  } }))
  const source = { id: task, version: 3, values: { name: 'Print', status: 'open', position: 900 },
    ruleStates: { status: { requiresOutcome: true } } }
  const items = [source, ...Array.from({ length: 31 }, (_, index) => ({
    id: index.toString().padStart(8, '0') + task.slice(8), version: 1,
    values: { name: 'Issue ' + (index + 1), status: 'completed', position: (index + 1) * 10 },
  }))]
  let resume!: () => void
  const slow = new Promise<void>(resolve => { resume = resolve })
  await page.route('**/api/web/tasks/query', async route => {
    const { column, offset, groupBy, limit } = route.request().postDataJSON()
    if (!groupBy) return route.fulfill({ json: { items } })
    if (column) {
      expect(column).toBe('completed')
      expect(offset).toBe(30)
      await slow
    }
    const pageRows: RecordRow[] = []
    const columns = (column ? [column] : ['open', 'completed']).map(id => {
      const rows = items.filter(row => row.values.status === id).sort((a, b) => a.values.position - b.values.position)
      const end = offset + limit
      pageRows.push(...rows.slice(offset, end))
      return { id, total: rows.length, revision: String(source.version), ...end < rows.length && { nextOffset: end } }
    })
    return route.fulfill({ json: { items: pageRows, columns, acl: 1 } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: items.filter(row => route.request().postDataJSON().ids.includes(row.id))
      .map(({ id, version }) => ({ id, version, actions })),
  } }))
  const commands: unknown[] = []
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    const body = route.request().postDataJSON()
    commands.push(body)
    const saved = { ...source, version: 4, values: { ...source.values, ...body.changes[0].values } }
    if (route.request().url().endsWith('/apply')) Object.assign(source, saved)
    return route.fulfill({ json: { items: [saved] } })
  })
  await page.goto('/crm/tasks/mine')
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const done = page.locator('[data-column="completed"]')
  const next = page.waitForRequest(request => request.url().endsWith('/tasks/query') && request.postDataJSON().column === 'completed')
  await done.locator('[data-items]').locator('..').evaluate(element => { element.scrollTop = element.scrollHeight })
  await next
  const print = page.getByRole('group', { name: /Move.*Print/ })
  await print.press('Space')
  await expect(print).toHaveAttribute('aria-grabbed', 'true')
  await page.keyboard.press('ArrowRight')
  await expect(done.getByText('Print')).toBeInViewport()
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowDown')
  await expect(done.getByRole('heading', { level: 3 }).last()).toHaveText('Print')
  await page.keyboard.press('Space')
  await expect(done.locator('[data-record="' + task + '"]')).toBeInViewport()
  resume()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Result' }).fill('Printed')
  await dialog.getByRole('button', { name: 'Apply changes' }).click()
  const plan = { changes: [{ id: task, version: 3, values: { status: 'completed', position: 305, outcome: 'Printed' } }] }
  await expect.poll(() => commands).toEqual([plan, plan])
  await expect(done.locator('header')).toContainText('Completed32')
  await expect(done.getByRole('heading', { level: 3 })).toContainText([/^Issue 30$/, /^Print$/, /^Issue 31$/])
})

for (const { crm, manual } of [{ crm: false, manual: false }, { crm: false, manual: true }, { crm: true, manual: true }])
test(`a ${crm ? 'CRM' : 'list'} task board ${manual ? 'keeps' : 'hides'} full creation in the toolbar and scopes quick entry`, async ({ page, iam }) => {
  iam.state = 'authenticated'
  const path = '/crm/tasks/' + (crm ? 'crm-Deal' : list)
  const placement = { boardId: folder, ...!crm && { listId: list } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions,
      allowCreateManual: manual, createCard: crm ? 'dialog' : 'panel', ...crm && { createBoardCard: 'panel' } },
    { object: 'TaskBoard', navigation: false, serviceOnly: true, actions: ['read'] },
    { object: 'TaskStage', navigation: false, serviceOnly: true, actions: ['read'] },
    crm ? { object: 'Deal', label: 'Sessions', navigation: true, actions, tasksEnabled: true } :
      { object: 'TaskList', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage') },
  } }))
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: {
    items: [{ id: folder, version: 1, values: { name: 'Production' } }],
  } }))
  await page.route('**/api/web/records/TaskStage/query', route => route.fulfill({ json: {
    items: [{ id: member, version: 1, values: { name: 'Review', boardId: folder, position: 0, outcome: 'open' } }],
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Studio', boardId: null } }],
  } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [], total: 0 } }))
  await page.route('**/api/web/records/Task/layouts/{compact,create}', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Task/drafts', route => route.fulfill({ json: { id: task, revision: 1, values: {} } }))
  await page.route('**/api/web/records/Task/drafts/' + task, route => {
    if (route.request().method() === 'PATCH') expect(route.request().postDataJSON()).toEqual({ revision: 1, values: placement })
    return route.fulfill({ json: { id: task, revision: 2, values: placement } })
  })
  await page.route('**/api/web/records/Task/drafts/' + task + '?revision=2', route => {
    expect(route.request().method()).toBe('DELETE')
    return route.fulfill({ status: 204 })
  })
  if (crm) {
    await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
      ...shared, object: 'Deal', fields: { name: field('name') },
    } }))
    await page.route('**/api/web/records/Deal/query', route => route.fulfill({ json: {
      items: [{ id: previous, version: 1, values: { name: 'Session 5' } }],
    } }))
    await page.route('**/api/web/records/Task/drafts/' + task + '/save', route => route.fulfill({ status: 403 }))
  }
  await page.goto(path)
  const boards = page.getByRole('tab', { name: 'Boards', exact: true })
  await boards.click()
  const lane = page.getByRole('region', { name: 'Review', exact: true })
  await expect(lane).toBeVisible()
  if (crm) {
    await expect(page.locator('[data-column]').getByRole('textbox', { name: 'Add task' })).toHaveCount(0)
  } else {
    const title = lane.locator('header').getByRole('textbox', { name: 'Add task' })
    await title.focus()
    await expect(lane.getByRole('button', { name: 'Add', exact: true })).toBeVisible()
    await expect(lane.getByRole('combobox', { name: 'Board column' })).toHaveCount(0)
    await title.press('Escape')
  }
  await expect(lane.getByRole('button', { name: 'New record · Review' })).toHaveCount(0)
  const add = page.locator('[data-shell=views]').getByRole('button', { name: 'New record', exact: true })
  if (!manual) {
    await expect(add).toHaveCount(0)
    return
  }
  await expect(add).toBeVisible()
  await add.click()
  const card = page.getByRole(crm ? 'region' : 'dialog', { name: 'Record', exact: true })
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toBeVisible()
  if (crm) {
    const save = card.getByRole('button', { name: 'Save', exact: true })
    await expect(save).toBeDisabled()
    const owner = card.getByRole('combobox', { name: 'CRM link' })
    await owner.click()
    await page.getByRole('option', { name: 'Session 5' }).click()
    const result = page.waitForResponse('**/records/Task/drafts/*/save')
    await save.click()
    expect((await result).request().postDataJSON()).toEqual({ revision: 2, taskContext: { object: 'Deal', id: previous } })
    await expect(card.getByText('Session 5')).toBeVisible()
  }
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  if (crm) await page.getByRole('alertdialog').getByRole('button', { name: 'Discard draft', exact: true }).click()
  await expect(page).toHaveURL(path)
  await expect(boards).toHaveAttribute('aria-selected', 'true')
  await expect(add).toBeVisible()
})

for (const order of ['source', 'personal']) test('a named board inserts a cancellation column between dense stages in one versioned command with ' + order + ' order', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const personal = order === 'personal'
  if (personal) await columnWorkspace(page, {}, {
    'recordViews.Task': { tabs: { [folder]: { groupBy: 'stage', laneOrder: [previous, member] } } },
  })
  await page.route('**/api/web/admin/workflows?limit=200', route => route.fulfill({ json: { items: [
    { key: 'notify', object: 'Task', label: 'Notify', revision: 1, published: 1, pipeline: true, publishedObject: 'Task', publishedLabel: 'Notify' },
  ] } }))
  const board = { id: folder, version: 3, values: { name: 'Studio' } }
  let writable = false
  const stages = [
    { id: member, version: 2, values: { name: 'Review', position: 0, outcome: 'open', boardId: folder } },
    { id: previous, version: 4, values: { name: 'Print', position: 1, outcome: 'completed', boardId: folder } },
  ]
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskBoard', 'TaskList', 'TaskStage'].map(object => ({ object, serviceOnly: true, navigation: false,
      actions: object === 'TaskBoard' ? [...actions, 'delete'] : object === 'TaskList' ? ['read'] : actions })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, kanban: { manage: true, entryConditions: true, exitConditions: false, entryAutomations: false, exitAutomations: true, transitions: personal }, fields: {
      ...schema.fields, name: { ...schema.fields.name, attributes: [{ ...schema.fields.name.attributes[0], operators: ['eq'] }] },
      board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage') },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Publishing', boardId: null } }],
  } }))
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: { items: [board] } }))
  await page.route('**/api/web/records/TaskBoard/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskBoard', fields: { name: field('name') },
  } }))
  await page.route('**/api/web/records/TaskBoard/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: folder, version: 3, actions: writable ? ['update'] : ['read'] }],
  } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [], total: 0 } }))
  await page.route('**/api/web/records/TaskStage/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskStage', fields: { name: field('name'), color: field('color'), board: relation('board', 'TaskBoard'),
      outcome: field('outcome', 'enum'), position: field('position', 'integer') },
  } }))
  await page.route('**/api/web/records/TaskStage/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: stages.map(({ id, version }) => ({ id, version, actions: ['update'] })),
  } }))
  await page.route('**/api/web/records/TaskStage/query', route => route.fulfill({ json: { items: stages } }))
  await page.route('**/api/web/records/TaskStage/' + previous, route =>
    route.fulfill({ json: { ...stages.find(row => row.id === previous), columnRules: {} } }))
  let columnRules = {}
  await page.route('**/api/web/records/TaskStage/' + task, route => {
    if (route.request().method() === 'PATCH') {
      expect(route.request().postDataJSON()).toEqual({ version: 1, values: {}, columnRules: { disabledTargets: [previous] } })
      columnRules = { ...columnRules, ...route.request().postDataJSON().columnRules }
      stages[1].version++
    }
    return route.fulfill({ json: { ...stages[1], columnRules } })
  })
  await page.route('**/api/web/records/TaskStage', route => {
    columnRules = route.request().postDataJSON().columnRules
    expect(columnRules).toMatchObject({ entry: [expect.objectContaining({ field: 'name', value: 'Rejected' })] })
    expect(columnRules).toHaveProperty('exitAutomations', [{ key: 'notify', phase: 'after' }])
    expect(columnRules).not.toHaveProperty('entryAutomations')
    const { values, related } = route.request().postDataJSON()
    expect(related).toEqual([{ object: 'TaskBoard', id: folder, version: 3, values: {} },
      { object: 'TaskStage', id: previous, version: 4, values: { position: 20 } }])
    expect(values).toEqual({ name: 'Rejected', position: 10, boardId: folder, outcome: 'cancelled', color: 'rose' })
    const created = { id: task, version: 1, values }
    stages[1].version++
    stages[1].values.position = 20
    stages.splice(1, 0, created)
    return route.fulfill({ json: created })
  })
  await page.goto('/crm/tasks/' + list)
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  await page.getByRole('button', { name: 'Column settings · Print' }).click()
  await expect(page.getByRole('menuitem', { name: 'Add column to the right' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Add column to the left' })).toHaveCount(0)
  writable = true
  await page.reload()
  await page.getByRole('button', { name: 'Column settings · Print' }).click()
  await expect(page.getByRole('menuitem', { name: 'Add column to the left' })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Add column to the left' }).click()
  await page.getByRole('textbox', { name: 'Column name' }).fill('Rejected')
  await page.getByRole('combobox', { name: 'Task action' }).click()
  await page.getByRole('option', { name: 'Cancels the task' }).click()
  await expect(page.getByText('Exit conditions')).toHaveCount(0)
  await page.getByRole('button', { name: 'On exit after saving' }).click()
  await page.getByRole('option', { name: /Notify/ }).click()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Add condition' }).click()
  const filter = page.getByRole('dialog', { name: 'Filter', exact: true })
  await filter.getByRole('combobox', { name: 'Value', exact: true }).fill('Rejected')
  await filter.getByRole('button', { name: 'Apply', exact: true }).click()
  await page.getByRole('button', { name: 'Choose color' }).click()
  await page.getByRole('button', { name: 'rose', exact: true }).click()
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  const columns = page.locator('[data-column]')
  const lane = columns.nth(personal ? 0 : 1)
  await expect(lane).toHaveAttribute('aria-label', 'Rejected')
  await expect(columns.nth(personal ? 1 : 2)).toHaveAttribute('aria-label', 'Print')
  await expect(lane.locator('[data-lane-color]')).toHaveAttribute('style', /--color-rose-500/)
  const menu = lane.getByRole('button', { name: 'Column settings · Rejected' })
  const directions = page.getByRole('menuitem', { name: 'Allowed transitions' })
  const print = page.getByRole('menuitemcheckbox', { name: 'Print' })
  if (personal) {
    await menu.click()
    await directions.hover()
    await expect(print).toBeChecked()
    await expect(page.getByRole('menuitemcheckbox', { name: 'Rejected' })).toHaveCount(0)
    const saved = page.waitForResponse(response => response.url().endsWith('/TaskStage/' + task) && response.request().method() === 'PATCH')
    await print.click()
    expect((await saved).ok()).toBeTruthy()
    expect(stages[1].version).toBe(2)
  }
  // A single fresh visit must restore both the inserted column and its transitions.
  await page.reload()
  await expect(lane).toHaveAttribute('aria-label', 'Rejected')
  await expect(columns.nth(personal ? 1 : 2)).toHaveAttribute('aria-label', 'Print')
  await expect(lane.locator('[data-lane-color]')).toHaveAttribute('style', /--color-rose-500/)
  await menu.click()
  if (personal) {
    await directions.hover()
    await expect(print).not.toBeChecked()
    await expect(page.getByRole('menuitemcheckbox', { name: 'Review' })).toBeChecked()
    await print.press('ArrowLeft')
    await expect(print).toHaveCount(0)
  } else await expect(directions).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Column settings' }).click()
  await expect(page.getByRole('combobox', { name: 'Task action' })).toHaveText('Cancels the task')
  await expect(page.getByRole('button', { name: 'Edit condition' })).toBeVisible()
  await expect(page.getByText('Notify · notify', { exact: true })).toBeVisible()
})

test('a task board owns its named columns, order, quick entry and terminal moves', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const state = { workspace: { revision: 1, formatVersion: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: false }
  const columns: { id: string; version: number; values: { name: string; outcome: string; position: number } }[] = []
  const record = { id: task, version: 1, values: { name: 'Proofread', status: 'open', boardId: list, stageId: null as string | null } }
  let quick: object | undefined
  const records: { id: string; version: number; values: object }[] = [record]
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    state.personal = { revision: state.personal.revision + 1, values: route.request().postDataJSON().values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskBoard', 'TaskStage', 'TaskList'].map(object => ({ object, navigation: false, serviceOnly: true,
      actions: object === 'TaskList' ? ['read'] : [...actions, 'delete'] })),
  } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ status: 403, json: { error: 'FORBIDDEN' } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, kanban: { manage: true, entryRequired: true, entryConditions: false, exitConditions: false }, fields: { ...schema.fields, board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage') },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: folder, version: 1, values: { name: 'Studio', private: true, boardId: previous } }],
  } }))
  await page.route('**/api/web/records/TaskBoard/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskBoard', fields: { name: field('name') },
  } }))
  await page.route('**/api/web/records/TaskBoard/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: list, version: 1, actions: ['update', 'delete'] }],
  } }))
  let sharedLookups = 0
  await page.route('**/api/web/records/TaskBoard/query', route => {
    const { id, filter } = route.request().postDataJSON()
    if (id === previous) {
      if (++sharedLookups === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } })
      return route.fulfill({ json: { items: [{ id, version: 1, values: { name: 'Legacy' } }] } })
    }
    expect(filter).toEqual({ field: 'list', op: 'has', value: folder })
    return route.fulfill({ json: { items: [{ id: list, version: 1, values: { name: 'Editorial' } }] } })
  })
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
      expect(request.postDataJSON()).not.toHaveProperty('columnRules')
      const { values } = request.postDataJSON()
      expect(values.boardId).toBe(list)
      const row = { id: columns.length ? member : previous, version: 1, values }
      columns.push(row)
      return route.fulfill({ json: row })
    }
    const index = columns.findIndex(column => column.id === path)
    const row = columns[index]
    if (request.method() === 'GET') return route.fulfill({ json: { ...row, columnRules: { required: ['name'] } } })
    if (request.method() === 'DELETE') {
      expect(url.searchParams.get('version')).toBe(String(row.version))
      columns.splice(index, 1)
      return route.fulfill({ status: 204 })
    }
    if (request.postDataJSON().values.name === 'Review') expect(request.postDataJSON()).not.toHaveProperty('columnRules')
    if (request.postDataJSON().values.name === 'Signed off') expect(request.postDataJSON().columnRules).toEqual({ required: [] })
    expect(request.postDataJSON().version).toBe(row.version)
    Object.assign(row.values, request.postDataJSON().values)
    return route.fulfill({ json: { ...row, version: ++row.version } })
  })
  await page.route('**/api/web/tasks/query', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ scope: 'list', id: folder })
    return route.fulfill({ json: { items: body.boardId === list ? records : [] } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: records.map(({ id, version }) => ({ id, version, actions })),
  } }))
  await page.route('**/api/web/records/Task/drafts**', route => {
    if (route.request().url().endsWith('/save')) {
      const saved = { id: folder, version: 1, values: { ...quick, status: 'completed' } }
      records.push(saved)
      return route.fulfill({ json: saved })
    }
    if (route.request().method() === 'PATCH') quick = route.request().postDataJSON().values
    return route.fulfill({ json: { id: folder, revision: quick ? 2 : 1, values: quick ?? {} } })
  })
  await page.route(/\/api\/web\/tasks\/(preview|apply)$/, route => {
    expect(route.request().postDataJSON().changes).toEqual([{ id: task, version: 1, values: { stageId: member } }])
    const next = { ...record, version: 2, values: { ...record.values, stageId: member, status: 'completed' } }
    if (route.request().url().endsWith('/apply')) Object.assign(record, next)
    return route.fulfill({ json: { items: [next] } })
  })
  await page.goto('/crm/tasks/' + folder)
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const unavailable = page.getByRole('alert')
  await expect(unavailable.getByRole('heading', { name: /Service unavailable/ })).toBeVisible()
  await expect(page.locator('[data-column]')).toHaveCount(0)
  await unavailable.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Legacy', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Editorial', exact: true })).toHaveAttribute('aria-pressed', 'true')
  const title = page.getByRole('textbox', { name: 'Column name' })
  const save = page.getByRole('dialog').getByRole('button', { name: 'Apply' })
  const lanes = page.locator('[data-column]')
  await page.getByRole('button', { name: 'Set up custom columns' }).click()
  const toggleName = async (times: number) => {
    await page.getByRole('combobox', { name: 'Required on entry' }).click()
    for (let i = 0; i < times; i++) await page.getByRole('option', { name: /^name$/i }).click()
    await page.keyboard.press('Escape')
  }
  await toggleName(2)
  await title.fill('Draft')
  await save.click()
  await expect(lanes).toHaveCount(1)
  await expect(lanes.first()).toContainText('Proofread')
  await page.getByRole('button', { name: 'Column settings · Draft' }).click()
  await page.getByRole('menuitem', { name: 'Add column to the right' }).click()
  await title.fill('Signed off')
  await page.getByRole('combobox', { name: 'Task action' }).click()
  await page.getByRole('option', { name: 'Completes the task' }).click()
  await save.click()
  await expect(lanes).toHaveCount(2)
  await expect(lanes.getByRole('textbox', { name: 'Add task' })).toHaveCount(2)
  await page.setViewportSize({ width: 1160, height: 540 })
  await expectBoardFit(page.getByRole('tabpanel'))
  await page.getByRole('button', { name: 'Column settings · Draft' }).click()
  await page.getByRole('menuitem', { name: 'Column settings' }).click()
  await toggleName(2)
  await title.fill('Review')
  await save.click()
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Review')
  await page.getByRole('button', { name: 'Column settings · Signed off' }).click()
  await page.getByRole('menuitem', { name: 'Column settings' }).click()
  await toggleName(1)
  await save.click()
  await expect(title).toHaveCount(0)
  await lanes.first().locator('[data-board-handle]').dragTo(lanes.last(), { steps: 15, targetPosition: { x: 220, y: 25 } })
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Signed off')
  const add = lanes.first().getByRole('textbox', { name: 'Add task' })
  await expect(page.locator('[data-column][aria-disabled="true"]')).toHaveCount(0)
  await expect(add).toBeEnabled()
  await add.fill('Published')
  await add.press('Enter')
  await expect.poll(() => quick).toEqual({ name: 'Published', listId: folder, stageId: member, boardId: list })
  await expect(lanes.first().getByRole('button', { name: 'Published' })).toBeInViewport()
  const card = page.locator('[data-record="' + task + '"]')
  await expect(card).toHaveAttribute('tabindex', '0')
  await card.getByRole('button', { name: 'Proofread' }).dragTo(lanes.first().locator('[data-items]'), { steps: 20 })
  await expect.poll(() => record.values.status).toBe('completed')
  await expect(lanes.first()).toContainText('Proofread')
  await page.getByRole('button', { name: 'Column settings · Review' }).click()
  const remove = page.getByRole('menuitem', { name: 'Delete column' })
  await expectDanger(remove)
  await remove.click()
  const confirm = page.getByRole('alertdialog').getByRole('button', { name: 'Delete column' })
  await expectDanger(confirm, 'background-color')
  await confirm.click()
  await expect(lanes).toHaveCount(1)
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Signed off')
  await page.getByRole('button', { name: 'Column settings · Signed off' }).click()
  await expect(page.getByRole('menuitem', { name: 'Delete column' })).toBeDisabled()
  await page.getByRole('menuitem', { name: 'Column settings' }).click()
  await expect(page.getByRole('combobox', { name: 'Task action' })).toBeDisabled()
  await title.fill('Published')
  await save.click()
  await expect(lanes.first()).toHaveAttribute('aria-label', 'Published')
  await expect(lanes.first()).toContainText('Proofread')
})

for (const source of ['list', 'crm']) test(`the ${source} board picker keeps its last board and releases tasks into its own backlog`, async ({ page, iam }) => {
  iam.state = 'authenticated'
  const crm = source === 'crm'
  const owner = crm ? { crmObject: 'Deal' } : { listId: list }
  const selection = crm ? { scope: 'crm', object: 'Deal' } : { scope: 'list', id: list }
  const primary = { id: folder, version: 3, values: { name: 'Production' } }
  const extra = { id: previous, version: 2, values: { name: 'Proofreading' } }
  const boards = [primary]
  const row = { id: task, version: 4, values: { name: 'Check the mix', status: 'open', stageId: null as string | null,
    brief: 'Check lyrics', take: 'Take 42', tags: [], deadline: null } }
  const custom = (key: string, label: string) => ({ ...field(key), settings: { label } })
  let assigned: string | null = null
  let backlogReads = 0
  let requested: string[] = []
  await page.route('**/api/web/tags', route => route.fulfill({ json: {
    version: 1, items: [{ key: 'red', label: 'Red', color: 'red', active: true }],
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    { object: 'TaskBoard', navigation: false, serviceOnly: true, actions: [...actions, 'delete'] },
    { object: 'TaskStage', navigation: false, serviceOnly: true, actions: ['read'] },
    crm ? { object: 'Deal', label: 'Recording sessions', navigation: true, actions, tasksEnabled: true } :
      { object: 'TaskList', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, tagField: 'tags', schedule: { deadline: 'deadline' },
    taskFieldScopes: { brief: crm ? 'crm:Deal' : 'list:' + list, take: 'board:' + extra.id,
      elsewhere: 'board:' + primary.id, concealed: 'hidden' },
    fields: { ...schema.fields, board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage'),
      tags: { ...field('tags', 'multi_enum'), multiple: true }, deadline: { ...field('deadline', 'datetime'), componentOnly: true },
      brief: custom('brief', 'Client brief'), take: custom('take', 'Take'), elsewhere: custom('elsewhere', 'Other board'),
      concealed: custom('concealed', 'Private field') },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Studio', boardId: null } }],
  } }))
  await page.route('**/api/web/records/TaskBoard/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskBoard', fields: { name: field('name'), resources: relation('resources', 'PlanningResource', true),
      autoBooking: field('autoBooking', 'boolean') },
  } }))
  await page.route('**/api/web/records/TaskBoard/query', route => {
    const body = route.request().postDataJSON()
    if (body.id === primary.id) {
      expect(body.fields).toEqual(expect.arrayContaining(['resources', 'autoBooking']))
      return route.fulfill({ json: { items: [{ ...primary, values: { name: primary.values.name, resources: [], autoBooking: false } }] } })
    }
    expect(route.request().postDataJSON().filter).toEqual(crm ? { field: 'crmObject', op: 'eq', value: 'Deal' } :
      { field: 'list', op: 'has', value: list })
    return route.fulfill({ json: { items: boards } })
  })
  await page.route('**/api/web/records/TaskBoard/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: boards.filter(board => route.request().postDataJSON().ids.includes(board.id))
      .map(({ id, version }) => ({ id, version, actions: ['update', 'delete', 'relate'] })),
  } }))
  await page.route('**/api/web/records/TaskBoard', route => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    expect(route.request().postDataJSON()).toEqual({ values: { name: extra.values.name, ...owner } })
    boards.push(extra)
    return route.fulfill({ status: 201, json: extra })
  })
  await page.route('**/api/web/records/TaskBoard/' + extra.id + '?version=*', route => {
    expect(route.request().method()).toBe('DELETE')
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    expect(new URL(route.request().url()).searchParams.get('version')).toBe(String(extra.version))
    expect(assigned).toBe(extra.id)
    boards.pop()
    assigned = null
    row.values.stageId = null
    row.version++
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/web/records/TaskStage/query', route => {
    const boardId = route.request().postDataJSON().filter.value
    const name = boardId === extra.id ? 'Review' : 'Recording'
    return route.fulfill({ json: { items: [{ id: member, version: 1, values: { name, boardId, position: 0, outcome: 'open' } }] } })
  })
  await page.route('**/api/web/tasks/query', route => {
    const query = route.request().postDataJSON()
    expect(query).toMatchObject(selection)
    expect(query.fields).not.toContain('concealed')
    if (query.boardId !== extra.id) expect(query.fields).not.toContain('take')
    else requested = query.fields
    if (query.boardId !== primary.id) expect(query.fields).not.toContain('elsewhere')
    if (query.boardId === 'none') {
      expect(query.includeTotal).toBe(true)
      if (query.limit === 1) {
        expect(query.fields).toEqual(['status'])
        return route.fulfill({ json: { items: [row], total: 81 } })
      }
      backlogReads++
    }
    const items = !query.boardId || query.boardId === (assigned ?? 'none') ? [row] : []
    return route.fulfill({ json: { items, total: items.length } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    expect(route.request().postDataJSON().changes).toEqual([{ id: task, version: row.version,
      values: { boardId: extra.id, stageId: member } }])
    const next = { ...row, version: row.version + 1, values: { ...row.values, stageId: member } }
    if (route.request().url().endsWith('/apply')) { assigned = extra.id; Object.assign(row, next) }
    return route.fulfill({ json: { items: [next] } })
  })
  await page.goto('/crm/tasks/' + (crm ? 'crm-Deal' : list))
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const popup = page.locator('[data-visible-fields]')
  const brief = popup.getByRole('button', { name: 'Client brief', exact: true })
  await button('View options').click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  await expect(page.getByRole('group', { name: 'Top row' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByText('Check lyrics')).toHaveCount(0)
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  const remove = page.getByRole('menuitem', { name: 'Delete board' })
  const onlyBoard = async () => {
    await expect(button('Production')).toHaveAttribute('aria-pressed', 'true')
    await button('Board settings · Production').click()
    await expect(page.getByRole('menuitem', { name: 'Board settings' })).toBeVisible()
    await expect(remove).toHaveCount(0)
    await page.keyboard.press('Escape')
  }
  await onlyBoard()
  if (crm) {
    await page.route('**/api/web/records/PlanningResource/schema', route => route.fulfill({ json: {
      ...shared, object: 'PlanningResource', fields: { name: field('name') },
    } }))
    await page.route('**/api/web/records/PlanningResource/query', route => route.fulfill({ json: {
      items: [{ id: member, version: 1, values: { name: 'Studio A' } }],
    } }))
    await page.route('**/api/web/records/TaskBoard/' + primary.id, route => {
      const body = route.request().postDataJSON()
      expect(body).toEqual({ version: primary.version, values: { resources: [{ id: member }], autoBooking: true } })
      primary.version++
      return route.fulfill({ json: { ...primary, values: { ...primary.values, ...body.values } } })
    })
    await button('Board settings · Production').click()
    await page.getByRole('menuitem', { name: 'Board settings' }).click()
    const dialog = page.getByRole('dialog', { name: 'Boards' })
    const resources = dialog.getByRole('combobox', { name: 'Allowed resources' })
    await resources.click()
    await page.getByRole('option', { name: 'Studio A' }).click()
    await resources.press('Escape')
    await dialog.getByRole('switch', { name: 'Automatic booking' }).click()
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toHaveCount(0)
    expect(primary.version).toBe(4)
  }
  await expect(page.getByRole('heading', { name: 'Recording', exact: true })).toBeVisible()
  if (crm) await expect(page.locator('[data-column]').getByRole('textbox', { name: 'Add task' })).toHaveCount(0)
  await button('New board').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Board name' }).fill(extra.values.name)
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(button(extra.values.name)).toHaveAttribute('aria-pressed', 'true')
  await button(primary.values.name).click()
  await expect(page.getByRole('heading', { name: 'Recording', exact: true })).toBeVisible()
  await button(extra.values.name).click()
  await expect(page.getByRole('heading', { name: 'Review' })).toBeVisible()
  await button('View options').click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await expect(brief).toBeVisible()
  await expect(popup.getByRole('button', { name: /Private field|Other board/ })).toHaveCount(0)
  const boardSaved = page.waitForRequest('**/api/web/workspace/preferences')
  await popup.getByRole('button', { name: 'Take', exact: true }).click()
  expect((await boardSaved).postDataJSON().values['recordViews.Task'].tabs[extra.id].extra).toEqual(['schedule', 'take'])
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(button('Without a board')).toContainText('81')
  await expect(page.locator('[data-column="none"] [data-record]')).toHaveCount(0)
  expect(backlogReads).toBe(0)
  await expect(button('Without a board').locator('[data-lane-color]')).toBeVisible()
  await button('Without a board').click()
  const backlog = page.locator('[data-column="none"]')
  const lane = page.locator('[data-column="' + member + '"]')
  const card = page.locator('[data-record="' + task + '"]')
  await expect(backlog).toContainText(row.values.name)
  await expect(backlog).not.toContainText(row.values.take)
  await expect(card).toHaveAttribute('tabindex', '0')
  await expect(card.getByRole('button', { name: 'Add tag' })).toBeVisible()
  await expect(card.locator('footer [data-card-schedule]')).toBeEnabled()
  await expect(card.locator('footer')).not.toContainText(/\d/)
  await card.getByRole('button', { name: row.values.name }).dragTo(lane.locator('[data-items]'), { steps: 20 })
  await expect.poll(() => assigned).toBe(extra.id)
  await expect(lane).toContainText(row.values.name)
  await expect(lane).toContainText(row.values.take)
  expect(requested).toEqual(expect.arrayContaining(['take', 'tags', 'deadline']))
  await expect(card.locator('dt')).toHaveText(['Take'])
  await expect(card.locator('dd')).toHaveText(['Take 42'])
  await expect(card).not.toContainText(/Open|Review/)
  await expect(card.locator('footer [data-card-schedule]')).toBeEnabled()
  await expect(card.getByRole('button', { name: 'Add tag' })).toBeVisible()
  await expect(backlog).not.toContainText(row.values.name)
  await page.reload()
  await expect(button(extra.values.name)).toHaveAttribute('aria-pressed', 'true')
  await expect(lane).toContainText(row.values.take)
  await button('Board settings · Proofreading').click()
  await remove.click()
  const warning = page.getByRole('alertdialog')
  await expect(warning).toContainText('Without a board')
  const confirmBoard = warning.getByRole('button', { name: 'Delete board' })
  await expectDanger(confirmBoard, 'background-color')
  await confirmBoard.click()
  await expect(button(extra.values.name)).toHaveCount(0)
  await expect(backlog).toContainText(row.values.name)
  await expect(backlog).not.toContainText(row.values.take)
  await onlyBoard()
  await button('All boards').click()
  await expect(card).toContainText(row.values.name)
  await button('View options').click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await expect(brief).toBeVisible()
  await expect(popup.getByRole('button', { name: /Private field|Other board|Take/ })).toHaveCount(0)
  const allBoardsSaved = page.waitForRequest('**/api/web/workspace/preferences')
  await brief.click()
  const tabs = (await allBoardsSaved).postDataJSON().values['recordViews.Task'].tabs
  expect(tabs['task:boards:' + (crm ? 'crm-Deal' : list)].extra).toEqual(['schedule', 'brief'])
  expect(tabs.board).toBeUndefined()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(card).toContainText(row.values.brief)
  await page.getByRole('tab', { name: 'List', exact: true }).click()
  const listRow = page.getByRole('listitem').filter({ hasText: row.values.name })
  await expect(listRow.getByRole('button', { name: 'Dates and reminders' })).toBeVisible()
  await expect(listRow).not.toContainText(row.values.brief)
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  await expect(card).toContainText(row.values.brief)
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
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: true, actions },
    ...['Booking', 'Occupancy', 'PlanningResource'].map(object => ({ object, navigation: false, actions: ['read'] })),
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: {
    scope: { revision: 'r', acl: 1, cursor: 1, objects: ['Task'] }, items: [], sources: [{}],
  } }))
  await page.route('**/api/web/records/Task/query', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/tasks/all')
  const request = page.waitForRequest('**/api/web/presentation/calendar')
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Calendar' }).click()
  expect((await request).postDataJSON().sources[0]).toMatchObject({ object: 'Task', ...mapping })
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
  await expect(page.getByRole('menuitem', { name: 'Gantt and resources', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-shell=filters]').getByRole('button', { name: 'Next day' })).toBeVisible()
  await expect(page.locator('.calendar-all-day-row')).toHaveCSS('height', '55px')
  await page.getByRole('button', { name: 'Calendar actions' }).click()
  await page.getByRole('menuitem', { name: 'Arrange tasks' }).click()
  await expect(page.getByRole('complementary', { name: 'Arrange tasks' })).toBeVisible()
})

test('the task menu creates a private list, separates CRM actions and applies the week setting', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const lists: { id: string; version: number; values: { name: string; private: boolean } }[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    { object: 'TaskList', navigation: false, serviceOnly: true, personalListsOnly: true, actions: [...actions, 'delete'] },
    { object: 'Deal', navigation: true, label: 'Contracts', tasksEnabled: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema,
    fields: { ...schema.fields, deadline: field('deadline', 'datetime') } } }))
  await page.route('**/api/web/records/TaskList/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskList', fields: { name: field('name'), private: field('private', 'boolean') },
  } }))
  let refresh!: () => void
  const pending = new Promise<void>(resolve => { refresh = resolve })
  await page.route('**/api/web/records/TaskList/query', async route => {
    if (lists.length) await pending
    return route.fulfill({ json: { items: lists } })
  })
  await page.route('**/api/web/records/TaskList/capabilities', route => route.fulfill({ json: { revision: 'r',
    items: lists.map(({ id, version }) => ({ id, version, actions: [...actions, 'delete'] })),
  } }))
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
  await expect(group('CRM').getByRole('button', { name: /Add ·|Create/ })).toHaveCount(0)
  await menu.getByRole('button', { name: 'Week settings' }).click()
  const week = page.waitForRequest(req => req.url().endsWith('/tasks/query') && req.postDataJSON().weekStart === 'today')
  await page.getByRole('menuitem', { name: 'From today' }).click()
  expect((await week).postDataJSON()).toMatchObject({ scope: 'week', timeZone: expect.any(String) })
  await expect(group('Shared').getByRole('button', { name: /Add ·|Create/ })).toHaveCount(0)
  await page.getByRole('tab', { name: 'Week' }).click()
  await expect(page.getByRole('button', { name: 'From today', pressed: true })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: 'From today', pressed: true })).toBeVisible()
  const calendar = page.waitForRequest(req => req.url().endsWith('/tasks/query') &&
    req.postDataJSON().deadlineWeek && req.postDataJSON().weekStart === 'monday')
  await page.getByRole('button', { name: 'From the start of the week' }).click()
  expect((await calendar).postDataJSON()).toMatchObject({ scope: 'week', timeZone: expect.any(String) })
  await page.reload()
  await expect(page.getByRole('button', { name: 'From the start of the week', pressed: true })).toBeVisible()
  await group('Personal').getByRole('heading').hover()
  const add = group('Personal').getByRole('button')
  await expect(add).toHaveCount(1)
  await expect(add).toHaveAccessibleName('Add · Personal')
  await add.press('Enter')
  await expect(page.getByRole('menuitem')).toHaveText(['Folder', 'List'])
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  const label = group('Personal').getByRole('textbox', { name: 'Menu label' })
  await expect(label).toBeFocused()
  await expect(label).toHaveValue('')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await label.fill(' Research ')
  await label.press('Enter')
  await expect(page).toHaveURL('/crm/tasks/' + list)
  expect(lists).toHaveLength(1)
  refresh()
  await expect(group('Personal').getByRole('button', { name: 'Research', exact: true })).toBeVisible()
  await expect(page).toHaveURL('/crm/tasks/' + list)
  await page.reload()
  await expect(group('Personal').getByRole('button', { name: 'Research', exact: true })).toBeVisible()
  await page.route('**/api/web/records/TaskList/' + list + '/lifecycle-preview', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 1, action: 'delete' })
    return route.fulfill({ json: { total: 1, counts: { TaskList: 1 } } })
  })
  await group('Personal').getByRole('button', { name: 'List actions · Research' }).click()
  await expect(page.getByRole('menuitem')).toHaveText(['Rename', 'Delete'])
  const remove = page.getByRole('menuitem', { name: 'Delete', exact: true })
  await expectDanger(remove)
  await remove.click()
  const confirm = page.getByRole('alertdialog', { name: 'Move to trash' })
  await expect(confirm).toContainText('TaskList × 1')
  await expectDanger(confirm.getByRole('button', { name: 'Confirm' }), 'background-color')
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(page).toHaveURL('/crm/tasks/' + list)
  await group('CRM').getByRole('button', { name: 'List actions · Contracts' }).click()
  await expect(page.getByRole('menuitem', { name: /Rename/ })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Delete', exact: true })).toHaveCount(0)
})

test('the task menu creates shared entries independently, cancels empty edits and keeps the first click', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let personalOnly = true
  let allowFolder = true
  const folders: RecordRow[] = []
  const lists: RecordRow[] = []
  const keys: string[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] },
    { object: 'TaskList', navigation: false, serviceOnly: true, actions: ['read', 'create'], personalListsOnly: personalOnly },
    { object: 'TaskFolder', navigation: false, serviceOnly: true, actions: ['read', 'create'] },
    { object: 'Deal', navigation: true, label: 'Contracts', tasksEnabled: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/TaskList/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskList', fields: { name: field('name'), private: field('private', 'boolean') },
  } }))
  await page.route('**/api/web/records/TaskFolder/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskFolder', fields: { name: { ...field('name'), create: allowFolder } },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: { items: lists } }))
  await page.route('**/api/web/records/TaskFolder/query', route => route.fulfill({ json: { items: folders } }))
  await page.route('**/api/web/records/TaskFolder', route => {
    const request = route.request()
    expect(request.postDataJSON().values).toEqual({ name: 'Planning' })
    keys.push(request.headers()['idempotency-key'])
    if (keys.length === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    folders.push({ id: folder, version: 1, values: request.postDataJSON().values })
    return route.fulfill({ status: 201, json: folders[0] })
  })
  await page.route('**/api/web/records/TaskList', route => {
    const { values } = route.request().postDataJSON()
    expect(values).toEqual({ name: 'Campaign', private: false })
    lists.push({ id: list, version: 1, values })
    return route.fulfill({ status: 201, json: lists[0] })
  })
  await page.goto('/crm/tasks/all')
  const sidebar = page.locator('[data-shell=menu]')
  const group = sidebar.getByRole('group', { name: 'Shared', exact: true })
  const add = group.getByRole('button', { name: 'Add · Shared' })
  const label = group.getByRole('textbox', { name: 'Menu label' })
  const choose = async (kind: string) => {
    await add.click()
    await expect(page.getByRole('menuitem')).toHaveText([kind])
    await page.getByRole('menuitem', { name: kind }).click()
    await expect(label).toBeFocused()
  }
  await choose('Folder')
  await label.fill('Never saved')
  await label.press('Escape')
  await expect(label).toHaveCount(0)
  await choose('Folder')
  await label.fill('   ')
  // The target below the new row must not move away on pointer down.
  await sidebar.getByRole('button', { name: 'Contracts', exact: true }).click({ delay: 100 })
  await expect(page).toHaveURL('/crm/tasks/crm-Deal')
  await expect(label).toHaveCount(0)
  expect(keys).toHaveLength(0)
  await choose('Folder')
  await label.fill('Planning')
  await label.press('Enter')
  await expect(group.getByRole('alert')).toBeVisible()
  await expect(label).toHaveValue('Planning')
  await label.press('Enter')
  await expect(group.getByRole('button', { name: 'Planning' })).toBeVisible()
  expect(keys[0]).toBeTruthy()
  expect(keys).toEqual([keys[0], keys[0]])
  personalOnly = false
  allowFolder = false
  await page.reload()
  await expect(group.getByRole('button', { name: 'Planning' })).toBeVisible()
  await choose('List')
  await label.fill('Campaign')
  await sidebar.getByRole('button', { name: 'Today', exact: true }).click()
  await expect(group.getByRole('button', { name: 'Campaign' })).toBeVisible()
  await expect(page).toHaveURL('/crm/tasks/today')
  await page.reload()
  await expect(group.getByRole('button', { name: 'Campaign' })).toBeVisible()
  await expect(page).toHaveURL('/crm/tasks/today')
  expect(lists).toHaveLength(1)
})

async function managedTaskMenu(page: Page) {
  const folders: RecordRow[] = [
    { id: folder, version: 5, values: { name: 'Projects', position: 10 } },
    { id: previous, version: 4, values: { name: 'Read only', position: 50 } },
  ]
  const lists: RecordRow[] = [
    { id: list, version: 3, values: { name: 'Research', private: false, folderId: null, position: 20 } },
    { id: member, version: 7, values: { name: 'Design', private: false, folderId: null, position: 30 },
      ruleStates: { name: { editable: false } } },
  ]
  const writes: { id: string; version: number; values: object }[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    ...['Task', 'TaskList', 'TaskFolder'].map(object => ({ object, navigation: false, serviceOnly: true, actions: [...actions, 'delete'] })),
    { object: 'Deal', navigation: true, label: 'Contracts', tasksEnabled: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: { name: field('name') } } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  for (const object of ['TaskList', 'TaskFolder']) {
    const rows = object === 'TaskFolder' ? folders : lists
    await page.route('**/api/web/records/' + object + '/*', route => {
      const request = route.request()
      const id = request.url().split('/').at(-1)!
      if (id === 'schema') return route.fulfill({ json: { ...shared, object, fields: {
        name: field('name'), position: field('position', 'integer'),
        ...object === 'TaskList' && { private: field('private', 'boolean'), folder: relation('folder', 'TaskFolder') },
      } } })
      const body = request.postDataJSON()
      if (id === 'query') return route.fulfill({ json: { items: rows.map(row => {
        const parent = folders.find(folder => folder.id === row.values.folderId)
        return parent ? { ...row, values: { ...row.values, folderName: parent.values.name },
          relatedValues: { 'folder.position': parent.values.position } } : row
      }) } })
      if (id === 'capabilities') return route.fulfill({ json: { revision: 'r',
        items: rows.filter(row => body.ids.includes(row.id)).map(({ id, version }) =>
          ({ id, version, actions: id === previous ? ['read'] : [...actions, 'delete'] })),
      } })
      const row = rows.find(row => row.id === id)!
      expect(request.method()).toBe('PATCH')
      expect(request.headers()['idempotency-key']).toBeTruthy()
      expect(body.version).toBe(row.version)
      writes.push({ id, ...body })
      Object.assign(row.values, body.values)
      row.version++
      return route.fulfill({ json: row })
    })
  }
  await page.goto('/crm/tasks/all')
  const menu = page.locator('[data-shell=menu]')
  const button = (name: string) => menu.getByRole('button', { name, exact: true })
  await expect(button('List actions · Research')).toBeVisible()
  return { button, menu, writes }
}

test('the task menu renames a shared folder and list in place and preserves the next click and CRM aliases', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { button, menu, writes } = await managedTaskMenu(page)
  const input = menu.getByRole('textbox', { name: 'Menu label' })
  const rename = page.getByRole('menuitem', { name: 'Rename', exact: true })
  await expect(button('More · Projects')).toBeVisible()
  await expect(button('More · Read only')).toHaveCount(0)
  const projects = button('More · Projects')
  const origin = await projects.boundingBox()
  await projects.press('Enter')
  const popup = page.locator('[data-expanding-menu=vertical]')
  await expect(popup).toHaveCSS('animation-name', 'menu-unfold')
  await expect(rename).toHaveCSS('opacity', '1')
  expect(await projects.boundingBox()).toEqual(origin)
  await rename.click()
  await expect(input).toHaveValue('Projects')
  await input.fill('Cancelled')
  await input.press('Escape')
  await button('More · Projects').click()
  await rename.click()
  await input.fill(' Primary ')
  await button('List actions · Research').click()
  await expect(button('Primary')).toBeVisible()
  await expect(rename).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Folder and order' })).toHaveCount(0)
  await rename.click()
  await expect(input).toHaveValue('Research')
  await input.fill('Archive')
  await button('List actions · Design').click()
  await expect(button('List actions · Archive')).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Delete', exact: true })).toBeVisible()
  await expect(rename).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(button('List actions · Design')).toBeFocused()
  await button('List actions · Contracts').click()
  await expect(rename).toBeVisible()
  await rename.click()
  await input.fill('My deals')
  const saved = page.waitForResponse('**/workspace/preferences')
  await button('Inbox').click()
  await saved
  await expect(page).toHaveURL('/crm/tasks/inbox')
  await page.reload()
  for (const name of ['My deals', 'Primary', 'Archive']) await expect(button(name)).toBeVisible()
  expect(writes).toEqual([
    { id: folder, version: 5, values: { name: 'Primary' } },
    { id: list, version: 3, values: { name: 'Archive' } },
  ])
})

test('shared lists and folders move by keyboard, menu and drag with no access changes', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { button, menu, writes } = await managedTaskMenu(page)
  const shared = menu.getByRole('group', { name: 'Shared', exact: true })
  const labels = shared.getByRole('button', { name: /^(Projects|Read only|Research|Design)$/ })
  await expect(button('Projects')).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowDown/)
  await expect(button('Read only')).not.toHaveAttribute('aria-keyshortcuts')
  await button('Projects').press('Shift+ArrowDown')
  await expect(labels).toHaveText(['Research', 'Projects', 'Design', 'Read only'])
  await expect(button('Design')).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowRight/)
  await button('Design').press('Shift+ArrowRight')
  await expect.poll(() => writes.length).toBe(2)
  await expect(button('Design')).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowLeft/)
  await button('Projects').click()
  await expect(button('Design')).toBeHidden()
  const research = button('Research')
  await research.hover()
  await expect(research).toHaveCSS('cursor', 'pointer')
  await page.mouse.down()
  await expect(research).toHaveCSS('cursor', 'pointer')
  const box = (await research.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 8, { steps: 4 })
  await expect(page.locator('[data-menu-preview]')).toBeVisible()
  await expect(page.locator('body')).toHaveCSS('cursor', 'grabbing')
  await page.keyboard.press('Escape')
  await expect(research).toHaveCSS('cursor', 'pointer')
  await page.mouse.up()
  expect(writes).toHaveLength(2)
  await research.dragTo(button('Projects'))
  await expect(button('Design')).toBeVisible()
  await expect(button('Research')).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowLeft/)
  await button('Research').press('Shift+ArrowLeft')
  await expect(labels).toHaveText(['Projects', 'Design', 'Research', 'Read only'])
  await expect(button('List actions · Design')).toBeVisible()
  await button('List actions · Design').click()
  await page.getByRole('menuitem', { name: 'Move to top level' }).click()
  await expect.poll(() => writes.length).toBe(5)
  await expect(button('Design')).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowUp/)
  await button('Projects').click()
  await expect(labels).toHaveCount(4)
  await page.reload()
  await expect(labels).toHaveCount(4)
  expect(writes).toEqual([
    { id: folder, version: 5, values: { position: expect.any(Number) } },
    { id: member, version: 7, values: { folderId: folder } },
    { id: list, version: 3, values: { folderId: folder, position: expect.any(Number) } },
    { id: list, version: 4, values: { folderId: null } },
    { id: member, version: 8, values: { folderId: null, position: expect.any(Number) } },
  ])
})

test('the task menu keeps personal order per user, reorders writable shared lists and keeps filters and CRM sources fixed', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const rows = [
    { id: list, version: 3, values: { name: 'Research', private: true, position: 10 } },
    { id: folder, version: 7, values: { name: 'Design', private: true, position: 20 } },
    { id: previous, version: 2, values: { name: 'Sales', private: false, position: 10 } },
    { id: task, version: 1, values: { name: 'Launch', private: false, position: 1, folderId: folder, folderName: 'Projects' },
      relatedValues: { 'folder.position': 15 } },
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
      items: rows.map(({ id, version }) => ({ id, version, actions: id === previous || id === folder ? ['read'] : actions })),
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
  const personalOrders = () => iam.requests.filter(req => req.url().endsWith('/workspace/preferences'))
    .map(req => req.postDataJSON().values.taskNavigation.personal.map((item: { id: string }) => item.id))
  await expect.poll(personalOrders).toEqual([[folder, list]])
  await expect(personal).toHaveText(['Design', 'Research'])
  await expect(page).toHaveURL('/crm/tasks/all')
  await page.reload()
  await expect(design).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowDown/)
  await expect(personal).toHaveText(['Design', 'Research'])
  await design.press('Shift+ArrowDown')
  await expect(personal).toHaveText(['Research', 'Design'])
  await expect(button('Logistics')).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowUp/)
  await expect(button('Launch')).not.toHaveAttribute('aria-keyshortcuts')
  await button('Logistics').press('Shift+ArrowUp')
  await expect(sharedLists).toHaveText(['Logistics', 'Sales'])
  await expect(button('Logistics')).toHaveAttribute('aria-keyshortcuts', /Shift\+ArrowDown/)
  conflict = true
  await button('Logistics').press('Shift+ArrowDown')
  await expect(page.getByRole('alert')).toContainText('The data has changed')
  await expect(sharedLists).toHaveText(['Logistics', 'Sales'])
  expect(personalOrders()).toEqual([[folder, list], [list, folder]])
  expect(writes).toEqual([member, member])
  await expect(page).toHaveURL('/crm/tasks/all')
})

test('a CRM task list offers only full creation with the chosen record and assignee', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    { object: 'Deal', label: 'Sessions', navigation: true, actions, tasksEnabled: true },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [], total: 0 } }))
  await page.route('**/api/web/records/Deal/schema', route => route.fulfill({ json: {
    ...shared, object: 'Deal', fields: { name: field('name') },
  } }))
  await page.route('**/api/web/records/Deal/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 3, values: { name: 'Session 4' } }],
  } }))
  await page.route('**/api/web/records/Task/layouts/{compact,create}', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Task/drafts', route => route.fulfill({ json: { id: task, revision: 1, values: {} } }))
  const taskContext = { object: 'Deal', id: list }
  const draft = { id: task, revision: 1, values: {} }
  await page.route('**/api/web/records/User/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({ candidateField: 'assignee',
      source: { object: 'Task', id: task, draftRevision: draft.revision, taskPlacement: { taskContext } } })
    return route.fulfill({ json: { items: [{ id: member, version: 1, values: { name: 'Anna' } }] } })
  })
  await page.route('**/api/web/records/Task/drafts/' + task, route => {
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON()
      expect(patch.revision).toEqual(draft.revision)
      Object.assign(draft.values, patch.values)
      draft.revision++
    }
    return route.fulfill({ json: draft })
  })
  let saved: object | undefined
  await page.route('**/api/web/records/Task/drafts/' + task + '/save', route => {
    saved = route.request().postDataJSON()
    return route.fulfill({ json: { id: task, version: 1, values: draft.values } })
  })
  await page.goto('/crm/tasks/crm-Deal')
  const create = page.locator('[data-shell=views]').getByRole('button', { name: 'New record' })
  await expect(create).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Add task' })).toHaveCount(0)
  await create.click()
  const entry = page.locator('[data-card-title]').getByRole('textbox')
  await entry.fill('Check vocal')
  await page.getByRole('combobox', { name: 'CRM link' }).click()
  await page.getByRole('option', { name: /Session 4/ }).click()
  await page.getByRole('combobox', { name: 'Assignee' }).click()
  await page.getByRole('option', { name: 'Anna' }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => saved).toBeDefined()
  expect(saved).toEqual({ revision: draft.revision, taskContext })
  expect(draft.values).toEqual({ name: 'Check vocal', assigneeId: member })
})

test('a private list uses quick task drafts, predecessor deltas and completion result', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const path = '/api/web/records'
  const values: Record<string, unknown> = {}
  const checks: string[][] = []
  const other = { id: previous, version: 1, values: { name: 'Reference', status: 'open' } }
  let version = 0
  let deltas = 0
  let unavailable: 'page' | 'rights' | undefined = 'page'
  let discarded = 0
  let proposal: object | undefined
  const projected = () => ({ id: task, version, values, ruleStates: { status: { requiresOutcome: version === 2 } }, relationAccess: { list: { canOpen: true }, assignee: { canOpen: true } } })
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
      case 'POST ' + path + '/TaskList/capabilities':
        return send({ revision: 'r', items: [{ id: list, version: 3, actions }] })
      case 'POST ' + path + '/TaskList/query':
        if (req.postDataJSON().id === list) {
          expect(req.postDataJSON().fields).toContain('members')
          return send({ items: [{ id: list, version: 3, values: { name: 'Production', private: true, members: [{ id: member }] } }] })
        }
        return send({ items: [{ id: list, version: 3, values: { name: 'Production', private: true } }] })
      case 'GET ' + path + '/TaskFolder/schema': return send({ ...shared, object: 'TaskFolder', fields: { name: field('name') } })
      case 'POST ' + path + '/TaskFolder/query': return send({ items: [{ id: folder, version: 1, values: { name: 'Art studio' } }] })
      case 'POST ' + path + '/TaskFolder/capabilities':
        expect(req.postDataJSON()).toEqual({ ids: [folder] })
        return send({ revision: 'r', items: [{ id: folder, version: 1, actions }] })
      case 'POST ' + path + '/Task/drafts':
        expect(key).toBeTruthy()
        return send({ id: task, revision: 1, values: {} })
      case 'DELETE ' + path + '/Task/drafts/' + task:
        expect(new URL(req.url()).searchParams.get('revision')).toBe('1')
        discarded++
        return route.fulfill({ status: 204 })
      case 'PATCH ' + path + '/Task/drafts/' + task:
        expect(req.postDataJSON()).toEqual({ revision: 1, values: { name: 'Send designs', listId: list } })
        Object.assign(values, req.postDataJSON().values)
        return send({ id: task, revision: 2, values })
      case 'POST ' + path + '/Task/drafts/' + task + '/save':
        expect(key).toBeUndefined()
        expect(req.postDataJSON()).toEqual({ revision: 2 })
        Object.assign(values, { status: 'open', listName: 'Production', assigneeName: 'Anna', predecessors: [
          { name: 'Restricted task', canOpen: false }, { id: folder, name: 'Old brief', canOpen: true },
        ] })
        version = 1
        return send(projected())
      case 'POST ' + path + '/Task/capabilities':
        checks.push(req.postDataJSON().ids)
        if (unavailable === 'rights') return route.fulfill({ status: 503, json: { error: 'unavailable' } })
        return send({ revision: 'r', items: [{ id: task, version, actions }, { ...other, actions }]
          .filter(row => req.postDataJSON().ids.includes(row.id)) })
      case 'POST ' + path + '/Task/query':
        if (req.postDataJSON().id === task) {
          expect(req.postDataJSON().limit).toBe(1)
          expect(req.postDataJSON().fields.length).toBeLessThan(Object.keys(schema.fields).length)
          return send({ items: [projected()] })
        }
        expect(req.postDataJSON()).toMatchObject({ candidateField: 'predecessors', source: { object: 'Task', id: task } })
        return send({ items: [{ id: previous, version: 2, values: { name: 'Approve draft' } },
          { id: member, version: 1, values: { name: 'Check lyrics' } }] })
      case 'POST /api/web/tasks/query':
        if (version === 2 && unavailable === 'page') return route.fulfill({ status: 503, json: { error: 'unavailable' } })
        expect(req.postDataJSON()).toMatchObject({ scope: 'list', id: list })
        expect(req.postDataJSON().fields).not.toContain('outcome')
        return send({ items: version ? [projected(), other] : [], total: version ? 2 : 0 })
      case 'POST ' + path + '/Task/' + task + '/relations/predecessors/delta':
        deltas++
        expect(key).toBeTruthy()
        expect(req.postDataJSON()).toEqual({ version, add: [{ object: 'Task', id: previous }, { object: 'Task', id: member }],
          remove: [{ object: 'Task', id: folder }] })
        values.predecessors = [{ name: 'Restricted task', canOpen: false }, { id: previous, name: 'Approve draft', canOpen: true },
          { id: member, name: 'Check lyrics', canOpen: true }]
        version++
        return send(projected())
      case 'POST /api/web/tasks/preview':
        expect(key).toBeUndefined()
        proposal = req.postDataJSON()
        expect(proposal).toEqual({ changes: [{ id: task, version, values: { status: 'completed', outcome: 'Delivered' } }] })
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
  await expect(button('Task settings')).toHaveCount(0)
  await expect(page.locator('[data-shell=menu]').getByRole('button', { name: 'Art studio', exact: true })).toBeVisible()
  const entry = page.getByRole('textbox', { name: 'Add task' })
  await expect(entry).toHaveAttribute('placeholder', 'Add task')
  await entry.fill('Not ready')
  await entry.press('Escape')
  await expect(entry).toHaveValue('')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(discarded).toBe(1)
  await entry.fill('Send designs')
  await expect(button('More task settings')).toHaveCount(0)
  await expect(entry).toBeFocused()
  await expect(entry.locator('..')).toHaveCSS('outline-style', 'none')
  await expect(entry.locator('xpath=ancestor::form')).not.toHaveCSS('box-shadow', 'none')
  await button('Add').click()
  const created = page.getByRole('listitem').filter({ hasText: 'Send designs' })
  await expect(created).toBeVisible()
  await expect(created).not.toContainText('Anna')
  await expect(created.getByRole('checkbox', { name: 'Complete task · Send designs' })).not.toBeChecked()
  await button('Task actions · Send designs').click()
  await page.getByRole('menuitem', { name: 'Dependencies' }).click()
  await page.getByText('Old brief', { exact: true }).hover()
  await button('Remove Old brief').click()
  await page.getByRole('combobox', { name: 'Blocking tasks' }).click()
  await page.getByRole('option', { name: 'Approve draft' }).click()
  await page.getByRole('option', { name: 'Check lyrics' }).click()
  await expect(page.getByRole('link', { name: 'Approve draft' })).toBeVisible()
  await page.getByRole('dialog').getByText('Close', { exact: true }).click()
  await expect.poll(() => version).toBe(2)
  const retry = page.getByRole('dialog').getByRole('button', { name: 'Retry' })
  await expect(retry).toBeVisible()
  unavailable = 'rights'
  const denied = page.waitForResponse(response => response.url().endsWith('/Task/capabilities') && response.status() === 503)
  await retry.click()
  await denied
  await expect(retry).toBeVisible()
  unavailable = undefined
  await retry.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(deltas).toBe(1)
  const before = checks.length
  await button('Task actions · Send designs').click()
  await page.getByRole('menuitem', { name: 'Complete task' }).click()
  await page.getByRole('textbox', { name: 'Result' }).fill('Delivered')
  await button('Cancel').click()
  await expect(page.getByRole('alertdialog', { name: 'Leave without saving changes?' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('textbox', { name: 'Result' })).toHaveValue('Delivered')
  expect(discarded).toBe(1)
  await button('Save').click()
  await expect(created).toBeHidden()
  await button('Completed').click()
  await expect(created.getByRole('checkbox', { name: 'Reopen task · Send designs' })).toBeChecked()
  await expect(created.locator('[data-record-title]')).toHaveCSS('text-decoration-line', 'line-through')
  await expect(created.getByRole('checkbox', { name: 'Reopen task · Send designs' })).toBeEnabled()
  expect(version).toBe(3)
  expect(checks.slice(before)).toEqual([[task]])
})

test('task list drops save the server order and parent together and survive a reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await columnWorkspace(page)
  type Change = { id: string; version: number; values: { position?: number; parentTaskId?: string | null } }
  const rows = [task, previous, member].map((id, i) => ({
    id, version: 3, values: { name: ['First', 'Second', 'Third'][i], listId: list, status: 'open',
      category: i ? 'Review' : 'Production', parentTaskId: null as string | null, position: 10 * (i + 1) },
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
        category: { ...field('category', 'enum'), settings: { label: 'Category', options: ['Production', 'Review'] } },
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
  await expect(third).toHaveAttribute('tabindex', '0')
  await expect(item(previous)).not.toHaveAttribute('tabindex')
  const from = (await third.boundingBox())!
  const secondBounds = (await item(previous).boundingBox())!
  const to = (await first.boundingBox())!
  await page.mouse.move(from.x + 5, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(from.x + 22, from.y + from.height / 2, { steps: 4 })
  await expect(page.locator('[data-row-preview]')).toBeVisible()
  await page.mouse.move(to.x + 40, secondBounds.y + 2, { steps: 10 })
  await page.mouse.up()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => commits).toBe(1)
  expect(preview).toEqual([{ id: member, version: 3, values: { position: 15 } }])
  await expect.poll(order).toEqual([task, member, previous])
  await expect(third).toHaveAttribute('tabindex', '0')
  await third.press('Space')
  await page.keyboard.press('ArrowRight')
  await expect(third).toHaveAttribute('data-parent', task)
  const checkX = async (row: Locator) => (await row.getByRole('checkbox').boundingBox())!.x
  await expect.poll(async () => await checkX(third) - await checkX(first)).toBe(14)
  await page.keyboard.press('Enter')
  await expect.poll(() => commits).toBe(2)
  expect(preview).toEqual([{ id: member, version: 4, values: { parentTaskId: task } }])
  await expect(third).toHaveAttribute('data-parent', task)
  await page.reload()
  await expect(third).toHaveAttribute('data-parent', task)
  expect(await order()).toEqual([task, member, previous])
  expect(commits).toBe(2)
  const parent = item(task)
  await expect(parent.getByRole('checkbox', { name: 'Complete task · First' })).not.toBeChecked()
  await expect(parent.getByText('Open', { exact: true })).toHaveCount(0)
  const branch = parent.getByRole('button', { name: 'Collapse subtasks First · 0/1' })
  const checkbox = parent.getByRole('checkbox').locator(':scope > span')
  await expect(branch).toBeVisible()
  expect((await branch.boundingBox())!.x).toBeCloseTo((await checkbox.boundingBox())!.x, 0)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Show flat list' }).click()
  await expect(third).not.toHaveAttribute('data-parent')
  await expect(item(previous)).not.toHaveAttribute('tabindex')
  await third.press('Space')
  await page.keyboard.press('ArrowDown')
  await expect.poll(order).toEqual([task, previous, member])
  await page.keyboard.press('Enter')
  await expect.poll(() => commits).toBe(3)
  expect(preview).toEqual([{ id: member, version: 5, values: { position: expect.any(Number) } }])
  await expect.poll(order).toEqual([task, previous, member])
  expect(rows[2].values.parentTaskId).toBe(task)
  expect(commits).toBe(3)

  // The child is displayed as a root in Review. Reordering that group
  // must not detach the link to its parent in Production.
  const options = page.getByRole('button', { name: 'View options' })
  await options.click()
  await page.getByRole('menuitem', { name: 'Show hierarchy' }).click()
  await expect(third).toHaveAttribute('data-parent', task)
  await options.click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = page.getByRole('dialog', { name: 'Configure' })
  await settings.getByRole('combobox', { name: 'Group by' }).click()
  await page.getByRole('option', { name: 'Category' }).click()
  await settings.getByRole('button', { name: 'Apply' }).click()
  await expect(page.getByRole('region', { name: 'Review' }).getByRole('listitem')).toHaveCount(2)
  await expect(third).toHaveAttribute('aria-level', '1')
  await expect(third).toHaveAttribute('tabindex', '0')
  await expect(item(previous)).not.toHaveAttribute('tabindex')
  await third.press('Space')
  await page.keyboard.press('ArrowUp')
  await expect.poll(order).toEqual([task, member, previous])
  await page.keyboard.press('Enter')
  await expect.poll(() => commits).toBe(4)
  expect(preview).toEqual([{ id: member, version: 6, values: { position: expect.any(Number) } }])
  await expect.poll(order).toEqual([task, member, previous])
  expect(rows[2].values.parentTaskId).toBe(task)
  expect(commits).toBe(4)
})

type TaskCardRow = { id: string; version: number; values: { name: string } }
async function liveTaskCard(page: Page, row: TaskCardRow, fields: typeof schema.fields, others: TaskCardRow[] = []) {
  const send = new Set<() => void>()
  await routeLive(page, ws => {
    let count = 0
    let active = row
    const emit = () => ws.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: 1, cursor: ++count,
      page: { items: [active], order: [active.id], total: 1, nextCursor: '' } }))
    ws.onMessage(message => {
      if (count) return
      const { id } = JSON.parse(String(message))
      active = others.find(item => item.id === id) ?? row
      emit()
    })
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

test('choosing successive CRM tasks keeps one panel and closes straight to the original list', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 1600, height: 900 })
  const rows = [task, previous, member].map((id, index) => ({ id, version: 1, values: { name: 'Review ' + index, status: 'open' } }))
  await liveTaskCard(page, rows[0], schema.fields, rows.slice(1))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', serviceOnly: true, navigation: false, actions },
    { object: 'Order', navigation: true, actions, tasksEnabled: true },
  ] } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: {
    items: route.request().postDataJSON().scope === 'crm' ? rows : [],
  } }))
  await page.route('**/api/web/records/Task/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: { revision: 'r',
    items: rows.filter(row => route.request().postDataJSON().ids.includes(row.id)).map(({ id, version }) => ({ id, version, actions })),
  } }))
  await page.goto('/crm/tasks/crm-Order')
  const panel = page.locator('[data-record-panel]')
  const open = async (row: typeof rows[number]) => {
    await page.locator('li[data-record="' + row.id + '"]').getByRole('button', { name: row.values.name, exact: true }).click()
    await expect(page).toHaveURL('/crm/Task/record/' + row.id)
    await expect(panel.locator('[data-card-title] textarea').last()).toHaveValue(row.values.name)
  }
  await open(rows[0])
  await expect(panel).toHaveCSS('transform', 'none')
  const frame = await panel.elementHandle()
  for (const row of rows.slice(1)) {
    await open(row)
    await expect(panel).toHaveCount(1)
    expect(await frame!.evaluate(element => element.isConnected)).toBe(true)
  }
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/tasks/crm-Order')
  await expect(panel).toHaveCount(0)
})

test('a filtered task rolls back on a private refusal and opens an accessible blocker after a competing edit', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const parent = { id: previous, version: 3, values: { name: 'Print', status: 'open' } }
  const blocker = { id: task, version: 4, values: { name: 'Review proofs', status: 'open' } }
  await liveTaskCard(page, blocker, schema.fields)
  await page.route('**/api/web/records/Task/capabilities', route => {
    const { ids } = route.request().postDataJSON()
    return route.fulfill({ json: { revision: 'r', items: [parent, blocker].filter(row => ids.includes(row.id))
      .map(({ id, version }) => ({ id, version, actions })) } })
  })
  const reads: string[] = []
  await page.route('**/api/web/tasks/query', route => {
    const { scope, id } = route.request().postDataJSON()
    reads.push(scope)
    if (scope === 'mine') return route.fulfill({ json: { items: [parent] } })
    if (scope === 'subtree') return route.fulfill({ json: { items: [], total: 0 } })
    expect(id).toBe(parent.id)
    expect(['openChildren', 'openPredecessors']).toContain(scope)
    return route.fulfill({ json: { items: scope === 'openChildren' ? [] : [blocker] } })
  })
  let resume!: () => void
  const slow = new Promise<void>(resolve => { resume = resolve })
  const commands: string[] = []
  await page.route('**/api/web/tasks/{preview,apply}', async route => {
    const op = route.request().url().endsWith('/preview') ? 'preview' : 'apply'
    commands.push(op)
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: parent.id, version: 3, values: { status: 'completed' } }] })
    if (commands.length === 1) {
      await slow
      return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [{ code: 'task_parent' }] } })
    }
    if (op === 'apply') return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [{ code: 'task_dependency' }] } })
    return route.fulfill({ json: { items: [{ ...parent, version: 4, values: { status: 'completed' } }] } })
  })
  await page.goto('/crm/tasks/mine')
  const check = page.getByRole('checkbox', { name: 'Complete task · Print' })
  const title = page.getByRole('button', { name: 'Print', exact: true })
  await check.click()
  const pending = page.getByRole('checkbox', { name: 'Reopen task · Print' })
  await expect(pending).toHaveAttribute('aria-busy', 'true')
  await expect(pending).toBeChecked()
  await expect(title).toHaveCSS('text-decoration-line', 'line-through')
  expect(reads).toEqual(['mine'])
  resume()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Complete or cancel the open subtasks first.')
  await expect.poll(() => [...new Set(reads)]).toEqual(['mine', 'openChildren'])
  await expect(alert.getByRole('status')).toHaveCount(0)
  await expect(alert.getByRole('link')).toHaveCount(0)
  expect(commands).toEqual(['preview'])
  await expect(check).not.toBeChecked()
  await expect(title).toHaveCSS('text-decoration-line', 'none')
  await check.click()
  const link = alert.getByRole('link', { name: 'Review proofs' })
  await expect(link).toHaveAttribute('href', '/crm/Task/record/' + task)
  expect(commands).toEqual(['preview', 'preview', 'apply'])
  await expect(check).toBeEnabled()
  await expect(check).not.toBeChecked()
  await expect(title).toHaveCSS('text-decoration-line', 'none')
  await link.click()
  await expect(page).toHaveURL('/crm/Task/record/' + task)
  await expect(page.locator('[data-card-title]').getByRole('textbox')).toHaveValue('Review proofs')
})

test('closing a card after a dependency delta refreshes both tasks before the first reopen without a socket update', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const done = { id: previous, version: 3, values: { name: 'Approved', status: 'completed' } }
  const linked = { id: previous, name: done.values.name, canOpen: true }
  const hidden = { name: 'Restricted task', canOpen: false }
  const row = { id: task, version: 8, values: { name: 'Delivery', status: 'open', predecessors: [hidden, linked] } }
  const untouched = { id: member, version: 1, values: { name: 'Unrelated', status: 'open' } }
  const checks: string[][] = []
  await liveTaskCard(page, row, schema.fields)
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: {
    items: route.request().postDataJSON().scope === 'all' ? [row, done, untouched] : [],
  } }))
  let authorized = false
  await page.route('**/api/web/records/Task/capabilities', async route => {
    const { ids } = route.request().postDataJSON()
    checks.push(ids)
    const items = [row, done, untouched].filter(item => ids.includes(item.id)).map(({ id, version }) => ({ id, version, actions }))
    if (ids.includes(previous) && done.version === 4) authorized = true
    return route.fulfill({ json: { revision: 'r', items } })
  })
  await page.route('**/api/web/records/Task/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/Task/' + task + '/relations/predecessors/delta', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 8, add: [], remove: [{ object: 'Task', id: previous }] })
    row.values.predecessors = [hidden]
    row.version++
    done.version++
    return route.fulfill({ json: row })
  })
  const writes: unknown[] = []
  await page.route('**/api/web/tasks/apply', route => {
    writes.push({ ...route.request().postDataJSON(), authorized })
    done.values.status = 'open'
    done.version++
    return route.fulfill({ json: { items: [done] } })
  })
  await page.goto('/crm/tasks/all')
  await expect(page.getByRole('button', { name: 'Task actions · Delivery' })).toBeVisible()
  await page.getByRole('button', { name: 'Delivery', exact: true }).click()
  const card = page.getByRole('region', { name: 'Record' })
  await card.locator('[data-placement=predecessors] .tag-frame').last().hover()
  await card.getByRole('button', { name: 'Remove Approved' }).click()
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(() => authorized).toBe(true)
  expect(checks).toEqual([[task, previous, member], [task, previous]])
  await page.getByRole('button', { name: 'Completed', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Reopen task · Approved' }).click()
  await expect.poll(() => writes).toEqual([{ authorized: true, changes: [{ id: previous, version: 4, values: { status: 'open' } }] }])
})

test('completed tasks show their state above the title and the list only deletes authorized rows', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const done = { id: task, version: 3, values: { name: 'Delivered', status: 'completed' } }
  const root = { id: previous, version: 8, values: { name: 'Commission', status: 'open', isCrmRoot: true } }
  const writable = [...actions, 'delete']
  let deleted = false
  const refresh = await liveTaskCard(page, done, schema.fields)
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', actions: writable, serviceOnly: true, navigation: false },
  ] } }))
  await page.route('**/api/web/tasks/query', route => {
    const query = route.request().postDataJSON()
    if (query.scope === 'subtree') return route.fulfill({ json: { items: [], total: 0 } })
    expect(query.scope).toBe('all')
    return route.fulfill({ json: { items: deleted ? [root] : [root, done] } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => {
    const { ids } = route.request().postDataJSON()
    return route.fulfill({ json: { revision: 'r', items: [root, done].filter(row => ids.includes(row.id))
      .map(({ id, version }) => ({ id, version, actions: id === root.id ? actions : writable })) } })
  })
  const path = '**/api/web/records/Task/' + task
  const mutations: string[] = []
  let save!: () => void
  const firstWrite = new Promise<void>(resolve => { save = resolve })
  let saveHeader!: () => void
  const secondWrite = new Promise<void>(resolve => { saveHeader = resolve })
  await page.route('**/api/web/tasks/{preview,apply}', async route => {
    const operation = route.request().url().endsWith('/apply') ? 'apply' : 'preview'
    const current = mutations.length < 2 ? root : done
    const status = current === root ? 'completed' : 'open'
    mutations.push(operation)
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: current.id, version: current.version, values: { status } }] })
    const next = { ...current, version: current.version + 1, values: { ...current.values, status } }
    if (operation === 'apply') {
      expect(route.request().headers()['idempotency-key']).toBeTruthy()
      await (current === root ? firstWrite : secondWrite)
      Object.assign(current, next)
      if (current === done) refresh()
    }
    return route.fulfill({ json: { items: [next] } })
  })
  await page.route(path + '/lifecycle-preview', route => {
    expect(route.request().postDataJSON()).toEqual({ version: done.version, action: 'delete' })
    return route.fulfill({ json: { total: 1, counts: { Task: 1 } } })
  })
  await page.route(path + '?version=*', route => {
    expect(route.request().method()).toBe('DELETE')
    expect(new URL(route.request().url()).searchParams.get('version')).toBe(String(done.version))
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    deleted = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/tasks/all')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const remove = page.getByRole('menuitem', { name: 'Delete', exact: true })
  await button('Completed').click()
  await button('Task actions · Commission').click()
  await expect(page.getByRole('menuitem', { name: 'Complete task' })).toBeVisible()
  await expect(remove).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('checkbox', { name: 'Complete task · Commission' }).click()
  const commission = page.getByRole('checkbox', { name: 'Reopen task · Commission' })
  await expect.poll(() => mutations).toEqual(['preview', 'apply'])
  await expect(commission).toBeChecked()
  await expect(commission).toBeDisabled()
  await expect(commission).toHaveAttribute('aria-busy', 'true')
  await expect(commission.locator('.tabler-icon-check')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Reopen task · Delivered' })).toBeEnabled()
  await expect(button('Commission')).toHaveCSS('text-decoration-line', 'line-through')
  save()
  await expect(commission).toBeEnabled()
  await expect(commission).toBeChecked()
  await expect(button('Commission')).toHaveCSS('text-decoration-line', 'line-through')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).toHaveURL('/crm/tasks/all')
  await button(done.values.name).click()
  const card = page.getByRole('region', { name: 'Record' })
  const status = card.locator('[data-card-timing]').getByRole('checkbox', { name: 'Reopen task' })
  await status.click({ trial: true })
  await expect(status).toBeInViewport({ ratio: 1 })
  await expect(status).toBeChecked()
  await expect(status.locator(':scope > span')).toHaveCSS('width', '14px')
  await expect(status.locator(':scope > span')).toHaveCSS('height', '14px')
  // Measure every edge in one frame, including while the card slides in.
  const { before, after, offset, above } = await card.evaluate(panel => {
    const bounds = (selector: string) => panel.querySelector(selector)!.getBoundingClientRect()
    const mark = bounds('[data-card-timing] [role=checkbox] > span')
    const title = bounds('[data-card-title]')
    return { before: mark.left - bounds('[data-card-timing]').left, after: bounds('[data-card-divider]').left - mark.right,
      offset: mark.left - title.left, above: title.top - mark.bottom }
  })
  expect(before).toBeCloseTo(after, 0)
  expect(above).toBeGreaterThanOrEqual(0)
  expect(offset).toBeLessThan(32)
  await status.click()
  const complete = card.locator('[data-card-timing]').getByRole('checkbox', { name: 'Complete task' })
  const listed = page.getByRole('checkbox', { name: 'Complete task · Delivered' })
  for (const control of [complete, listed]) {
    await expect(control).toBeDisabled()
    await expect(control).not.toBeChecked()
    await expect(control).toHaveAttribute('aria-busy', 'true')
  }
  await expect(commission).toBeEnabled()
  saveHeader()
  await expect(complete).toBeEnabled()
  await expect(complete).not.toBeChecked()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(mutations).toEqual(['preview', 'apply', 'apply'])
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(card).toBeHidden()
  await expect(page.getByRole('checkbox', { name: 'Complete task · Delivered' })).not.toBeChecked()
  await button('Task actions · Delivered').click()
  await remove.click()
  const confirmation = page.getByRole('alertdialog', { name: 'Move to trash' })
  await expect(confirmation).toContainText('Task × 1')
  expect(deleted).toBe(false)
  await confirmation.getByRole('button', { name: 'Confirm' }).click()
  await expect(button(done.values.name)).toHaveCount(0)
  expect(deleted).toBe(true)
  await expect(button(root.values.name)).toBeVisible()
})

test('a cancelling column rolls back the card and links only authorized blockers', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const fields = { ...schema.fields,
    status: { ...schema.fields.status, settings: { options: ['open', 'completed', 'cancelled'] } }, board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage') }
  const row = { id: task, version: 3, values: { name: 'Print', status: 'open', boardId: folder,
    boardName: 'Production', stageId: previous, stageName: 'Review' },
    ruleStates: { status: { requiresOutcome: true, optionKeys: ['open', 'completed', 'cancelled'] } } }
  const refresh = await liveTaskCard(page, row, fields)
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  await page.route('**/api/web/records/TaskStage/query', route => route.fulfill({ json: { items: [
    { id: previous, version: 1, values: { name: 'Review', boardId: folder, outcome: 'open' } },
    { id: list, version: 1, values: { name: 'Approved', boardId: folder, outcome: 'completed' } },
    { id: member, version: 1, values: { name: 'Rejected', boardId: folder, outcome: 'cancelled' } },
  ] } }))
  await page.route('**/api/web/tasks/query', route => {
    const { scope, id } = route.request().postDataJSON()
    if (scope !== 'openChildren') return route.fulfill({ json: { items: [] } })
    expect(id).toBe(task)
    return route.fulfill({ json: { items: [{ id: list, version: 1, values: { name: 'Export proofs', status: 'open' } }] } })
  })
  const commands: string[] = []
  let resume!: () => void
  const slow = new Promise<void>(resolve => { resume = resolve })
  await page.route('**/api/web/tasks/{preview,apply}', async route => {
    const op = route.request().url().endsWith('/preview') ? 'preview' : 'apply'
    commands.push(op)
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: task, version: 3, values: { stageId: member } }] })
    if (commands.length === 1) {
      await slow
      return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [{ code: 'task_parent' }] } })
    }
    const next = { ...row, version: 4, values: { ...row.values, stageId: member, stageName: 'Rejected', status: 'cancelled' } }
    if (op === 'apply') {
      expect(route.request().headers()['idempotency-key']).toBeTruthy()
      Object.assign(row, next)
      refresh()
    }
    return route.fulfill({ json: { items: [next] } })
  })
  await page.goto('/crm/Task/record/' + task)
  const status = page.getByRole('combobox', { name: 'Status', exact: true })
  await expect(page.getByRole('checkbox', { name: 'Complete task' })).toBeEnabled()
  await status.click()
  await page.getByRole('option', { name: 'Rejected' }).click()
  await expect.poll(() => commands).toEqual(['preview'])
  await expect(status).toContainText('Rejected')
  const pending = page.getByRole('checkbox', { name: 'Reopen task' })
  await expect(pending).toBeChecked()
  await expect(pending).toBeDisabled()
  resume()
  await expect(page.getByRole('alert').getByRole('link', { name: 'Export proofs' })).toHaveAttribute('href', '/crm/Task/record/' + list)
  await expect(status).toContainText('Review')
  await expect(page.getByRole('checkbox', { name: 'Complete task' })).not.toBeChecked()
  await status.click()
  await page.getByRole('option', { name: 'Rejected' }).click()
  await expect(status).toContainText('Rejected')
  await expect(page.getByRole('checkbox', { name: 'Reopen task' })).toBeChecked()
  await expect.poll(() => row.version).toBe(4)
  // Reopening from a different view clears the explicit column. The card
  // must follow the same first matching column as the board.
  Object.assign(row.values, { status: 'open', stageId: null, stageName: null })
  row.ruleStates.status.optionKeys = ['open', 'cancelled']
  row.version++
  refresh()
  await expect(status).toContainText('Review')
  await status.click()
  await expect(page.getByRole('option', { name: 'Rejected' })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Approved' })).toHaveCount(0)
  expect(commands).toEqual(['preview', 'preview', 'apply'])
})

test('task card places the default fields and checklist above the description and changes the current board column', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const fields = { ...schema.fields, board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage'),
    taskType: relation('taskType', 'TaskType'), parentTask: relation('parentTask', 'Task'),
    checklist: { ...field('checklist', 'checklist'), multiple: true, attributes: [
      { key: 'checklistText', role: 'text', kind: 'text', sortable: false },
      { key: 'checklistChecked', role: 'checked', kind: 'boolean', sortable: false },
    ] },
    description: { ...field('description', 'rich_text'),
      attributes: [{ key: 'description', role: 'value', kind: 'json', sortable: false }] },
  }
  const row = { version: 3, id: task, values: { name: 'Mix track', status: 'open', description: null, checklist: [],
    boardId: folder, boardName: 'Production', stageId: previous, stageName: 'Recording',
    listId: list, listName: 'Studio', taskTypeId: member, taskTypeName: 'Mixing' } }
  const refresh = await liveTaskCard(page, row, fields)
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, descriptionField: 'description', fields,
  } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  await page.route('**/api/web/records/TaskStage/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({
      filter: { field: 'board', op: 'has', value: folder }, sort: [{ field: 'position' }],
    })
    return route.fulfill({ json: { items: [
      { id: previous, version: 1, values: { name: 'Recording', position: 0, boardId: folder, outcome: 'open' } },
      { id: member, version: 1, values: { name: 'Review', position: 1, boardId: folder, outcome: 'open' } },
    ] } })
  })
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: task, version: 3, values: { stageId: member } }] })
    const next = { ...row, version: 4, values: { ...row.values, stageId: member, stageName: 'Review' } }
    if (route.request().url().endsWith('/apply')) {
      Object.assign(row, next)
      refresh()
    }
    return route.fulfill({ json: { items: [next] } })
  })
  // A late first row pushes Status down. Capture the first frame in the
  // browser, since a polling assertion can miss the intermediate layout.
  const captions = '[data-field-layout=linear] [data-field-caption]'
  await page.addInitScript(selector => {
    function capture() {
      const main = document.querySelector('[data-card-block=main]')
      if (!main?.querySelector('[data-placement=stage] [data-field-caption]')) {
        requestAnimationFrame(capture)
        return
      }
      const detail = Array.from(main.querySelectorAll(selector), node => node.textContent)
      performance.mark('first-task-fields', { detail })
    }
    requestAnimationFrame(capture)
  }, captions)
  await Promise.all([page.waitForResponse('**/Task/layouts/compact'), page.goto('/crm/Task/record/' + task)])
  const card = page.getByRole('region', { name: 'Record' })
  const main = card.locator('[data-card-block=main]')
  await expect(main).toContainText('Studio')
  await expect(main).toContainText('Mixing')
  const labels = main.locator(captions)
  const expected = ['CRM link', 'Status', 'List', 'Type', 'Assignee', 'Parent task', 'Board']
  const firstFrame = await page.waitForFunction(() =>
    (performance.getEntriesByName('first-task-fields', 'mark')[0] as PerformanceMark | undefined)?.detail)
  expect(await firstFrame.jsonValue()).toEqual(expected)
  await expect(labels).toHaveText(expected)
  const description = main.locator('[data-card-description]')
  await expect(description).toBeVisible()
  await expect(main.locator('[data-card-checklist] + [data-card-description]')).toBeVisible()
  await expect(main.getByPlaceholder('Add an item')).toBeVisible()
  const last = (await labels.last().boundingBox())!
  expect(last.y + last.height).toBeLessThanOrEqual((await description.boundingBox())!.y)
  await expect(card.getByRole('tab', { name: /^(Tasks|Subtasks|CRM links|CRM link)$/ })).toHaveCount(0)
  const status = main.getByRole('combobox', { name: 'Status', exact: true })
  await expect(status).toContainText('Recording')
  await status.click()
  await page.getByRole('option', { name: 'Review' }).click()
  await expect.poll(() => row.version).toBe(4)
  await expect(status).toContainText('Review')
})

test('task card keeps an in-progress reminder across a live deadline change and reviews overlapping edits', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await columnWorkspace(page, { timeZone: 'UTC' })
  const fields = { ...schema.fields, deadline: field('deadline', 'datetime'), reminderMinutes: field('reminderMinutes', 'integer'),
    reminderOffsets: { ...field('reminderOffsets', 'string_array'), multiple: true } }
  const row = { id: task, version: 1, values: { name: 'Delivery', status: 'open', deadline: '2027-05-11T10:00:00Z',
    reminderMinutes: 0, reminderOffsets: ['15'] } }
  const refresh = await liveTaskCard(page, row, fields)
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields, schedule: { deadline: 'deadline' } } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: { revision: 'r',
    items: [{ id: task, version: row.version, actions }] } }))
  const writes: object[] = []
  await page.route('**/api/web/records/Task/' + task, route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: row })
    expect(route.request().method()).toBe('PATCH')
    const body = route.request().postDataJSON()
    writes.push(body)
    Object.assign(row.values, body.values)
    row.version++
    refresh()
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Task/record/' + task)
  const toggle = page.locator('[data-card-timing]').getByRole('button', { name: 'Dates and reminders' })
  const popup = page.getByRole('dialog', { name: 'Dates and reminders' })
  const offset = popup.getByRole('textbox', { name: 'Reminder offset' })
  async function receive(change: Partial<typeof row.values>) {
    const grants = page.waitForResponse('**/api/web/records/Task/capabilities')
    Object.assign(row.values, change)
    row.version++
    refresh()
    await grants
    await expect(toggle).toBeEnabled()
  }
  await toggle.click()
  await offset.fill('25')
  await receive({ deadline: '2027-05-12T10:00:00Z' })
  await expect(offset).toHaveValue('25')
  await offset.press('Enter')
  await expect.poll(() => writes).toEqual([{ version: 2, values: { reminderOffsets: ['25'] } }])
  await toggle.click()
  await expect(popup.getByRole('textbox', { name: 'Deadline' })).toHaveValue('05/12/2027, 10:00')
  await expect(offset).toHaveValue('25')
  await offset.fill('35')
  await receive({ reminderOffsets: ['45'] })
  await expect(offset).toHaveValue('35')
  await offset.press('Enter')
  await page.getByRole('button', { name: 'Keep current' }).click()
  await toggle.click()
  await expect(offset).toHaveValue('45')
  expect(writes).toHaveLength(1)
})

test('task card writes only the selected real priority and the changed schedule through the field queue', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const schedule = { start: 'start', end: 'end', duration: 'duration', deadline: 'deadline' }
  const component = (key: string, type = 'datetime') => ({ ...field(key, type), componentOnly: true })
  const fields = {
    ...schema.fields, start: component('start'), end: component('end'), deadline: component('deadline'),
    duration: component('duration', 'integer'),
    priority: { ...field('priority', 'enum'), settings: { label: 'Urgency', options: [
      { key: 'p1', label: 'Standard' }, { key: 'p2', label: 'Critical' }, { key: 'p3', label: 'Special' },
    ] } },
  }
  const row = { version: 3, id: task, values: { name: 'Delivery', status: 'open', priority: 'p1', deadline: null,
    start: '2026-03-20T08:30:15Z', end: '2026-03-20T09:30:15Z', duration: 3600 },
    ruleStates: { priority: { optionKeys: ['p1', 'p2'] } } }
  let recovered = false
  const refresh = await liveTaskCard(page, row, fields)
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const req = route.request()
    const reply = (json: object) => route.fulfill({ json })
    switch (req.method() + ' ' + new URL(req.url()).pathname.slice('/api/web/records'.length)) {
      case 'GET /Task/schema': return reply({ ...schema, schedule, fields })
      case 'POST /Task/capabilities': return reply({ revision: 'r', items: [{ id: task, version: row.version, actions }] })
      case 'GET /Task/' + task:
        if (row.version === 4) recovered = true
        return reply(row)
      case 'PATCH /Task/' + task: {
        const { version, values } = req.postDataJSON()
        expect(version).toBe(row.version)
        expect(req.headers()['idempotency-key']).toBeTruthy()
        expect(values).toEqual(version <= 4 ? { priority: 'p2' } : { end: '2026-03-20T10:30:25Z', duration: 7210 })
        row.version++
        if (version === 3) {
          row.values.name = 'Renamed by a colleague'
          return route.fulfill({ status: 409, json: { error: 'record_version_conflict' } })
        }
        expect(recovered).toBe(true)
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
  await expect.poll(() => row.version).toBe(6)
  expect(row.values.name).toBe('Renamed by a colleague')
  await page.route('**/api/web/tasks/preview', route => {
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: task, version: 6, values: { status: 'completed' } }] })
    return route.fulfill({ status: 422, json: { error: 'validation', issues: [{ code: 'task_outcome', field: 'outcome' }] } })
  })
  await timing.getByRole('checkbox', { name: 'Complete task' }).click()
  await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Result' })).toBeVisible()
})

test('task card links both dependency directions, edits related tasks and opens a linked task', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const fields = { ...schema.fields, successors: { ...relation('successors', 'Task', true), create: false, update: false },
    relatedTasks: relation('relatedTasks', 'Task', true) }
  const linked = { id: previous, name: 'Approve draft', canOpen: true }
  const hidden = { name: 'Restricted task', canOpen: false }
  const cover = { id: member, name: 'Design cover', canOpen: true }
  const lyrics = { id: folder, name: 'Check lyrics', canOpen: true }
  const row = { version: 3, id: task, values: { name: 'Delivery', status: 'open',
    predecessors: [hidden, linked], successors: [] as typeof linked[], relatedTasks: [cover] } }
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
        expect(query.source).toEqual({ object: 'Task', id: task })
        if (query.candidateField === 'successors') return reply({ items: mayRelate ? [row, other] : [row] })
        if (query.candidateField === 'predecessors') return reply({ items: [] })
        expect(query.candidateField).toBe('relatedTasks')
        return reply({ items: [row, ...[cover, lyrics].map(({ id, name }) => ({ id, version: 1, values: { name } }))] })
      }
      case 'POST /Task/' + task + '/relations/relatedTasks/delta': {
        const adding = row.values.relatedTasks.length === 1
        const target = [{ object: 'Task', id: lyrics.id }]
        expect(req.postDataJSON()).toEqual({ version: row.version, add: adding ? target : [], remove: adding ? [] : target })
        row.values.relatedTasks = adding ? [cover, lyrics] : [cover]
        row.version++
        refresh()
        return reply(row)
      }
      case 'POST /Task/' + task + '/relations/predecessors/delta':
        expect(req.postDataJSON()).toEqual({ version: row.version, add: [], remove: [{ object: 'Task', id: previous }] })
        row.values.predecessors = [hidden]
        row.version++
        refresh()
        return reply(row)
      case 'POST /Task/' + task + '/relations/successors/delta':
        expect(mayRelate).toBe(true)
        expect(req.postDataJSON()).toEqual({ version: row.version, add: [{ object: 'Task', id: previous }], remove: [] })
        row.values.successors = [linked]
        row.version++
        other.version++
        refresh()
        return reply(row)
      default: return route.fallback()
    }
  })
  await page.goto('/crm/Task/record/' + task)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const main = page.getByRole('tabpanel', { name: 'Main' })
  await expect(main.getByRole('heading', { name: 'Related tasks' })).toBeVisible()
  await expect(main.locator('[data-placement=predecessors]')).toContainText('Blocking tasks')
  await expect(main.locator('[data-placement=successors]')).toContainText('Waiting tasks')
  const related = main.locator('[data-placement=relatedTasks]')
  await expect(related).toContainText('Related tasks')
  for (const name of ['predecessors', 'successors', 'relatedTasks']) {
    await expect(main.locator('[data-placement=' + name + '] [data-field-layout=tile]')).toBeVisible()
  }
  await related.getByRole('combobox').click()
  const choice = page.getByRole('option', { name: lyrics.name })
  await expect(choice).toBeVisible()
  await expect(page.getByRole('option', { name: 'Delivery' })).toHaveCount(0)
  await expect(page.getByRole('option', { name: cover.name })).toHaveCount(0)
  await choice.click()
  await expect(related).toContainText(lyrics.name)
  await expect(related).toContainText(cover.name)
  await button('Remove ' + lyrics.name).click()
  await expect(related).not.toContainText(lyrics.name)
  await expect(related).toContainText(cover.name)
  await page.keyboard.press('Escape')
  await main.locator('[data-placement=predecessors] .tag-frame').last().hover()
  await expect(button('Remove Restricted task')).toHaveCount(0)
  await button('Remove Approve draft').click()
  await main.locator('[data-placement=predecessors] [data-field-caption]').click()
  await expect.poll(() => row.values.predecessors).toEqual([hidden])
  await expect(main.getByRole('link', { name: linked.name })).toHaveCount(0)
  await expect(page.getByText('Restricted task')).toBeVisible()
  const waiting = main.locator('[data-placement=successors]')
  const picker = waiting.getByRole('combobox')
  await picker.click()
  await expect(page.getByRole('option', { name: 'Delivery' })).toHaveCount(0)
  await expect(page.getByRole('option', { name: linked.name })).toHaveCount(0)
  mayRelate = true
  await picker.fill('Approve')
  await page.getByRole('option', { name: linked.name }).click()
  await waiting.locator('[data-field-caption]').click()
  await expect.poll(() => row.values.successors).toEqual([linked])
  await waiting.getByRole('link', { name: linked.name, exact: true }).click()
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
  const layouts: string[] = []
  let requests = 0
  let published = true
  await routeLive(page, ws => {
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
        layouts.push(path)
        if (!published && path.endsWith(template)) return route.fulfill({ status: 404 })
        const title = path.endsWith(template) ? 'Individual links' : 'General links'
        const group = { title, style: 'linear', labelWidth: 160, width: 'full', widget: 'taskContexts', rows: [] }
        return reply({ schema, layout: { revision: 'r', version: 1, fields: [], content: [{ title: '', groups: [group] }] } })
      }
      default: return route.fallback()
    }
  })
  const card = page.getByRole('region', { name: 'Record' })
  const field = card.locator('[data-card-block=main] [data-placement="@crm"] [data-field-layout=linear]')
  const checkLink = async () => {
    await expect(field.getByRole('link', { name: 'Prototype' })).toBeVisible()
    await expect(card.getByRole('link', { name: 'Prototype' })).toHaveCount(1)
    await expect(card.getByText(/^(Individual links|General links|CRM links)$/)).toHaveCount(0)
    await expect(card.getByRole('button', { name: 'Unlink' })).toHaveCount(0)
  }
  // The task context selects the layout after the initial application load.
  // Wait for the selected document on each visit before checking its contents.
  await Promise.all([page.waitForResponse('**/Task/layouts/' + template), page.goto('/crm/Task/record/' + task)])
  await checkLink()
  expect(layouts).toEqual(['/Task/layouts/' + template])
  expect(requests).toBe(1)
  published = false
  await Promise.all([page.waitForResponse('**/Task/layouts/compact'), page.reload()])
  await checkLink()
  expect(layouts).toEqual(['/Task/layouts/' + template, '/Task/layouts/' + template, '/Task/layouts/compact'])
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
  const headings = page.locator('[data-shell=menu] h2')
  expect((await headings.allTextContents()).slice(-2)).toEqual(['Smart filters', 'Tags'])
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

test('a task attaches a CRM link once per record, removes a second link and opens the colored tag', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const row = { id: task, version: 3, values: { name: 'Arrange a meeting', status: 'open' } }
  const deal = { id: previous, version: 1, values: { name: 'Prototype' } }
  const writes: unknown[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', actions, navigation: false, serviceOnly: true },
    { object: 'Contact', label: 'Contact', actions, navigation: true, color: '#2563eb' },
    { object: 'Deal', label: 'Contract', actions, navigation: true, color: '#16a34a' },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: {
    items: route.request().postDataJSON().scope === 'subtree' ? [] : [row],
  } }))
  for (const object of ['Contact', 'Deal']) {
    await page.route('**/api/web/records/' + object + '/schema', route => route.fulfill({ json: {
      ...shared, object, fields: { name: field('name') },
    } }))
    await page.route('**/api/web/records/' + object + '/query', route => route.fulfill({ json: {
      items: [object === 'Deal' ? deal : { ...deal, id: member }],
    } }))
  }
  await page.route('**/api/web/records/*/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [row, deal].filter(entry => route.request().postDataJSON().ids.includes(entry.id))
      .map(({ id, version }) => ({ id, version, actions })),
  } }))
  await page.route('**/api/web/records/*/layouts/*', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/*/*/pipeline', route => route.fulfill({ status: 404 }))
  const links: { object: string; id: string; title: string; removable: boolean }[] = []
  await page.route('**/api/web/tasks/contexts', route => {
    const { offset } = route.request().postDataJSON()
    return route.fulfill({ json: {
      multiple: true, canAttach: true, items: links.slice(offset, offset + 1),
      nextOffset: offset + 1 < links.length ? offset + 1 : undefined,
    } })
  })
  await page.route('**/api/web/tasks/context', route => {
    expect(route.request().method()).toBe('POST')
    const change = route.request().postDataJSON()
    writes.push(change)
    if (change.remove) links.splice(links.findIndex(item => item.id === change.recordId), 1)
    else links.push({ object: change.object, id: change.recordId, title: deal.values.name, removable: true })
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await routeLive(page, socket => socket.onMessage(message => {
    const request = JSON.parse(String(message))
    if ('field' in request) return
    const record = request.id === deal.id ? deal : row
    socket.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1,
      page: { items: [record], order: [record.id], total: 1, nextCursor: '' } }))
  }))
  await page.goto('/crm/Task/record/' + task)
  const link = page.locator('[data-card-block=main] [data-placement="@crm"]')
  const input = link.locator('input[role="combobox"]')
  await link.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Prototype, Contract' }).click()
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  const tag = link.locator('.tag-frame').filter({ has: page.locator('a[href^="/crm/Deal/"]') })
  await expect(tag).toHaveCSS('--color-control-accent', '#16a34a')
  await input.click()
  const matches = page.getByRole('option').filter({ hasText: deal.values.name })
  await expect(matches).toHaveCount(1)
  await matches.click()
  const contact = link.locator('.tag-frame').filter({ has: page.locator('a[href^="/crm/Contact/"]') })
  await expect(contact).toHaveCSS('--color-control-accent', '#2563eb')
  // The multi-select stays open for more choices and temporarily hides
  // outside controls from the accessibility tree.
  await input.press('Escape')
  await expect(link.getByRole('link')).toHaveCount(2)
  await contact.getByRole('button', { name: 'Remove Prototype' }).click()
  await expect(link.locator('.tag-frame')).toHaveCount(1)
  await expect(input).toBeEnabled()
  await expect(contact).toHaveCount(0)
  await expect(input).toHaveAttribute('aria-expanded', 'false')
  await expect(link.getByRole('link')).toHaveCount(1)
  await tag.getByRole('link', { name: 'Prototype' }).click()
  await expect(page).toHaveURL('/crm/Deal/record/' + deal.id)
  await expect(page.getByRole('dialog').locator('[data-card-title]').getByRole('textbox')).toHaveValue(deal.values.name)
  expect(writes).toEqual([
    { id: task, version: row.version, object: 'Deal', recordId: deal.id, remove: false },
    { id: task, version: row.version, object: 'Contact', recordId: member, remove: false },
    { id: task, version: row.version, object: 'Contact', recordId: member, remove: true },
  ])
})

test('task card uses the common layout editor and keeps list and board field scopes across a save', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const fields = { ...schema.fields, board: relation('board', 'TaskBoard'), take: field('take'), notes: field('notes'),
    privateField: field('privateField') }
  const taskSchema = { ...schema, fields, taskFieldScopes: {
    take: 'list:' + list, notes: 'board:' + member, privateField: 'board:' + previous,
  } }
  const row = { version: 3, id: task, values: { name: 'Mix track', status: 'open', listId: list,
    listName: 'Studio', boardId: member, boardName: 'Mix', take: 'Take 7', notes: 'Usable', privateField: 'Other board' } }
  await liveTaskCard(page, row, fields)
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: taskSchema }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  const template = 'compactList' + list.replaceAll('-', '')
  await page.route('**/api/web/tasks/contexts', route => route.fulfill({ json: { items: [{ object: 'Deal', id: previous, title: 'Linked deal' }], templates: { compact: template } } }))
  const group = { title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [] }
  let layout = { version: 6, revision: 'r', fields: ['list', 'board', 'privateField'], content: [
    { title: '', groups: [{ ...group, rows: [['list'], ['board'], ['privateField']] }, { ...group, widget: 'taskContexts' }] },
  ] }
  await page.route('**/api/web/records/Task/layouts/' + template, route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON()
      expect(body.version).toBe(6)
      expect(body.fields).toEqual(expect.arrayContaining(['take', 'notes', 'privateField']))
      expect(body.fields).not.toContain('board')
      expect(body.fields).not.toContain('@crm')
      expect(body.content[0].groups[0].rows.flat().at(-1)).toBe('@crm')
      layout = { ...body, version: 7 }
      return route.fulfill({ json: layout })
    }
    return route.fulfill({ json: { schema: taskSchema, layout } })
  })
  await page.goto('/crm/Task/record/' + task)
  const card = page.getByRole('region', { name: 'Record' })
  const main = card.locator('[data-card-block=main]')
  await expect(main.locator('[data-placement=board]')).toBeVisible()
  await expect(main.locator('[data-placement=privateField]')).toHaveCount(0)
  await card.getByRole('button', { name: 'Tab options' }).click()
  await page.getByRole('menuitem', { name: 'Layout settings' }).click()
  await card.getByRole('button', { name: 'Main block' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const menu = page.locator('[data-visible-fields]')
  await expect(menu.getByRole('button', { name: 'privateField' })).toHaveCount(0)
  await expect(menu.getByRole('button', { name: 'CRM link', pressed: true, exact: true })).toBeVisible()
  await menu.getByRole('button', { name: 'Board', pressed: true, exact: true }).click()
  for (const name of ['take', 'notes']) await menu.getByRole('button', { name, pressed: false, exact: true }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  const context = main.locator('[data-placement="@crm"]')
  const visibleOrder = () => main.locator('[data-placement]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-placement')))
  await expect(context.getByRole('link', { name: 'Linked deal' })).toBeVisible()
  expect((await visibleOrder())[0]).toBe('@crm')
  await context.hover()
  await context.locator('[data-layout-position=row]').dragTo(main.locator('[data-placement=notes]'), { steps: 20 })
  await expect.poll(async () => (await visibleOrder()).at(-1)).toBe('@crm')
  await page.locator('[data-shell=layout]').getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => layout.version).toBe(7)
  await page.reload()
  await expect(main.getByRole('textbox', { name: 'take' })).toHaveValue('Take 7')
  await expect(main.getByRole('textbox', { name: 'notes' })).toHaveValue('Usable')
  await expect(context.getByRole('link', { name: 'Linked deal' })).toBeVisible()
  expect((await visibleOrder()).at(-1)).toBe('@crm')
  await expect(main.locator('[data-placement=privateField]')).toHaveCount(0)
  await expect(main.locator('[data-placement=board]')).toHaveCount(0)
})

test('a published CRM context can move from the main block to a tile without changing the relation', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const fields = { ...schema.fields, notes: field('notes') }
  const row = { version: 3, id: task, values: { name: 'Mix track', status: 'open', notes: 'Usable' } }
  await liveTaskCard(page, row, fields)
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  await page.route('**/api/web/tasks/contexts', route => route.fulfill({ json: {
    items: [{ object: 'Deal', id: previous, title: 'Linked deal' }],
  } }))
  const writes: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/web/tasks/context') writes.push(request.method())
  })
  const group = { title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [] }
  let layout = { version: 6, revision: 'r', fields: ['notes'], content: [
    { formatVersion: 2, title: 'Details', sections: [{ title: '', columns: 1 }, { title: 'Project', columns: 1 }],
      groups: [group, { ...group, widget: 'taskContexts' }, { ...group, section: 1, style: 'tile', rows: [['notes']] }] },
  ] }
  await page.route('**/api/web/records/Task/layouts/compact', route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON()
      expect(body.fields).toEqual(['notes'])
      expect(body.content[0].groups[1].rows).toEqual([['@crm']])
      layout = { ...body, version: 7 }
      return route.fulfill({ json: layout })
    }
    return route.fulfill({ json: { schema: { ...schema, fields }, layout } })
  })
  await page.goto('/crm/Task/record/' + task)
  const card = page.getByRole('region', { name: 'Record' })
  const context = card.locator('[data-placement="@crm"]')
  const main = card.locator('[data-card-block=main]')
  const tag = context.getByRole('link', { name: 'Linked deal' })
  await expect(tag).toBeVisible()
  await card.getByRole('button', { name: 'Tab options' }).click()
  await page.getByRole('menuitem', { name: 'Layout settings' }).click()
  await context.hover()
  await context.locator('[data-layout-position=row]').dragTo(card.locator('[data-placement=notes]'), { steps: 20 })
  await expect(main.locator('[data-placement=notes]')).toBeVisible()
  await expect(context.locator('[data-field-layout=tile]')).toBeVisible()
  await page.locator('[data-shell=layout]').getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => layout.version).toBe(7)
  await page.reload()
  await expect(tag).toBeVisible()
  await expect(context.locator('[data-field-layout=tile]')).toBeVisible()
  await expect(context.getByRole('button', { name: 'Clear' })).toHaveCount(0)
  expect(writes).toEqual([])
})

test('Inbox opens the assigned workflow task after reload and preserves a deferred answer', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    { object: 'Order', navigation: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  let ordinary = { id: task, version: 1, values: { name: 'Call client', status: 'open' } }
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [ordinary] } }))
  await page.route('**/api/web/records/Task/capabilities', route => {
    expect(route.request().postDataJSON().ids).toEqual([task])
    return route.fulfill({ json: { revision: 'r', items: [{ id: task, version: ordinary.version, actions }] } })
  })
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: task, version: 1, values: { status: 'completed' } }] })
    const next = { ...ordinary, version: 2, values: { ...ordinary.values, status: 'completed' } }
    if (route.request().url().endsWith('/apply')) ordinary = next
    return route.fulfill({ json: { items: [next] } })
  })
  const review = {
    id: previous, object: 'Order', process: 'sales', processLabel: 'Sales review', status: 'waiting',
    recordId: list, recordLabel: 'Spring order',
    node: 'review', nodeLabel: 'Verify price', nodeKind: 'approval', waitRevision: 3,
    approval: true, form: { approved: { kind: 'boolean', required: true } },
    task: { title: 'Sign the offer', approve: 'Accept', reject: 'Return' },
  }
  let answers = 0
  await page.route('**/api/web/workflow-inbox?*', route => {
    const params = new URL(route.request().url()).searchParams
    if (params.has('id')) expect(params.get('id')).toBe(previous)
    return route.fulfill({ json: { items: answers ? [] : [review] } })
  })
  await page.route('**/api/web/workflow-runs/' + previous + '/answer', route => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(route.request().postDataJSON()).toEqual({ node: 'review', waitRevision: 3, values: { approved: true } })
    answers++
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/tasks/inbox')
  await expect(page.getByText('Call client', { exact: true })).toBeVisible()
  const assigned = page.getByRole('listitem').filter({ hasText: 'Sign the offer' })
  await expect(assigned).toContainText('Sales review')
  await expect(assigned).toContainText('Approval')
  await expect(assigned.getByRole('checkbox')).toHaveCount(0)
  await page.getByRole('checkbox', { name: 'Complete task · Call client' }).click()
  await expect.poll(() => ordinary.values.status).toBe('completed')
  expect(answers).toBe(0)
  await assigned.click()
  await expect(page).toHaveURL('/crm/tasks/inbox/' + previous)
  const card = page.getByRole('region', { name: 'Sign the offer' })
  await expect(card.getByRole('heading', { name: 'Sign the offer' })).toBeVisible()
  const block = card.getByRole('group', { name: 'Approval required' })
  await expect(block).toContainText('Verify price')
  await expect(block.getByRole('link', { name: 'Spring order' })).toHaveAttribute('href', '/crm/Order/record/' + list)
  await block.getByRole('button', { name: 'Review decision' }).click()
  const form = page.getByRole('dialog', { name: 'Sign the offer' })
  await expect(form.getByRole('button', { name: 'Return' })).toBeVisible()
  await form.getByRole('button', { name: 'Close' }).click()
  expect(answers).toBe(0)
  await page.reload()
  await card.getByRole('button', { name: 'Review decision' }).click()
  await form.getByRole('button', { name: 'Accept' }).click()
  await expect(page.getByText('Answer sent', { exact: true })).toBeVisible()
  await expect(assigned).toHaveCount(0)
  const completed = page.getByRole('button', { name: 'Completed', exact: true })
  await expect(completed).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByText('Call client', { exact: true })).toBeHidden()
  await completed.click()
  await expect(page.getByText('Call client', { exact: true })).toBeVisible()
  expect(answers).toBe(1)
})

test('An assignee without Task access reaches a form beyond an empty inbox page without reading ordinary tasks', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { crm: ['read'] },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, actions: ['read'] },
  ] } }))
  const cursor = '2026-12-20T08:00:00Z,' + previous
  const pending = {
    id: task, object: 'Order', process: 'update', processLabel: 'Order confirmation', status: 'waiting',
    node: 'details', nodeKind: 'form', waitRevision: 3, task: { title: 'Provide delivery details' },
    form: { address: { kind: 'text', required: true, label: 'Door' } },
  }
  let cancelled = false
  await page.route('**/api/web/workflow-inbox?*', route => {
    const params = new URL(route.request().url()).searchParams
    if (cancelled) return route.fulfill({ json: { items: [] } })
    if (params.get('id') === task || params.get('cursor') === cursor) return route.fulfill({ json: { items: [pending] } })
    return route.fulfill({ json: { items: [], nextCursor: cursor } })
  })
  await page.goto('/crm/profile')
  await page.locator('[data-shell=rail]').getByRole('button', { name: 'Tasks', exact: true }).click()
  await expect(page.locator('[data-shell=menu]').getByRole('button', { name: 'Inbox', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'All tasks' })).toHaveCount(0)
  await page.getByRole('button', { name: 'More automation tasks' }).click()
  const assignment = page.getByRole('listitem').filter({ hasText: 'Provide delivery details' })
  await expect(assignment.getByText('Order confirmation · Request input', { exact: true })).toBeVisible()
  await page.setViewportSize({ width: 1650, height: 900 })
  await expect(assignment).toHaveCSS('width', '960px')
  await assignment.click()
  await expect(page).toHaveURL('/crm/tasks/inbox/' + task)
  await page.reload()
  const card = page.getByRole('region', { name: 'Provide delivery details' })
  await expect(card.getByText('Order confirmation · Request input', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Fill in form' }).click()
  const form = page.getByRole('dialog', { name: 'Provide delivery details' })
  await expect(form.getByRole('textbox', { name: /Door/ })).toBeVisible()
  cancelled = true
  await expect(form.getByText('This task no longer needs your answer.')).toBeVisible({ timeout: 10000 })
  await expect(form.getByRole('button', { name: 'Send answer' })).toHaveCount(0)
  await form.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('button', { name: 'Fill in form' })).toHaveCount(0)
  await expect(page.getByText('No assigned tasks.')).toBeVisible()
  await page.reload()
  await expect(page.getByText('This task no longer needs your answer.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Fill in form' })).toHaveCount(0)
  expect(iam.requests.some(req => /\/(tasks\/query|records\/Task|admin\/)/.test(req.url()))).toBe(false)
})

test('Two tabs reject a stale decision, show the follow-up form and keep the parallel assignment', async ({ page, context, iam }) => {
  iam.state = 'authenticated'
  const second = await context.newPage()
  await iam.attach(second)
  const review = {
    id: previous, object: 'Order', process: 'sales', status: 'waiting', node: 'review', waitRevision: 3,
    approval: true, form: { approved: { kind: 'boolean', required: true } },
    task: { title: 'Check price', decision: 'reject', approve: 'Accept', reject: 'Return for edits' },
  }
  const correction = {
    id: previous, object: 'Order', process: 'sales', status: 'waiting', node: 'edit', waitRevision: 5,
    task: { title: 'Correct price' }, form: { reason: { kind: 'text', label: 'Reason', required: true } },
  }
  const other = { ...correction, id: task, task: { title: 'Verify delivery' } }
  let accepted = 0
  let attempts = 0
  for (const tab of [page, second]) {
    // The second tab keeps its older projection until the first attempt to answer.
    let stale = tab === second
    await tab.route('**/api/web/workflow-inbox?*', route => {
      const id = new URL(route.request().url()).searchParams.get('id')
      const current = stale || !accepted ? [review] : accepted === 1 ? [correction] : []
      return route.fulfill({ json: { items: [...current, other].filter(item => !id || item.id === id) } })
    })
    await tab.route('**/api/web/workflow-runs/' + previous + '/answer', route => {
      attempts++
      const body = route.request().postDataJSON()
      if (stale || !accepted) expect(body).toEqual({ node: 'review', waitRevision: 3, values: { approved: false } })
      else expect(body).toEqual({ node: 'edit', waitRevision: 5, values: { reason: 'New price' } })
      if (stale) {
        stale = false
        return route.fulfill({ status: 409, json: { error: 'conflict' } })
      }
      accepted++
      return route.fulfill({ status: 204 })
    })
    await tab.goto('/crm/tasks/inbox/' + previous)
    await tab.getByRole('button', { name: 'Review decision' }).click()
    await expect(tab.getByRole('button', { name: 'Accept' })).toHaveCount(0)
  }
  await page.getByRole('button', { name: 'Return for edits' }).click()
  await expect(page.getByRole('heading', { name: 'Correct price' })).toBeVisible()
  const dialog = second.getByRole('dialog', { name: 'Check price' })
  await dialog.getByRole('button', { name: 'Return for edits' }).click()
  await expect(dialog.getByRole('button', { name: 'Return for edits' })).toHaveCount(0, { timeout: 3000 })
  await expect(dialog.getByText('This task no longer needs your answer.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(second.getByRole('heading', { name: 'Correct price' })).toBeVisible()
  expect(accepted).toBe(1)
  await page.getByRole('group', { name: 'Form required' }).getByRole('button', { name: 'Fill in form' }).click()
  await page.getByRole('textbox', { name: /Reason/ }).fill('New price')
  await page.getByRole('button', { name: 'Send answer' }).click()
  await expect(page.getByText('Answer sent')).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: 'Correct price' })).toHaveCount(0)
  await expect(page.getByRole('listitem').filter({ hasText: 'Verify delivery' })).toBeVisible()
  expect([attempts, accepted]).toEqual([3, 2])
})

test('A form keeps its draft on failure and stops accepting answers when access changes', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let allowed = true
  const form = {
    id: previous, object: 'Order', process: 'delivery', status: 'waiting', node: 'ask', waitRevision: 2,
    task: { title: 'Delivery instructions' }, form: { place: { kind: 'text', required: true, label: 'Location' } },
  }
  await page.route('**/api/web/workflow-inbox?*', route => route.fulfill({ json: { items: allowed ? [form] : [] } }))
  let attempts = 0
  await page.route('**/api/web/workflow-runs/' + previous + '/answer', route => {
    attempts++
    expect(route.request().postDataJSON()).toEqual({ node: 'ask', waitRevision: 2, values: { place: 'Entrance 4' } })
    if (attempts === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    allowed = false
    return route.fulfill({ status: 403, json: { error: 'forbidden' } })
  })
  await page.goto('/crm/tasks/inbox/' + previous)
  await page.getByRole('button', { name: 'Fill in form' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delivery instructions' })
  const field = dialog.getByRole('textbox', { name: /Location/ })
  const send = dialog.getByRole('button', { name: 'Send answer' })
  await field.fill('Entrance 4')
  await send.click()
  await expect(dialog.getByText('Service unavailable. Check the result when the service recovers.')).toBeVisible()
  await expect(field).toHaveValue('Entrance 4')
  await send.click()
  await expect(dialog.getByText('This task no longer needs your answer.')).toBeVisible()
  await expect(send).toHaveCount(0)
  await expect(page.getByText('Answer sent')).toHaveCount(0)
  expect(attempts).toBe(2)
})

test('list settings save appearance, invitations and booking together without changing the active list', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const row = { id: list, version: 1, values: {
    name: 'Studio', private: true, sharingEnabled: false, members: [], icon: null, color: null, bookingEnabled: false,
  } }
  const attempts: unknown[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskList', 'TaskBoard'].map(object => ({ object, navigation: false, serviceOnly: true, actions: [...actions, 'delete'] })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/TaskList/*', route => {
    const key = route.request().url().split('/').at(-1)
    if (key === 'schema') return route.fulfill({ json: { ...shared, object: 'TaskList', fields: {
      name: field('name'), private: field('private', 'boolean'), icon: field('icon'), color: field('color'),
      sharingEnabled: field('sharingEnabled', 'boolean'), members: relation('members', 'User', true),
      bookingEnabled: field('bookingEnabled', 'boolean'),
    } } })
    if (key === 'capabilities') return route.fulfill({ json: { revision: 'r', items: [
      { id: list, version: row.version, actions: [...actions, 'delete'] },
    ] } })
    const body = route.request().postDataJSON()
    if (key === 'query') {
      if (body.id) expect(body.fields).toEqual(expect.arrayContaining(['icon', 'color', 'private', 'sharingEnabled', 'members', 'bookingEnabled']))
      return route.fulfill({ json: { items: [row] } })
    }
    expect(route.request().method()).toBe('PATCH')
    attempts.push(body)
    if (attempts.length === 1) return route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } })
    Object.assign(row.values, body.values)
    row.version++
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/tasks/' + list)
  const open = async () => {
    await page.getByRole('button', { name: 'List actions · Studio' }).click()
    await expect(page.getByRole('menuitem')).toHaveText(['Rename', 'Settings', 'Delete'])
    await page.getByRole('menuitem', { name: 'Settings' }).click()
  }
  const dialog = page.getByRole('dialog', { name: 'Settings · Studio' })
  const sharing = dialog.getByRole('switch', { name: 'Sharing' })
  const booking = dialog.getByRole('switch', { name: 'Show list as a booking source' })
  const color = dialog.getByRole('button', { name: 'Choose color' })
  const save = dialog.getByRole('button', { name: 'Save' })
  await open()
  await expect(save).toBeDisabled()
  await expect(dialog.getByText('Show list as a booking source', { exact: true })).toHaveCount(1)
  await color.click()
  await page.getByRole('button', { name: 'green', exact: true }).click()
  await sharing.click()
  await expect(dialog.getByRole('combobox', { name: 'Who has access' })).toBeVisible()
  await booking.click()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  const prompt = page.getByRole('alertdialog', { name: 'Save changes?' })
  await prompt.getByRole('button', { name: 'Yes' }).click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(booking).toBeChecked()
  await expect(sharing).toBeChecked()
  await expect(color).toHaveAccessibleDescription('green')
  await save.click()
  await expect(dialog).toBeHidden()
  const edit = { version: 1, values: { color: 'green', sharingEnabled: true, bookingEnabled: true } }
  expect(attempts).toEqual([edit, edit])
  await open()
  await expect(booking).toBeChecked()
  await expect(sharing).toBeChecked()
  await expect(color).toHaveAccessibleDescription('green')
  await booking.click()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await prompt.getByRole('button', { name: 'No' }).click()
  await expect(dialog).toBeHidden()
  await open()
  await expect(booking).toBeChecked()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  await expect(page).toHaveURL('/crm/tasks/' + list)
  await expect(page.getByRole('tab', { name: 'List', selected: true })).toBeVisible()
  expect(attempts).toHaveLength(2)
})

test('list settings drop restricted fields from a retry after losing permissions', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const row: RecordRow = { id: list, version: 1, values: {
    name: 'Shared work', private: false, members: [{ id: member, name: 'Alex Doe', canOpen: true }],
    icon: 'alarm', color: 'green', bookingEnabled: false,
  } }
  const attempts: unknown[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskList'].map(object => ({ object, navigation: false, serviceOnly: true, actions })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/TaskList/*', route => {
    const key = route.request().url().split('/').at(-1)
    if (key === 'schema') return route.fulfill({ json: { ...shared, object: 'TaskList', fields: {
      name: field('name'), private: field('private', 'boolean'), icon: field('icon'), color: field('color'),
      members: relation('members', 'User', true), bookingEnabled: field('bookingEnabled', 'boolean'),
    } } })
    if (key === 'query') return route.fulfill({ json: { items: [row] } })
    if (key === 'capabilities') return route.fulfill({ json: { revision: 'r', items: [
      { id: list, version: row.version, actions: row.version === 1 ? actions : ['read', 'update'] },
    ] } })
    expect(route.request().method()).toBe('PATCH')
    const body = route.request().postDataJSON()
    attempts.push(body)
    if (row.version++ === 1) {
      row.ruleStates = { color: { visible: false } }
      delete row.values.color
      return route.fulfill({ status: 409, json: { error: 'VERSION_CONFLICT' } })
    }
    Object.assign(row.values, body.values)
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/tasks/all')
  await page.getByRole('button', { name: 'List actions · Shared work' }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings · Shared work' })
  const booking = dialog.getByRole('switch', { name: 'Show list as a booking source' })
  const color = dialog.getByRole('button', { name: 'Choose color' })
  await color.click()
  await page.getByRole('button', { name: 'blue', exact: true }).click()
  await dialog.getByRole('button', { name: 'Remove Alex Doe' }).click()
  await booking.click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toContainText('The data has changed')
  await expect(booking).toBeChecked()
  await expect(dialog.getByRole('switch', { name: 'Sharing' })).toHaveCount(0)
  await expect(color).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Choose icon' }).click()
  await page.getByRole('option', { name: 'No icon' }).click()
  await dialog.getByRole('button', { name: 'Apply to latest version' }).click()
  await expect(dialog).toBeHidden()
  expect(attempts).toEqual([
    { version: 1, values: { color: 'blue', members: [], bookingEnabled: true } },
    { version: 2, values: { icon: null, bookingEnabled: true } },
  ])
  await expect(page).toHaveURL('/crm/tasks/all')
})

test('CRM list settings keep personal appearance in the dialog until preferences save', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    { object: 'TaskBoard', navigation: false, serviceOnly: true, actions },
    { object: 'Deal', navigation: true, label: 'Contracts', tasksEnabled: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  const state = { workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: false }
  const remote = { label: 'New contracts', color: 'sky' }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    const { revision, values } = route.request().postDataJSON()
    expect(revision).toBe(state.personal.revision)
    if (!revision) {
      expect(values.taskNavigation.crm['crm-Deal']).toEqual({ label: 'Contracts', icon: 'alarm' })
      state.personal = { revision: 1, values: { taskNavigation: { crm: { 'crm-Deal': remote } } } }
      return route.fulfill({ status: 409, json: { error: 'VERSION_CONFLICT' } })
    }
    state.personal = { revision: revision + 1, values }
    return route.fulfill({ json: state })
  })
  await page.goto('/crm/tasks/all')
  const open = async (title: string) => {
    await page.getByRole('button', { name: 'List actions · ' + title }).click()
    await expect(page.getByRole('menuitem')).toHaveText(['Rename', 'Settings'])
    await page.getByRole('menuitem', { name: 'Settings' }).click()
  }
  const dialog = page.getByRole('dialog', { name: /^Settings · / })
  const icon = dialog.getByRole('button', { name: 'Choose icon' })
  const save = dialog.getByRole('button', { name: 'Save' })
  await open('Contracts')
  await expect(dialog.getByRole('switch')).toHaveCount(0)
  await icon.click()
  await page.getByRole('dialog', { name: 'Choose icon' }).getByRole('combobox').fill('alarm')
  await page.getByRole('option', { name: 'alarm', exact: true }).click()
  await save.click()
  await expect(dialog.getByRole('alert')).toContainText('The data has changed')
  await expect(icon).toHaveAccessibleDescription('alarm')
  await expect(dialog.getByRole('button', { name: 'Choose color' })).toHaveAccessibleDescription('sky')
  const saved = page.waitForRequest('**/workspace/preferences')
  await dialog.getByRole('button', { name: 'Apply to latest version' }).click()
  expect((await saved).postDataJSON().values.taskNavigation).toEqual({ crm: { 'crm-Deal': { ...remote, icon: 'alarm' } } })
  await expect(dialog).toBeHidden()
  await page.reload()
  await open(remote.label)
  await expect(icon).toHaveAccessibleDescription('alarm')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page).toHaveURL('/crm/tasks/all')
})

test('list sharing keeps personal and shared categories and respects invitation rights', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.subjectId = member
  const avatar = { id: task, width: 1, height: 1 }
  const user = { id: member, name: 'Alex Doe', avatar, canOpen: true }
  const rows = [
    { id: member, version: 1, values: { name: 'Paused', private: true, sharingEnabled: true, members: [user] } },
    { id: list, version: 1, values: { name: 'Personal notes', private: true, sharingEnabled: null, members: [] } },
    { id: previous, version: 2, values: { name: 'Studio', private: false, sharingEnabled: null, members: [] } },
    { id: folder, version: 3, values: { name: 'Invitation', private: true } },
    { id: task, version: 5, values: { name: 'Earlier', private: true, sharingEnabled: null, members: [user] } },
  ]
  const edits: unknown[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskList'].map(object => ({ object, navigation: false, serviceOnly: true, actions: [...actions, 'delete'] })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/TaskList/*', route => {
    const req = route.request()
    const key = req.url().split('/').at(-1)
    if (key === 'schema') return route.fulfill({ json: { ...shared, object: 'TaskList', fields: {
      name: field('name'), private: field('private', 'boolean'), sharingEnabled: field('sharingEnabled', 'boolean'),
      members: relation('members', 'User', true),
    } } })
    const body = req.postDataJSON()
    if (key === 'query') {
      if (body.id) expect(body.includeAvatar).toBe(true)
      return route.fulfill({ json: { items: rows.filter(row => !body.id || row.id === body.id) } })
    }
    if (key === 'capabilities') return route.fulfill({ json: { revision: 'r',
      items: rows.filter(row => body.ids.includes(row.id)).map(({ id, version }) =>
        ({ id, version, actions: id === folder ? ['read'] : actions })),
    } })
    const row = rows.find(item => item.id === key)!
    expect(req.method()).toBe('PATCH')
    expect(body.version).toBe(row.version)
    if (key === member && row.version === 1) {
      row.values.sharingEnabled = false
      row.version++
      return route.fulfill({ status: 409, json: { error: 'VERSION_CONFLICT' } })
    }
    edits.push(body.values)
    Object.assign(row.values, body.values, body.values.members && { members: body.values.members.map(() => user) })
    row.version++
    return route.fulfill({ json: row })
  })
  await page.route('**/api/web/records/User/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({ source: { object: 'TaskList', id: previous }, candidateField: 'members' })
    return route.fulfill({ json: { items: [{ id: member, version: 1, values: { name: user.name }, avatar }] } })
  })
  await page.route('**/api/web/attachments/' + task, route => route.fulfill({
    contentType: 'application/octet-stream',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
  }))
  await page.goto('/crm/tasks/' + list)
  const menu = page.locator('[data-shell=menu]')
  const dialog = page.getByRole('dialog', { name: /^Settings · / })
  const sharing = dialog.getByRole('switch', { name: 'Sharing' })
  const picker = dialog.getByRole('combobox', { name: 'Who has access' })
  async function open(group: string, title: string) {
    await menu.getByRole('group', { name: group, exact: true }).getByRole('button', { name: 'List actions · ' + title }).click()
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  }
  async function save() {
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
  }
  await open('Personal', 'Personal notes')
  await expect(sharing).not.toBeChecked()
  await expect(picker).toHaveCount(0)
  await sharing.click()
  await expect(picker).toBeVisible()
  await save()
  await open('Personal', 'Personal notes')
  await expect(sharing).toBeChecked()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await open('Shared', 'Studio')
  await expect(sharing).toBeChecked()
  await expect(sharing).toBeDisabled()
  await picker.click()
  await page.getByRole('option', { name: user.name }).click()
  await picker.press('Escape')
  await expect(dialog.getByRole('link', { name: user.name })).toBeVisible()
  await expect(dialog.getByRole('toolbar', { name: 'Who has access' }).locator('img')).toHaveJSProperty('naturalWidth', 1)
  await save()
  await open('Shared', 'Studio')
  await expect(dialog.getByRole('link', { name: user.name })).toBeVisible()
  await expect(dialog.getByRole('toolbar', { name: 'Who has access' }).locator('img')).toHaveJSProperty('naturalWidth', 1)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await open('Personal', 'Earlier')
  await expect(sharing).toBeChecked()
  await dialog.getByRole('button', { name: 'Remove Alex Doe' }).click()
  await expect(sharing).toBeChecked()
  await save()
  await open('Personal', 'Earlier')
  await expect(sharing).toBeChecked()
  await expect(picker).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await open('Personal', 'Paused')
  await dialog.getByRole('button', { name: 'Remove Alex Doe' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toContainText('The data has changed')
  await expect(sharing).not.toBeChecked()
  await dialog.getByRole('button', { name: 'Apply to latest version' }).click()
  await expect(dialog).toBeHidden()
  expect(rows[0].values.sharingEnabled).toBe(false)
  expect(edits).toEqual([{ sharingEnabled: true }, { members: [{ id: member }] }, { sharingEnabled: true, members: [] }, { members: [] }])
  await expect(menu.getByRole('button', { name: 'Invitation', exact: true })).toBeVisible()
  await expect(menu.getByRole('button', { name: 'List actions · Invitation' })).toHaveCount(0)

  // Losing access to a different list must not navigate away from Personal notes.
  rows[2].values.members = [user, { ...user, id: previous, name: 'Sam' }]
  await page.route('**/api/web/records/TaskList/' + previous, route => {
    expect(route.request().postDataJSON().values).toEqual({ members: [{ id: previous }] })
    const [removed] = rows.splice(2, 1)
    return route.fulfill({ json: { id: previous, version: removed.version + 1, values: {} } })
  })
  await open('Shared', 'Studio')
  await dialog.getByRole('button', { name: 'Remove Alex Doe' }).click()
  await save()
  await expect(menu.getByRole('button', { name: 'Studio', exact: true })).toHaveCount(0)
  await expect(page).toHaveURL('/crm/tasks/' + list)
})

test('a list keeps the first edited revision across sessions and requires review after a concurrent rename', async ({ page, browser, iam }) => {
  iam.state = 'authenticated'
  await using peer = await browser.newPage()
  await iam.attach(peer)
  const row = { id: list, version: 1, values: { name: 'Studio', private: false } }
  const versions: number[] = []
  let notify!: () => void
  for (const tab of [page, peer]) {
    await routeLive(tab, socket => socket.onMessage(() => {
      if (tab === page) notify = () => socket.send(JSON.stringify({ type: 'update', settings: ['taskLists'] }))
      socket.send(JSON.stringify({ type: 'ready', personal: true }))
    }))
    await tab.route('**/api/web/workspace', route => route.fulfill({ json: {
      aclRevision: 1, canManage: false, workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    } }))
    await tab.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
      items: ['Task', 'TaskList'].map(object => ({ object, navigation: false, serviceOnly: true, actions })),
    } }))
    await tab.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
    await tab.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
    await tab.route('**/api/web/records/TaskList/*', route => {
      const req = route.request()
      const key = req.url().split('/').at(-1)
      if (key === 'schema') return route.fulfill({ json: { ...shared, object: 'TaskList',
        fields: { name: field('name'), private: field('private', 'boolean') } } })
      if (key === 'query') return route.fulfill({ json: { items: [row] } })
      if (key === 'capabilities') return route.fulfill({ json: { revision: 'r', items: [{ id: list, version: row.version, actions }] } })
      expect(req.method()).toBe('PATCH')
      const body = req.postDataJSON()
      versions.push(body.version)
      if (body.version !== row.version) return route.fulfill({ status: 409, json: { error: 'VERSION_CONFLICT' } })
      Object.assign(row.values, body.values)
      row.version++
      if (tab === peer) notify()
      return route.fulfill({ json: row })
    })
    await tab.goto('/crm/tasks/all')
    await tab.getByRole('button', { name: 'List actions · Studio' }).click()
    await expect(tab.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible()
    await tab.getByRole('menuitem', { name: 'Rename', exact: true }).click()
    const input = tab.locator('[data-shell=menu]').getByRole('textbox', { name: 'Menu label' })
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('Studio')
    await expect.poll(() => input.evaluate((el: HTMLInputElement) => el.value.substring(el.selectionStart!, el.selectionEnd!))).toBe('Studio')
    await input.fill(tab === peer ? 'Remote' : 'Local')
  }
  const refreshed = page.waitForResponse('**/records/TaskList/query')
  await peer.getByRole('textbox', { name: 'Menu label' }).press('Enter')
  await refreshed
  await expect(peer.getByRole('button', { name: 'Remote', exact: true })).toBeVisible()
  const menu = page.locator('[data-shell=menu]')
  const input = menu.getByRole('textbox', { name: 'Menu label' })
  await expect(input).toHaveValue('Local')
  await input.press('Enter')
  await expect(menu.getByRole('alert')).toContainText('The data has changed')
  await expect(menu.getByRole('alert')).toContainText('Saved value · Remote')
  await expect(input).toHaveValue('Local')
  expect(versions).toEqual([1, 1])
  expect(row.values.name).toBe('Remote')
  await menu.getByRole('button', { name: 'Apply to latest version' }).click()
  await expect(menu.getByRole('button', { name: 'Local', exact: true })).toBeVisible()
  expect(row.values.name).toBe('Local')
  expect(versions).toEqual([1, 1, 2])
})

test('list access confirms affected assignments, supports cancellation and retries both choices', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.subjectId = member
  const entries = [
    { id: list, version: 2, values: { name: 'Studio', private: true, sharingEnabled: true,
      members: [{ id: previous, name: 'Sam', canOpen: true }] } },
    { id: folder, version: 4, values: { name: 'Team', private: false,
      members: [{ id: previous, name: 'Sam', canOpen: true }, { id: member, name: 'Alex', canOpen: true }] } },
  ]
  const revision = 'a'.repeat(64)
  const edits: unknown[] = []
  let failed = false
  const boardId = 'ce9100b6-47f4-4d37-b6ee-000000000007'
  const bookings = [task, previous].map((id, index) => ({ id, version: 7 + index }))
  await page.route('**/api/web/records/Task/query', route => {
    const { id, fields } = route.request().postDataJSON()
    expect(fields).toEqual(['name'])
    return route.fulfill({ json: { items: [{ id, version: 3, values: { name: id === task ? 'Sound check' : 'Hidden title' },
      ruleStates: { name: { visible: id === task } } }] } })
  })
  const roles = [list, folder]
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: {
    items: [{ id: boardId, version: 1, values: { resources: roles.map(id => ({ id, canOpen: true })) } }],
  } }))
  for (const id of roles) await page.route('**/api/web/records/PlanningResource/' + id + '*', route => route.fulfill({ json: {
    id, version: 5, values: { name: id === list ? 'Studio engineer' : 'Mixer', kind: 'person', contactId: member },
    relationAccess: { contact: { canOpen: true } },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskList'].map(object => ({ object, navigation: false, serviceOnly: true, actions })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/User/query', route => route.fulfill({ json: { items: [
    { id: member, version: 1, values: { name: 'Alex' } }, { id: previous, version: 1, values: { name: 'Sam' } },
  ] } }))
  await page.route('**/api/web/records/TaskList/*', route => {
    const req = route.request()
    const key = req.url().split('/').at(-1)
    if (key === 'schema') return route.fulfill({ json: { ...shared, object: 'TaskList', fields: {
      name: field('name'), private: field('private', 'boolean'), sharingEnabled: field('sharingEnabled', 'boolean'),
      members: relation('members', 'User', true),
    } } })
    const body = req.postDataJSON()
    if (key === 'query') return route.fulfill({ json: { items: entries.filter(row => !body.id || row.id === body.id) } })
    if (key === 'capabilities') return route.fulfill({ json: { revision: 'r',
      items: entries.filter(row => body.ids.includes(row.id)).map(({ id, version }) => ({ id, version, actions })),
    } })
    const row = entries.find(item => item.id === key)!
    expect(req.method()).toBe('PATCH')
    expect(body.version).toBe(row.version)
    if (!body.assignmentResolution) return route.fulfill({ status: 400, json: { error: 'invalid_record',
      issues: [{ object: 'TaskList', field: 'members', code: 'task_list_assignments', params: { count: 2, revision } }],
    } })
    if (key === folder && !failed) {
      failed = true
      return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [{ object: 'Task', code: 'task_assignment' }] } })
    }
    if (key === folder) for (const booking of bookings) {
      if (!body.assignmentResolution.rebookings?.[booking.id]) return route.fulfill({ status: 400, json: { error: 'INVALID_RECORD',
        issues: [{ object: 'Task', id: booking.id, field: 'assignee', code: 'task_rebook',
          params: { boardId, bookingId: booking.id, bookingVersion: booking.version } }] } })
    }
    edits.push(body)
    Object.assign(row.values, body.values)
    row.version++
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/tasks/all')
  const dialog = page.getByRole('dialog', { name: /^Settings · / })
  const save = dialog.getByRole('button', { name: 'Save' })
  async function review(title: string) {
    await page.getByRole('button', { name: 'List actions · ' + title }).click()
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    if (title === 'Studio') await dialog.getByRole('switch', { name: 'Sharing' }).click()
    else await dialog.getByRole('button', { name: 'Remove Sam' }).click()
    await save.click()
    await expect(dialog.getByText('Tasks affected (2)')).toBeVisible()
    await expect(save).toBeDisabled()
  }
  await review('Studio')
  await page.keyboard.press('Escape')
  await expect(dialog.getByText('Tasks affected (2)')).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  const prompt = page.getByRole('alertdialog', { name: 'Save changes?' })
  await expect(prompt.getByRole('button', { name: 'Yes' })).toBeDisabled()
  await prompt.getByRole('button', { name: 'No' }).click()
  expect(edits).toHaveLength(0)
  await review('Studio')
  await dialog.getByRole('button', { name: 'Unassign tasks' }).click()
  await expect(dialog).toBeHidden()
  await review('Team')
  await dialog.getByRole('combobox', { name: 'New assignee' }).click()
  await expect(page.getByRole('option', { name: 'Alex' })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Sam' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Alex' }).click()
  await save.click()
  await expect(dialog.getByText(/The assignee cannot access this task/)).toBeVisible()
  await save.click()
  const rebook = page.getByRole('dialog', { name: 'Rebook for the new assignee' })
  await rebook.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog.getByText('Tasks affected (2)')).toBeVisible()
  expect(edits).toHaveLength(1)
  await save.click()
  for (const [title, label] of [['Sound check', 'Mixer'], [previous, 'Studio engineer']]) {
    await expect(rebook).toContainText(title)
    await expect(rebook).not.toContainText('Hidden title')
    await rebook.getByRole('combobox', { name: 'Performer' }).click()
    await page.getByRole('option', { name: label }).click()
    await rebook.getByRole('button', { name: 'Check and rebook' }).click()
  }
  await expect(dialog).toBeHidden()
  expect(edits).toEqual([
    { version: 2, values: { sharingEnabled: false }, assignmentResolution: { revision, assigneeId: null } },
    { version: 4, values: { members: [{ id: member }] }, assignmentResolution: { revision, assigneeId: member,
      rebookings: {
        [task]: { booking: bookings[0], performer: { id: folder, version: 5 } },
        [previous]: { booking: bookings[1], performer: { id: list, version: 5 } },
      },
    } },
  ])
})

test('automatic booking keeps the quick task and desired dates after a conflict', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: true, actions },
  ] } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [], total: 0 } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: {
    ...schema.fields, start: field('start', 'datetime'), end: field('end', 'datetime'), duration: field('duration', 'integer'),
    allDay: field('allDay', 'boolean'), board: relation('board', 'TaskBoard'),
  } } }))
  let saved = false
  let attempts = 0
  let values = { boardId: folder }
  await page.route('**/api/web/records/Task/drafts**', route => {
    const request = route.request()
    if (request.url().endsWith('/save')) {
      if (request.postDataJSON().bookingBacklog) {
        expect(request.postDataJSON()).toEqual({ revision: 2, bookingBacklog: true })
        if (++attempts === 1) return route.abort()
        saved = true
        return route.fulfill({ json: { id: task, version: 1, values } })
      }
      expect(request.postDataJSON()).toEqual({ revision: 2 })
      return route.fulfill({ status: 400, json: { error: 'INVALID_RECORD',
        issues: [{ object: 'Task', id: task, code: 'task_booking_busy' }] } })
    }
    const patch = request.method() === 'PATCH'
    if (patch) {
      expect(request.postDataJSON()).toMatchObject({ revision: 1,
        values: { name: 'Voice over', start: expect.any(String), end: expect.any(String) } })
      values = { ...values, ...request.postDataJSON().values }
    }
    return route.fulfill({ json: { id: task, revision: patch ? 2 : 1, values } })
  })
  await page.goto('/crm/tasks/all')
  const entry = page.getByRole('textbox', { name: 'Add task' })
  await entry.fill('Voice over')
  await page.getByRole('button', { name: 'Tomorrow', exact: true }).click()
  await entry.press('Enter')
  await expect(page.getByText(/Choose another time or save/)).toBeVisible()
  await expect(entry).toHaveValue('Voice over')
  expect(saved).toBe(false)
  await page.getByRole('button', { name: 'Save in backlog' }).click()
  await expect.poll(() => attempts).toBe(1)
  await expect(entry).toBeEnabled()
  await expect(entry).toHaveValue('Voice over')
  await entry.press('Enter')
  await expect(entry).toHaveValue('')
  expect(attempts).toBe(2)
  expect(saved).toBe(true)
})

test('automatic booking offers to keep the changed dates on a task card without leaving the write queue', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const schedule = { start: 'start', end: 'end', duration: 'duration' }
  const component = (key: string, type = 'datetime') => ({ ...field(key, type), componentOnly: true })
  const fields = { ...schema.fields, start: component('start'), end: component('end'), duration: component('duration', 'integer') }
  const row = { version: 3, id: task, values: { name: 'Recording', status: 'open',
    start: '2026-03-20T08:30:15Z', end: '2026-03-20T09:30:15Z', duration: 3600 } }
  const refresh = await liveTaskCard(page, row, fields)
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, schedule, fields } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  const requests: string[] = []
  await page.route('**/api/web/records/Task/' + task, route => {
    const request = route.request()
    const { version, values, bookingBacklog } = request.postDataJSON()
    expect(version).toBe(3)
    expect(values).toEqual({ end: '2026-03-20T10:30:25Z', duration: 7210 })
    requests.push(request.headers()['idempotency-key'])
    if (!bookingBacklog) return route.fulfill({ status: 400, json: {
      error: 'INVALID_RECORD', issues: [{ object: 'Task', id: task, code: 'task_booking_busy' }],
    } })
    Object.assign(row.values, values)
    row.version++
    refresh()
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Task/record/' + task)
  await page.getByRole('button', { name: 'Dates and reminders' }).click()
  const duration = page.getByRole('dialog', { name: 'Dates and reminders' }).locator('[data-field-type=duration]').getByRole('textbox')
  await duration.press('Control+a')
  await duration.pressSequentially('00020010')
  await duration.press('Enter')
  const keep = page.getByRole('button', { name: 'Save in backlog' })
  await expect(keep).toBeVisible()
  expect(row.version).toBe(3)
  await keep.click()
  await expect.poll(() => row.version).toBe(4)
  expect(new Set(requests).size).toBe(2)
  await expect(keep).toHaveCount(0)
})

test('automatic booking waits for the backlog choice before moving a dated task to a board', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const row = { id: task, version: 4, values: { name: 'Rehearsal', status: 'open', boardId: null as string | null,
    start: '2026-03-20T08:30:00Z', end: '2026-03-20T09:30:00Z' } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskBoard', 'TaskList'].map(object => ({ object, navigation: false,
      serviceOnly: true, actions: object === 'Task' ? actions : ['read'] })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, board: relation('board', 'TaskBoard') },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Tracks' } }],
  } }))
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: {
    items: [{ id: folder, version: 1, values: { name: 'Studio', autoBooking: true } }],
  } }))
  await page.route('**/api/web/tasks/query', route => {
    const boardId = route.request().postDataJSON().boardId
    const items = !boardId || boardId === (row.values.boardId ?? 'none') ? [row] : []
    return route.fulfill({ json: { items, total: items.length } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    const [change] = route.request().postDataJSON().changes
    expect(change).toMatchObject({ id: task, version: 4, values: { boardId: folder } })
    if (!change.bookingBacklog) return route.fulfill({ status: 400, json: { error: 'INVALID_RECORD',
      issues: [{ object: 'Task', id: task, code: 'task_booking_busy' }] } })
    const next = { ...row, version: 5, values: { ...row.values, boardId: folder } }
    if (route.request().url().endsWith('/apply')) Object.assign(row, next)
    return route.fulfill({ json: { items: [next] } })
  })
  await page.goto('/crm/tasks/' + list)
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  await page.getByRole('button', { name: 'Without a board' }).click()
  const card = page.locator('[data-column="none"]').getByRole('button', { name: 'Rehearsal' })
  const lane = page.locator('[data-column="open"]')
  await card.dragTo(lane.locator('[data-items]'), { steps: 20 })
  const keep = page.getByRole('button', { name: 'Save in backlog' })
  await expect(keep).toBeVisible()
  await expect(card).toBeVisible()
  await keep.click()
  await expect(lane).toContainText('Rehearsal')
  expect(row.version).toBe(5)
})

test('the branch editor confirms detaching a subtask and moves its whole subtree with one versioned command', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const leaf = '476d662a-0e46-4595-b23b-6225a6f4e9ac'
  const board = '59907ccb-ade2-4aad-8c72-3f61c68d48ac'
  const origin = { listId: list, listName: 'Album' }
  const target = { listId: folder, listName: 'Release' }
  const branch = [
    { id: task, version: 4, relationAccess: { list: { canOpen: true }, parentTask: { canOpen: true } },
      values: { ...origin, name: 'Mix', parentTaskId: previous, parentTaskName: 'Track', boardId: null } },
    { id: member, version: 3, values: { ...origin, name: 'Vocals', parentTaskId: task, boardId: board, boardName: 'Sessions' } },
    { id: leaf, version: 2, values: { ...origin, name: 'Harmonies', parentTaskId: member, boardId: null } },
  ]
  const moved = branch.map((row, index) => ({ id: row.id, version: row.version + 1, values: {
    ...row.values, ...target, boardId: null, boardName: null, ...(!index && { parentTaskId: null, parentTaskName: null }),
  } }))
  let commits = 0
  let stale = true
  const proposals: unknown[] = []
  await page.route(/\/api\/web\/(records|tasks)(\/.*)?$/, route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice('/api/web/'.length)
    const send = (json: object) => route.fulfill({ json })
    switch (path) {
      case 'records': return send({ revision: 'r', items: [{ object: 'Task', actions, navigation: true }] })
      case 'records/Task/schema': return send({ ...schema, fields: { ...schema.fields,
        parentTask: relation('parentTask', 'Task'), board: relation('board', 'TaskBoard'),
      } })
      case 'records/TaskList/schema': case 'records/TaskBoard/schema':
        return send({ ...shared, object: path.split('/')[1], fields: { name: field('name') } })
      case 'records/TaskList/query': return send({ items: [{ id: folder, version: 1, values: { name: 'Release' } }] })
      case 'records/Task/query': return send({ items: [branch[0]] })
      case 'records/Task/capabilities': return send({ revision: 'r', items: branch.map(({ id, version }) => ({ id, version, actions })) })
      case 'tasks/query': {
        const query = req.postDataJSON()
        if (query.scope === 'subtree') {
          expect(query.id).toBe(task)
          return send({ items: branch.slice(1) })
        }
        return send({ items: commits ? moved : branch })
      }
      case 'tasks/preview':
        proposals.push(req.postDataJSON().changes)
        return send({ items: moved })
      case 'tasks/apply':
        expect(req.headers()['idempotency-key']).toBeTruthy()
        expect(req.postDataJSON().changes).toEqual(proposals.at(-1))
        if (stale) {
          stale = false
          branch[2].version++
          moved[2].version++
          return route.fulfill({ status: 409, json: { error: 'version_conflict' } })
        }
        commits++
        return send({ items: moved })
      default: return route.fallback()
    }
  })
  await page.goto('/crm/tasks/all')
  const dialog = page.getByRole('dialog', { name: 'Move branch' })
  const move = dialog.getByRole('button', { name: 'Detach and move' })
  for (const cancel of [true, false]) {
    await page.getByRole('button', { name: 'Task actions · Mix' }).click()
    await page.getByRole('menuitem', { name: 'Move branch' }).click()
    await dialog.getByRole('group', { name: 'Task list' }).getByRole('button', { name: 'Clear' }).click()
    await dialog.getByRole('combobox', { name: 'Task list' }).click()
    await page.getByRole('option', { name: 'Release' }).click()
    await dialog.getByRole('button', { name: 'Preview changes' }).click()
    await expect(dialog).toContainText('Harmonies')
    await expect(move).toBeVisible()
    expect(proposals.at(-1)).toEqual([
      { id: task, version: 4, values: { listId: folder, parentTaskId: null } },
      { id: member, version: 3, values: { listId: folder, boardId: null } },
      { id: leaf, version: 2, values: { listId: folder } },
    ])
    expect(commits).toBe(0)
    if (cancel) {
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await page.getByRole('button', { name: 'Leave without saving' }).click()
    } else {
      await move.click()
      await expect(dialog).toContainText('The data has changed')
      await expect(move).toHaveCount(0)
      expect(commits).toBe(0)
      await dialog.getByRole('button', { name: 'Preview changes' }).click()
      await expect(move).toBeVisible()
      expect(proposals.at(-1)).toContainEqual({ id: leaf, version: 3, values: { listId: folder } })
      await move.click()
    }
    await expect(dialog).toHaveCount(0)
  }
  expect(commits).toBe(1)
})

async function taskDragFixture(page: Page) {
  const origin = { id: list, version: 1, values: { name: 'Studio', private: true } }
  const target = { id: folder, version: 1, values: { name: 'Release', private: false } }
  const boards = [{ id: member, version: 1, values: { name: 'Main' } },
    { id: previous, version: 1, values: { name: 'Mastering' } }]
  const row: RecordRow = { id: task, version: 4, relationAccess: { assignee: { canOpen: true } },
    values: { name: 'Mix', status: 'open', listId: list, listName: 'Studio',
      parentTaskId: previous, parentTaskName: 'Track', boardId: null, stageId: null, position: 10,
      assigneeId: member, assigneeName: 'Alex', deadline: '2026-03-07T01:00:00Z' } }
  const plans: unknown[] = []
  await page.route(/\/api\/web\/(records|tasks)(\/.*)?$/, route => {
    const req = route.request()
    const send = (json: object) => route.fulfill({ json })
    const path = new URL(req.url()).pathname.slice('/api/web/'.length)
    switch (path) {
      case 'records': return send({ revision: 'r', items: [
        { object: 'Task', actions, serviceOnly: true, navigation: false },
        ...['TaskList', 'TaskBoard', 'TaskStage'].map(object => ({ object, actions: ['read'], serviceOnly: true, navigation: false })),
      ] })
      case 'records/Task/schema': return send({ ...schema, fields: { ...schema.fields,
        parentTask: relation('parentTask', 'Task'), board: relation('board', 'TaskBoard'),
        stage: relation('stage', 'TaskStage'), position: field('position', 'integer'),
        start: field('start', 'datetime'), deadline: field('deadline', 'datetime'),
      } })
      case 'records/TaskList/schema': case 'records/TaskBoard/schema':
        return send({ ...shared, object: path.split('/')[1], fields: { name: field('name') } })
      case 'records/TaskList/query':
        return send({ items: [origin, target].filter(item => !req.postDataJSON().id || req.postDataJSON().id === item.id) })
      case 'records/TaskBoard/capabilities': return send({ revision: 'r', items: boards.filter(item =>
        req.postDataJSON().ids.includes(item.id)).map(({ id, version }) => ({ id, version, actions: ['read'] })) })
      case 'records/TaskBoard/query':
        return send({ items: boards.filter(item => !req.postDataJSON().id || req.postDataJSON().id === item.id) })
      case 'records/TaskStage/query':
        return send({ items: req.postDataJSON().filter.value === previous ?
          [{ id: member, version: 1, values: { name: 'Review', outcome: 'open' } },
            { id: folder, version: 1, values: { name: 'Signed off', outcome: 'completed' } }] : [] })
      case 'records/Task/capabilities': return send({ revision: 'r', items: [{ id: task, version: row.version, actions }] })
      case 'records/Task/query': return send({ items: [row] })
      case 'records/User/query': return send({ items: [] })
      case 'tasks/query': {
        const { id, boardId, deadlineWeek } = req.postDataJSON()
        const matches = id === row.values.listId && (!boardId || boardId === row.values.boardId) &&
          (!deadlineWeek || row.values.deadline === null)
        return send({ items: matches ? [row] : [] })
      }
      case 'tasks/preview':
      case 'tasks/apply': {
        const { changes } = req.postDataJSON()
        plans.push(changes)
        const patch = changes[0].values
        const next = { ...row, version: row.version + 1, values: { ...row.values, ...patch,
          ...(patch.listId && { listName: 'Release' }), ...(patch.parentTaskId === null && { parentTaskName: null }),
          ...(patch.stageId === folder && { status: 'completed' }), ...(patch.assigneeId === null && { assigneeName: null }) } }
        if (path === 'tasks/apply') {
          expect(req.headers()['idempotency-key']).toBeTruthy()
          Object.assign(row, next)
        }
        return send({ items: [next] })
      }
      default: return route.fallback()
    }
  })
  await page.goto('/crm/tasks/' + list)
  const source = page.locator('li[data-record="' + task + '"]')
  const release = page.locator('[data-shell=menu]').getByRole('button', { name: 'Release', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Move branch' })
  await expect(source).toHaveAttribute('tabindex', '0')
  return { source, release, dialog, plans }
}

test('task drag to a sidebar list waits for detachment confirmation and keeps the original version', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { source, release, dialog, plans } = await taskDragFixture(page)
  await source.dragTo(release, { steps: 14, sourcePosition: { x: 5, y: 10 } })
  await expect(dialog).toContainText('Release')
  expect(plans).toEqual([])
  await dialog.getByRole('button', { name: 'Preview changes' }).click()
  const changes = [{ id: task, version: 4, values: { listId: folder, parentTaskId: null } }]
  await expect(dialog.getByRole('button', { name: 'Detach and move' })).toBeVisible()
  expect(plans).toEqual([changes])
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'Leave without saving' }).click()
  await expect(dialog).toHaveCount(0)
  expect(plans).toEqual([changes])
})

async function dragOver(page: Page, target: Locator) {
  await expect(target).toBeVisible()
  const box = (await target.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 })
}

async function pickUpTask(page: Page) {
  const source = page.locator('li[data-record="' + task + '"]')
  await expect(source).toHaveAttribute('tabindex', '0')
  const from = (await source.boundingBox())!
  await page.mouse.move(from.x + 5, from.y + 10)
  await page.mouse.down()
  await page.mouse.move(from.x + 30, from.y + 10, { steps: 5 })
  await expect(page.locator('[data-row-preview]')).toBeVisible()
}

test('task drag survives a list change and opens a specific board before release', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { source, release, dialog, plans } = await taskDragFixture(page)
  await pickUpTask(page)
  await dragOver(page, release)
  await expect(page).toHaveURL('/crm/tasks/' + folder)
  await expect(source).toHaveCount(0)
  const boards = page.getByRole('tab', { name: 'Boards' })
  await dragOver(page, boards)
  await expect(boards).toHaveAttribute('aria-selected', 'true')
  const mastering = page.getByRole('button', { name: 'Mastering', exact: true })
  await dragOver(page, mastering)
  await expect(mastering).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('region', { name: 'Review', exact: true })).toBeVisible()
  await expect(dialog).toHaveCount(0)
  expect(plans).toEqual([])
  await page.mouse.up()
  await expect(dialog).toContainText('Release')
  await expect(dialog).toContainText('Mastering')
  await dialog.getByRole('button', { name: 'Preview changes' }).click()
  await dialog.getByRole('button', { name: 'Detach and move' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Review', exact: true })).toContainText('Mix')
  const changes = [{ id: task, version: 4, values: { listId: folder, boardId: previous, stageId: member, parentTaskId: null } }]
  expect(plans).toEqual([changes, changes])
})

test('task drag onto a named column in the same list changes just the board and column', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { dialog, plans } = await taskDragFixture(page)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Show flat list' }).click()
  await pickUpTask(page)
  await dragOver(page, page.getByRole('tab', { name: 'Boards' }))
  await dragOver(page, page.getByRole('button', { name: 'Mastering', exact: true }))
  await dragOver(page, page.getByRole('region', { name: 'Signed off', exact: true }))
  await page.mouse.up()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Signed off', exact: true })).toContainText('Mix')
  const changes = [{ id: task, version: 4, values: { boardId: previous, stageId: folder } }]
  expect(plans).toEqual([changes, changes])
})

test('a list drop keeps a named terminal column and the result across a rejected preview', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { dialog, plans } = await taskDragFixture(page)
  const changes = [{ id: task, version: 4, values: { boardId: previous, stageId: folder } }]
  const complete = [{ ...changes[0], values: { ...changes[0].values, outcome: 'Mastered' } }]
  let checks = 0
  await page.route('**/api/web/tasks/preview', route => {
    if (checks === 2) return route.fallback()
    expect(route.request().postDataJSON().changes).toEqual(checks ? complete : changes)
    const code = checks++ ? 'task_dependency' : 'task_outcome'
    return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [{ code }] } })
  })
  await page.route('**/api/web/tasks/query', route => {
    if (route.request().postDataJSON().scope !== 'openPredecessors') return route.fallback()
    return route.fulfill({ json: { items: [{ id: member, version: 1, values: { name: 'Record vocals', status: 'open' } }] } })
  })
  await pickUpTask(page)
  await dragOver(page, page.getByRole('tab', { name: 'Boards' }))
  await dragOver(page, page.getByRole('button', { name: 'Mastering', exact: true }))
  const target = page.locator('[data-column][aria-label="Signed off"]')
  await dragOver(page, target)
  await page.mouse.up()
  const preview = dialog.getByRole('button', { name: 'Save' })
  const result = dialog.getByRole('textbox', { name: 'Result' })
  await expect(result).toBeVisible()
  await expect(preview).toBeDisabled()
  await result.fill('Mastered')
  await preview.click()
  await expect(dialog.getByRole('link', { name: 'Record vocals' })).toHaveAttribute('href', '/crm/Task/record/' + member)
  await expect(result).toHaveValue('Mastered')
  await expect(target).not.toContainText('Mix')
  expect(plans).toEqual([])
  await preview.click()
  await expect(dialog).toHaveCount(0)
  await expect(target).toContainText('Mix')
  expect(plans).toEqual([complete, complete])
})

for (const interruption of ['Escape', 'access loss', 'version conflict']) {
  test('task drag through a list change stops on ' + interruption + ' before release', async ({ page, iam }) => {
    iam.state = 'authenticated'
    const { source, release, dialog, plans } = await taskDragFixture(page)
    await pickUpTask(page)
    await dragOver(page, release)
    await expect(page).toHaveURL('/crm/tasks/' + folder)
    await expect(source).toHaveCount(0)
    if (interruption === 'Escape') await page.keyboard.press('Escape')
    else await page.route('**/api/web/records/Task/query', route => interruption === 'access loss' ?
      route.fulfill({ status: 403, json: { error: 'forbidden' } }) :
      route.fulfill({ json: { items: [{ id: task, version: 5, values: { name: 'Updated elsewhere' } }] } }))
    await page.mouse.up()
    if (interruption === 'Escape') {
      await expect(dialog).toHaveCount(0)
      await expect(page.getByText('Mix', { exact: true })).toHaveCount(0)
    } else {
      await expect(dialog).toContainText(interruption === 'access loss' ?
        'Access denied or the item is no longer available' : 'The data has changed')
      await expect(dialog.getByRole('button', { name: 'Save' })).toHaveCount(0)
    }
    expect(plans).toEqual([])
  })
}

test('task drag directly onto Boards offers a choice and keeps the current list', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { source, dialog, plans } = await taskDragFixture(page)
  await source.dragTo(page.getByRole('tab', { name: 'Boards' }), { steps: 10, sourcePosition: { x: 5, y: 10 } })
  await expect(dialog.getByRole('combobox', { name: 'Board', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(plans).toEqual([])
})

test('task drag directly onto By assignee lets the user choose just the assignment', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { source, plans } = await taskDragFixture(page)
  await source.dragTo(page.getByRole('tab', { name: 'By assignee' }), { steps: 10, sourcePosition: { x: 5, y: 10 } })
  const dialog = page.getByRole('dialog', { name: 'Change assignee' })
  await expect(dialog).toContainText('Alex')
  await expect(dialog.getByRole('combobox', { name: 'Board', exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Clear' }).click()
  await dialog.getByRole('combobox', { name: 'Assignee' }).press('Escape')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toHaveCount(0)
  expect(plans).toEqual(Array(2).fill([{ id: task, version: 4, values: { assigneeId: null } }]))
})

test('task drag directly onto Week offers only the deadline and accepts cancellation', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { source, plans } = await taskDragFixture(page)
  await source.dragTo(page.getByRole('tab', { name: 'Week' }), { steps: 10, sourcePosition: { x: 5, y: 10 } })
  const dialog = page.getByRole('dialog', { name: 'Change deadline' })
  await expect(dialog).toContainText('Deadline')
  await expect(dialog).not.toContainText('Start')
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(plans).toEqual([])
})

test('task drag across Week reaches the offscreen backlog without changing the schedule', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 1280, height: 800 })
  const { plans } = await taskDragFixture(page)
  await pickUpTask(page)
  await dragOver(page, page.getByRole('tab', { name: 'Week' }))
  const backlog = page.getByRole('region', { name: 'No deadline', exact: true })
  await expect(backlog).toBeVisible()
  await expect(backlog).not.toBeInViewport()
  const board = (await page.locator('.record-board').boundingBox())!
  await page.mouse.move(board.x + board.width - 8, board.y + board.height / 2, { steps: 14 })
  await expect(backlog).toBeInViewport({ ratio: 0.9 })
  await dragOver(page, backlog)
  expect(plans).toEqual([])
  await page.mouse.up()
  await expect(backlog).toContainText('Mix')
  const changes = [{ id: task, version: 4, values: { deadline: null } }]
  expect(plans).toEqual([changes, changes])
})

test('a task card confirms rebooking in the selected role before replacing its assignee', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const boardId = 'ce9100b6-47f4-4d37-b6ee-000000000007'
  const bookingId = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  const row = { version: 3, id: task, values: { name: 'Sound check', status: 'open', assigneeId: previous, assigneeName: 'Alex' },
    relationAccess: { assignee: { canOpen: true } } }
  const refresh = await liveTaskCard(page, row, schema.fields)
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  await page.route('**/api/web/records/User/query', route => route.fulfill({ json: {
    items: [{ id: member, version: 2, values: { name: 'Anna' } }],
  } }))
  const roles = [list, folder]
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: {
    items: [{ id: boardId, version: 1, values: { resources: roles.map(id => ({ id, canOpen: true })) } }],
  } }))
  for (const id of roles) await page.route('**/api/web/records/PlanningResource/' + id + '*', route => route.fulfill({ json: {
    id, version: 5, values: { name: id === list ? 'Studio engineer' : 'Mixer', kind: 'person', contactId: member },
    relationAccess: { contact: { canOpen: true } },
  } }))
  const values = { assigneeId: member }
  const rebook = { booking: { id: bookingId, version: 7 }, performer: { id: folder, version: 5 } }
  const replacement = { version: 3, values, rebook }
  const requests: string[] = []
  await page.route('**/api/web/records/Task/' + task, route => {
    const request = route.request()
    requests.push(request.headers()['idempotency-key'])
    if (!request.postDataJSON().rebook) {
      expect(request.postDataJSON()).toEqual({ version: 3, values })
      return route.fulfill({ status: 400, json: { error: 'INVALID_RECORD',
        issues: [{ object: 'Task', id: task, field: 'assignee', code: 'task_rebook', params: { boardId, bookingId, bookingVersion: 7 } }] } })
    }
    expect(request.postDataJSON()).toEqual(replacement)
    row.version++
    Object.assign(row.values, values, { assigneeName: 'Anna' })
    refresh()
    return route.fulfill({ json: row })
  })
  await page.route('**/api/web/tasks/preview', route => {
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: task, ...replacement }] })
    return route.fulfill({ json: { items: [{ ...row, version: 4, values: { ...row.values, ...values, assigneeName: 'Anna' } }] } })
  })
  await page.goto('/crm/Task/record/' + task)
  const field = page.locator('[data-placement=assignee]')
  await expect(field).toContainText('Alex')
  await field.getByRole('button', { name: 'Clear' }).click()
  await page.getByRole('option', { name: 'Anna' }).click()
  const dialog = page.getByRole('dialog', { name: 'Rebook for the new assignee' })
  await expect(dialog).toBeVisible()
  expect(row.version).toBe(3)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(field).toContainText('Alex')
  expect(row.version).toBe(3)
  await field.getByRole('button', { name: 'Clear' }).click()
  await page.getByRole('option', { name: 'Anna' }).click()
  await dialog.getByRole('combobox', { name: 'Performer' }).click()
  await page.getByRole('option', { name: 'Mixer' }).click()
  await dialog.getByRole('button', { name: 'Check and rebook' }).click()
  await expect.poll(() => row.version).toBe(4)
  await expect(dialog).toHaveCount(0)
  await expect(field).toContainText('Anna')
  expect(new Set(requests).size).toBe(3)
})

test('personal task folders keep an invited list on another device without changing the owner’s placement', async ({ page, iam, browser }) => {
  iam.state = 'authenticated'
  const anna = await browser.newPage()
  const other = await browser.newPage()
  const ownerFolder = 'Studio'
  const workspace = () => ({
    workspace: { revision: 0, formatVersion: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: false, aclRevision: 1,
  })
  const boris = workspace()
  const listeners = new Map<Page, () => void>()
  for (const tab of [page, anna, other]) {
    if (tab !== page) await iam.attach(tab)
    const owner = tab === anna
    const state = owner ? workspace() : boris
    if (owner) {
      await tab.route('**/api/web/iam/auth', route => route.fulfill({ json: {
        state: 'authenticated', subjectId: member, csrfToken: 'fixture-session-csrf',
      } }))
      await tab.route('**/api/web/profile', route => route.fulfill({ json: {
        ...iam.profile, subjectId: member, version: 1,
      } }))
    }
    await routeLive(tab, socket => socket.onMessage(() => {
      listeners.set(tab, () => socket.send(JSON.stringify({ type: 'update', settings: ['workspace'] })))
      socket.send(JSON.stringify({ type: 'ready', personal: true }))
    }))
    await tab.route('**/api/web/workspace', route => route.fulfill({ json: state }))
    await tab.route('**/api/web/workspace/preferences', route => {
      const edit = route.request().postDataJSON()
      expect(edit.revision).toBe(state.personal.revision)
      state.personal = { revision: state.personal.revision + 1, values: edit.values }
      if (!owner) listeners.get(tab === page ? other : page)?.()
      return route.fulfill({ json: state })
    })
    await tab.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
      { object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] },
      { object: 'TaskList', navigation: false, serviceOnly: true, actions: ['read'] },
    ] } }))
    await tab.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
    await tab.route('**/api/web/records/TaskList/query', route => {
      const fields = route.request().postDataJSON().fields
      return route.fulfill({ json: { items: [{ id: list, version: 1, values: {
        name: 'Sound check', private: true, ...owner && fields.includes('folder') && { folderId: folder, folderName: ownerFolder },
      } }] } })
    })
    await tab.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  }
  const personal = (tab: Page) => tab.locator('[data-shell=menu]').getByRole('group', { name: 'Personal', exact: true })
  const button = (tab: Page, name: string) => personal(tab).getByRole('button', { name, exact: true })
  await Promise.all([page, anna, other].map(tab => openLiveWorkspace(tab, '/crm/tasks/all')))
  await expect.poll(() => listeners.size).toBe(3)
  await expect(button(other, 'Sound check')).toBeVisible()
  await expect(button(page, 'Sound check')).toBeVisible()
  await expect(button(page, ownerFolder)).toHaveCount(0)
  await button(page, 'Add · Personal').click()
  await expect(page.getByRole('menuitem')).toHaveText(['Folder'])
  await page.getByRole('menuitem', { name: 'Folder' }).click()
  const label = page.getByRole('textbox', { name: 'Menu label' })
  await label.fill('Tour')
  await label.press('Enter')
  await button(page, 'List actions · Sound check').click()
  await expect(page.getByRole('menuitem', { name: 'Settings' })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Move to folder' }).hover()
  const moved = page.waitForResponse('**/workspace/preferences')
  await page.getByRole('menuitem', { name: 'Tour', exact: true }).click()
  await moved
  const collapsed = page.waitForResponse('**/workspace/preferences')
  await button(page, 'Tour').click()
  await collapsed
  await expect(button(page, 'Sound check')).toHaveCount(0)
  await expect(button(other, 'Tour')).toHaveAttribute('aria-expanded', 'false')
  await expect(button(other, 'Sound check')).toHaveCount(0)
  await button(other, 'Tour').click()
  await expect(button(other, 'Sound check')).toBeVisible()
  await expect(button(anna, 'Tour')).toHaveCount(0)
  await button(anna, ownerFolder).click()
  await expect(button(anna, 'Sound check')).toHaveCount(0)
  await button(anna, 'Add · Personal').click()
  await anna.getByRole('menuitem', { name: 'Folder' }).click()
  const newFolder = anna.getByRole('textbox', { name: 'Menu label' })
  await newFolder.fill('Mixing')
  await button(anna, ownerFolder).click()
  await expect(button(anna, 'Mixing')).toBeVisible()
  await expect(button(anna, 'Sound check')).toBeVisible()
  await button(anna, 'Mixing').press('Shift+ArrowUp')
  await expect(personal(anna).getByRole('button', { name: /^(Studio|Mixing)$/ })).toHaveText(['Mixing', 'Studio'])
  await button(anna, 'More · Studio').click()
  await anna.getByRole('menuitem', { name: 'Delete' }).click()
  await expect(button(anna, 'Sound check')).toBeVisible()
  await expect(button(other, 'Mixing')).toHaveCount(0)
  await button(other, 'More · Tour').click()
  await other.getByRole('menuitem', { name: 'Rename' }).click()
  const rename = other.getByRole('textbox', { name: 'Menu label' })
  await rename.fill('Rehearsals')
  await rename.press('Enter')
  await expect(button(page, 'Rehearsals')).toBeVisible()
  await button(other, 'More · Rehearsals').click()
  await other.getByRole('menuitem', { name: 'Delete' }).click()
  await expect(button(other, 'Rehearsals')).toHaveCount(0)
  await expect(button(other, 'Sound check')).toBeVisible()
  await expect(button(page, 'Rehearsals')).toHaveCount(0)
  await Promise.all([page, anna].map(tab => Promise.all([
    tab.waitForResponse('**/api/web/records/TaskList/query'), tab.reload(),
  ])))
  await expect(button(page, 'Sound check')).toBeVisible()
  await expect(button(page, 'Rehearsals')).toHaveCount(0)
  await expect(button(anna, 'Mixing')).toBeVisible()
  await expect(button(anna, ownerFolder)).toHaveCount(0)
  await expect(button(anna, 'Sound check')).toBeVisible()
  await Promise.all([anna.close(), other.close()])
})

test('shared task folders use the published order and disappear with the last accessible list in an open menu', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let resync: (() => void) | undefined
  await routeLive(page, socket => socket.onMessage(() => {
    resync = () => socket.send(JSON.stringify({ type: 'resync' }))
    socket.send(JSON.stringify({ type: 'ready', personal: true }))
  }))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { revision: 1, formatVersion: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: false, aclRevision: 1,
    adminActions: { tasks: ['read'] },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] },
    { object: 'TaskList', navigation: false, serviceOnly: true, actions: ['read'] },
    { object: 'TaskFolder', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  const items = [
    { id: list, version: 1, values: { name: 'Rehearsals', private: false, position: 1, folderId: folder, folderName: 'Studio' },
      relatedValues: { 'folder.position': 3 } },
    { id: previous, version: 1, values: { name: 'Travel', private: false, position: 2 } },
  ]
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: { items } }))
  const folders = [
    { id: folder, version: 1, values: { name: 'Studio', position: 3 } },
    { id: task, version: 1, values: { name: 'Empty', position: 1 } },
  ]
  await page.route('**/api/web/records/TaskFolder/query', route => route.fulfill({ json: { items: folders } }))
  await page.goto('/crm/tasks/' + list)
  const group = page.locator('[data-shell=menu]').getByRole('group', { name: 'Shared', exact: true })
  const lists = group.getByRole('button', { name: /^(Empty|Travel|Studio|Rehearsals)$/ })
  await expect(lists).toHaveText(['Empty', 'Travel', 'Studio', 'Rehearsals'])
  await expect.poll(() => !!resync).toBe(true)
  await expect(page).toHaveURL('/crm/tasks/' + list)
  items.shift()
  folders.shift()
  resync!()
  await expect(lists).toHaveText(['Empty', 'Travel'])
  await expect(page).toHaveURL('/crm/tasks/all')
})

for (const status of [503, 403]) test('a list reader sees task types after a shared board returns ' + status, async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskList', 'TaskBoard', 'TaskType'].map(object => ({ object, navigation: false, serviceOnly: true, actions: ['read'] })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/TaskList/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskList', fields: { name: field('name'), board: relation('board', 'TaskBoard') },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: { items: [
    { id: list, version: 3, values: { name: 'Studio', private: false, boardId: previous } },
  ] } }))
  let lookups = 0, typeQueries = 0
  await page.route('**/api/web/records/TaskBoard/query', route => {
    const { id, filter } = route.request().postDataJSON()
    if (id) {
      expect(id).toBe(previous)
      if (++lookups === 1) return route.fulfill({ status, json: { error: 'unavailable' } })
    } else expect(filter).toEqual({ field: 'list', op: 'has', value: list })
    return route.fulfill({ json: { items: [{ id: id || member, version: 2, values: { name: id ? 'Legacy' : 'Recording' } }] } })
  })
  await page.route('**/api/web/records/TaskType/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskType', fields: { name: field('name'), board: relation('board', 'TaskBoard'),
      personMode: { ...field('personMode', 'enum'), settings: { options: ['none', 'wip', 'booking'] } },
      requireOutcome: field('requireOutcome', 'boolean') },
  } }))
  await page.route('**/api/web/records/TaskType/query', route => {
    const { filter } = route.request().postDataJSON()
    typeQueries++
    expect(filter).toEqual({ op: 'or', args: [
      { field: 'board', op: 'has', value: member },
      ...status === 503 ? [{ field: 'board', op: 'has', value: previous }] : [],
      { field: 'board', op: 'isNull' },
    ] })
    return route.fulfill({ json: { items: [
      { id: task, version: 4, values: { name: 'Listen', boardId: member, personMode: 'booking', requireOutcome: true } },
      { id: folder, version: 2, values: { name: 'Print', boardId: null, personMode: 'none', requireOutcome: false } },
      ...status === 503 ? [{ id: list, version: 1, values: { name: 'Mix', boardId: previous } }] : [],
    ] } })
  })
  await page.goto('/crm/tasks/' + list)
  await expect(page.getByRole('button', { name: 'List actions · Studio' })).toBeVisible()
  await page.getByRole('button', { name: 'List actions · Studio' }).click()
  await expect(page.getByRole('menuitem')).toHaveText(['Settings'])
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings · Studio' })
  await expect(dialog.getByRole('tab', { name: 'Task types' })).toHaveAttribute('aria-selected', 'true')
  if (status === 503) {
    const retry = dialog.getByText(/· Retry/)
    await expect(retry).toBeVisible()
    expect(typeQueries).toBe(0)
    await retry.click()
    await expect(dialog.getByRole('listitem').filter({ hasText: 'Mix' })).toContainText('Legacy')
  }
  await expect(dialog.getByRole('listitem').filter({ hasText: 'Listen' })).toContainText('Recording')
  expect(lookups).toBe(status === 503 ? 2 : 1)
  if (status === 403) await expect(dialog.getByText(/Legacy|· Retry/)).toHaveCount(0)
  await expect(dialog.getByRole('listitem').filter({ hasText: 'Listen' })).toContainText('Personal attendance')
  await expect(dialog.getByRole('listitem').filter({ hasText: 'Listen' })).toContainText('Require a result')
  await expect(dialog.getByRole('listitem').filter({ hasText: 'Print' })).toContainText('No board')
  await expect(dialog.getByRole('button', { name: /^(Create|Edit|Delete|Save|More)/ })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page).toHaveURL('/crm/tasks/' + list)
})

test('a type editor can change a CRM board type without publishing the list draft or rebinding any tasks', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const type = { id: task, version: 5, values: { name: 'Draft', boardId: member, personMode: 'wip', requireOutcome: true } }
  const other = { id: previous, version: 1, values: { name: 'Review' } }
  const checks: string[][] = []
  const writes: unknown[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', serviceOnly: true, navigation: false, actions: ['read'] },
    { object: 'Deal', navigation: true, actions: ['read'], tasksEnabled: true, pluralLabel: 'Deals' },
    { object: 'TaskBoard', navigation: false, actions: ['read'] },
    { object: 'TaskType', navigation: false, actions: ['read', 'update', 'delete'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/TaskBoard/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ field: 'crmObject', op: 'eq', value: 'Deal' })
    return route.fulfill({ json: { items: [{ id: member, version: 1, values: { name: 'Sales' } }] } })
  })
  await page.route('**/api/web/records/TaskType/*', route => {
    const key = route.request().url().split('/').at(-1)
    if (key === 'schema') return route.fulfill({ json: { ...shared, object: 'TaskType', fields: {
      name: field('name'), board: relation('board', 'TaskBoard'), requireOutcome: field('requireOutcome', 'boolean'),
      personMode: { ...field('personMode', 'enum'), settings: { options: ['none', 'wip', 'booking'] } },
    } } })
    if (key === 'query') return route.fulfill({ json: { items: [{ ...type, ruleStates: { requireOutcome: { editable: false } } }, other] } })
    if (key === 'capabilities') {
      const { ids } = route.request().postDataJSON()
      checks.push(ids)
      if (checks.length === 1) return route.fulfill({ status: 503 })
      return route.fulfill({ json: { revision: 'r', items: [type, other].filter(row => ids.includes(row.id))
        .map(({ id, version }) => ({ id, version, actions: ['read', 'update'] })) } })
    }
    expect(key).toBe(task)
    expect(route.request().method()).toBe('PATCH')
    writes.push(route.request().postDataJSON())
    if (writes.length === 1) return route.fulfill({ status: 422, json: { error: 'INVALID', issues: [{ code: 'task_outcome' }] } })
    if (writes.length === 2) {
      type.version++
      type.values.name = 'Published concurrently'
      return route.fulfill({ status: 409, json: { error: 'record_version_conflict', current: type } })
    }
    Object.assign(type.values, route.request().postDataJSON().values)
    type.version++
    return route.fulfill({ json: type })
  })
  await page.goto('/crm/tasks/crm-Deal')
  await page.getByRole('button', { name: 'List actions · Deals' }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings · Deals' })
  await dialog.getByRole('button', { name: 'Choose color' }).click()
  await page.getByRole('button', { name: 'teal', exact: true }).click()
  await dialog.getByRole('tab', { name: 'Task types' }).click()
  await dialog.getByText(/Retry/).click()
  await expect(dialog.getByRole('button', { name: 'More · Review' })).toBeVisible()
  expect(checks).toEqual([[task, previous], [task, previous]])
  await expect(dialog.getByRole('button', { name: 'More · Draft' })).toBeVisible()
  await dialog.getByRole('button', { name: 'More · Draft' }).click()
  await expect(page.getByRole('menuitem')).toHaveText(['Edit'])
  await page.getByRole('menuitem', { name: 'Edit' }).click()
  const name = dialog.getByRole('textbox', { name: 'Name' })
  await expect(name).toHaveValue('Draft')
  await name.fill('Compose')
  await expect(dialog.getByRole('combobox', { name: 'Board' })).toHaveCount(0)
  await expect(dialog.getByRole('switch', { name: 'Require a result' })).toHaveCount(0)
  await dialog.getByRole('combobox', { name: 'Performer workload' }).click()
  await page.getByRole('option', { name: 'Personal attendance' }).click()
  const save = dialog.getByRole('button', { name: 'Save', exact: true })
  await save.click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(name).toHaveValue('Compose')
  await save.click()
  const conflict = page.getByRole('dialog', { name: 'Name', exact: true })
  await expect(conflict).toContainText('Published concurrently')
  await expect(conflict).toContainText('Compose')
  await conflict.getByRole('button', { name: 'Replace with mine' }).click()
  await expect(dialog.getByRole('listitem').first()).toContainText('Compose')
  await expect(dialog.getByRole('listitem').first()).toContainText('Sales')
  const patch = { version: 5, values: { name: 'Compose', personMode: 'booking' } }
  expect(writes).toEqual([patch, patch, { ...patch, version: 6 }])
  await dialog.getByRole('tab', { name: 'List', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Choose color' })).toHaveAccessibleDescription('teal')
  await expect(page).toHaveURL('/crm/tasks/crm-Deal')
})

test('type management in a shared list supports scoped creation, cancellation and deletion without list edit rights', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const types: RecordRow[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskList', 'TaskBoard', 'TaskType'].map(object => ({ object, navigation: false, serviceOnly: true,
      actions: object === 'TaskType' ? [...actions, 'delete'] : ['read'] })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: { items: [
    { id: list, version: 3, values: { name: 'Studio', private: false, boardId: null } },
  ] } }))
  await page.route('**/api/web/records/TaskBoard/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ field: 'list', op: 'has', value: list })
    return route.fulfill({ json: { items: [{ id: member, version: 2, values: { name: 'Recording' } }] } })
  })
  await page.route('**/api/web/records/TaskType/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskType', fields: { name: field('name'), board: relation('board', 'TaskBoard'),
      personMode: { ...field('personMode', 'enum'), settings: { options: ['none', 'wip', 'booking'] } },
      requireOutcome: field('requireOutcome', 'boolean') },
  } }))
  await page.route('**/api/web/records/TaskType/query', route => route.fulfill({ json: { items: types } }))
  await page.route('**/api/web/records/TaskType/capabilities', route => route.fulfill({ json: { revision: 'r',
    items: types.map(({ id, version }) => ({ id, version, actions: [...actions, 'delete'] })),
  } }))
  await page.route('**/api/web/records/TaskType', route => {
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    const { values } = route.request().postDataJSON()
    const row = { id: task, version: 1, values }
    types.push(row)
    return route.fulfill({ status: 201, json: row })
  })
  await page.goto('/crm/tasks/' + list)
  await page.getByRole('button', { name: 'List actions · Studio' }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings · Studio' })
  const create = dialog.getByRole('button', { name: 'Create', exact: true })
  const name = dialog.getByRole('textbox', { name: 'Name' })
  await expect(create).toBeVisible()
  await create.click()
  await name.fill('Discard')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('alertdialog', { name: 'Save changes?' }).getByRole('button', { name: 'No' }).click()
  await expect(name).toHaveCount(0)
  await create.click()
  await name.fill('Listen')
  const board = dialog.getByRole('combobox', { name: 'Board' })
  await expect(board).toHaveText('No board')
  await expect(board).toHaveAccessibleDescription('A type without a board is available in every list.')
  await board.click()
  await expect(page.getByRole('option')).toHaveText(['No board', 'Recording'])
  await page.getByRole('option', { name: 'Recording' }).click()
  const workload = dialog.getByRole('combobox', { name: 'Performer workload' })
  await expect(workload).toContainText('WIP')
  await workload.click()
  await page.getByRole('option', { name: 'Personal attendance' }).click()
  await dialog.getByRole('switch', { name: 'Require a result' }).click()
  await create.click()
  await expect(dialog.getByRole('listitem')).toContainText('Listen')
  expect(types).toEqual([{ id: task, version: 1, values: { name: 'Listen', boardId: member, personMode: 'booking', requireOutcome: true } }])

  await page.route('**/api/web/records/TaskType/' + task + '/lifecycle-preview', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 1, action: 'delete' })
    return route.fulfill({ json: { total: 1, counts: { TaskType: 1 } } })
  })
  await page.route('**/api/web/records/TaskType/' + task + '?version=1', route => {
    expect(route.request().method()).toBe('DELETE')
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    types.pop()
    return route.fulfill({ status: 204 })
  })
  const more = dialog.getByRole('button', { name: 'More · Listen' })
  await more.press('ArrowDown')
  const remove = page.getByRole('menuitem', { name: 'Delete' })
  await expect(remove).toHaveAttribute('data-variant', 'destructive')
  await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(remove).toBeFocused()
  await expectDanger(remove)
  await page.keyboard.press('Enter')
  const confirm = page.getByRole('alertdialog', { name: 'Move to trash' })
  await expect(confirm).toBeFocused()
  await expectDanger(confirm.getByRole('button', { name: 'Confirm' }), 'background-color')
  await expectNonDestructive(confirm.getByRole('button', { name: 'Cancel' }))
  await page.keyboard.press('Escape')
  await expect(confirm).toHaveCount(0)
  expect(types).toHaveLength(1)
  await more.click()
  await remove.click()
  await expect(confirm).toBeVisible()
  expect(types).toHaveLength(1)
  await confirm.getByRole('button', { name: 'Confirm' }).click()
  await expect(dialog.getByRole('listitem')).toHaveCount(0)
  expect(types).toHaveLength(0)
  await expect(page).toHaveURL('/crm/tasks/' + list)
})

async function configureTaskBoard(page: Page) {
  const state = { workspace: { revision: 1, formatVersion: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: false }
  const board = { id: folder, version: 3, values: { name: 'Mix', wipLimit: 8, wipLimitPerAssignee: 4 } }
  const other = { id: previous, version: 2, values: { name: 'Master' } }
  let allowed = true
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    state.personal = { revision: state.personal.revision + 1, values: route.request().postDataJSON().values }
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    { object: 'TaskBoard', navigation: false, serviceOnly: true, actions: ['read', 'update'] },
    ...['TaskList', 'TaskStage'].map(object => ({ object, navigation: false, serviceOnly: true, actions: ['read'] })),
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage') },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Studio', boardId: null } }],
  } }))
  await page.route('**/api/web/records/TaskBoard/schema', route => route.fulfill({ json: {
    ...shared, object: 'TaskBoard', fields: { name: field('name'), wipLimit: field('wipLimit', 'integer'),
      wipLimitPerAssignee: field('wipLimitPerAssignee', 'integer') },
  } }))
  await page.route('**/api/web/records/TaskBoard/query', route => {
    const { id } = route.request().postDataJSON()
    const items = [board, other].filter(row => !id || row.id === id)
    return route.fulfill({ json: { items: id ? items : items.map(row => ({ ...row, values: { name: row.values.name } })) } })
  })
  await page.route('**/api/web/records/TaskBoard/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [board, other].filter(row => route.request().postDataJSON().ids.includes(row.id))
      .map(row => ({ id: row.id, version: row.version, actions: allowed ? ['update'] : [] })),
  } }))
  await page.route('**/api/web/records/TaskStage/query', route => {
    const boardId = route.request().postDataJSON().filter.value
    return route.fulfill({ json: { items: [
      { id: member, version: 1, values: { name: 'Review', boardId, position: 0, outcome: 'open' } },
      { id: task, version: 1, values: { name: 'Finished', boardId, position: 1, outcome: 'completed' } },
    ] } })
  })
  let order: unknown
  await page.route('**/api/web/tasks/query', route => {
    const { boardId, sort } = route.request().postDataJSON()
    if (boardId === folder) order = sort
    return route.fulfill({ json: { items: [], total: 0 } })
  })
  const open = async () => {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Configure', exact: true }).click()
  }
  const boards = page.getByRole('tab', { name: 'Boards', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Configure' })
  const close = () => dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page.goto('/crm/tasks/' + list)
  await boards.click()
  await expect(page.getByRole('heading', { name: 'Review' })).toBeVisible()
  return { board, dialog, open, close, boards, revoke: () => { allowed = false }, order: () => order }
}

test('a manual task board previews the retained position when only the stage is writable', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await configureTaskBoard(page)
  const moving = { id: previous, version: 1, values: { name: 'Print', boardId: folder, stageId: member, status: 'open', position: 90 } }
  const first = { id: list, version: 1, values: { name: 'Design', boardId: folder, stageId: task, status: 'completed', position: 20 } }
  const rows = [first, moving]
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...schema.fields, board: relation('board', 'TaskBoard'), stage: relation('stage', 'TaskStage'),
      position: { ...field('position', 'integer'), update: false } },
  } }))
  await page.route('**/api/web/tasks/query', route => {
    const items = route.request().postDataJSON().boardId === folder ? rows : []
    return route.fulfill({ json: { items, total: items.length } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: rows.map(({ id, version }) => ({ id, version, actions })),
  } }))
  const commands: object[] = []
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    commands.push(route.request().postDataJSON())
    const next = { ...moving, version: 2, values: { ...moving.values, stageId: task, status: 'completed' } }
    if (route.request().url().endsWith('/apply')) Object.assign(moving, next)
    return route.fulfill({ json: { items: [next] } })
  })
  await page.reload()
  const print = page.getByRole('group', { name: /Move.*Print/ })
  await print.press('Space')
  await expect(print).toHaveAttribute('aria-grabbed', 'true')
  await page.keyboard.press('ArrowRight')
  const target = page.locator('[data-column="' + task + '"]')
  await expect(target.getByText('Print')).toBeVisible()
  await page.keyboard.press('ArrowUp')
  await expect(target.locator('[data-record]')).toContainText(['Design', 'Print'])
  await page.keyboard.press('Space')
  const command = { changes: [{ id: previous, version: 1, values: { stageId: task } }] }
  await expect.poll(() => commands).toEqual([command, command])
  await expect(target.locator('[data-record]')).toContainText(['Design', 'Print'])
})

test('a named task board remembers card order, creation, hidden columns and display order independently', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { dialog, open, close, order } = await configureTaskBoard(page)
  await open()
  const sort = dialog.getByRole('combobox', { name: 'Card order' })
  await expect(sort).toHaveText(/Manual/)
  await sort.click()
  await page.getByRole('option', { name: /Automatic/ }).click()
  await expect.poll(order).toEqual([])
  const create = dialog.getByRole('combobox', { name: 'Create in columns' })
  await create.click()
  await page.getByRole('option', { name: 'Review' }).click()
  await page.keyboard.press('Escape')
  const rows = dialog.getByRole('listitem', { name: /^Move · / })
  const from = dialog.getByRole('listitem', { name: 'Move · Finished' })
  const to = dialog.getByRole('listitem', { name: 'Move · Review' })
  await from.dragTo(to, { steps: 15, targetPosition: { x: 100, y: 2 } })
  await expect(rows.first()).toHaveAccessibleName('Move · Finished')
  await close()
  const finished = page.getByRole('region', { name: 'Finished', exact: true })
  await expect(finished.getByRole('textbox', { name: 'Add task' })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Review', exact: true }).getByRole('textbox', { name: 'Add task' })).toBeVisible()
  await page.getByRole('button', { name: 'Without a board' }).click()
  const backlog = page.getByRole('region', { name: 'Without a board', exact: true })
  await expect(backlog.getByRole('textbox', { name: 'Add task' })).toHaveCount(0)
  await expect(page.locator('[data-shell=views]').getByRole('button', { name: 'New record' })).toBeVisible()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Sort order' }).click()
  const sorting = page.getByRole('dialog', { name: 'Sort order' })
  await sorting.getByRole('button', { name: 'Add field' }).click()
  await sorting.getByRole('combobox', { name: 'Direction' }).click()
  await page.getByRole('option', { name: 'Descending' }).click()
  await sorting.getByRole('button', { name: 'Apply' }).click()
  await expect.poll(order).toEqual([{ field: 'name', desc: true }])
  await open()
  await dialog.getByRole('checkbox', { name: 'Review' }).click()
  await close()
  await expect(page.getByRole('heading', { name: 'Review' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Master', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Review' })).toBeVisible()
  await expect(finished.getByRole('textbox', { name: 'Add task' })).toBeVisible()
  await expect(backlog.getByRole('textbox', { name: 'Add task' })).toBeVisible()
  await page.getByRole('button', { name: 'Mix', exact: true }).click()
  await page.reload()
  await open()
  await expect(rows.first()).toHaveAccessibleName('Move · Finished')
  await expect(dialog.getByRole('checkbox', { name: 'Review' })).not.toBeChecked()
  await expect(sort).toHaveText(/Automatic/)
  await expect.poll(order).toEqual([{ field: 'name', desc: true }])
})

test('task limits use the board version, survive a rejected edit and disappear after access loss', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { board, open, close, dialog, revoke } = await configureTaskBoard(page)
  const attempts: string[] = []
  await page.route('**/api/web/records/TaskBoard/' + board.id, route => {
    const request = route.request()
    expect(request.method()).toBe('PATCH')
    expect(request.postDataJSON()).toEqual({ version: 3, values: { wipLimit: null, wipLimitPerAssignee: 2 } })
    attempts.push(request.headers()['idempotency-key'])
    if (attempts.length === 1) return route.abort('failed')
    if (attempts.length === 2) return route.fulfill({ status: 409, json: { error: 'CONFLICT' } })
    board.version++
    Object.assign(board.values, request.postDataJSON().values)
    return route.fulfill({ json: board })
  })
  const total = dialog.getByRole('textbox', { name: 'Board limit' })
  const personal = dialog.getByRole('textbox', { name: 'Limit per assignee' })
  const apply = dialog.getByRole('button', { name: 'Apply limits' })
  const change = async () => {
    await open()
    await expect(total).toHaveValue('8')
    await expect(personal).toHaveValue('4')
    await total.fill('0')
    await expect(total).toHaveAttribute('inputmode', 'numeric')
    const error = dialog.getByText(/Enter a whole number/)
    await expect(error).toHaveCount(0)
    await apply.click()
    await expect(error).toBeVisible()
    await total.fill('')
    await personal.fill('2')
    await apply.click()
    await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  }
  await change()
  await expect.poll(() => attempts.length).toBe(1)
  await apply.click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect.poll(() => attempts.length).toBe(2)
  expect(attempts[0]).toBeTruthy()
  expect(attempts[1]).toBe(attempts[0])
  await expect(dialog.getByText(/The data has changed/)).toBeVisible()
  expect(board.version).toBe(3)
  await page.reload()
  await change()
  await expect.poll(() => board.version).toBe(4)
  await expect(dialog).toHaveCount(0)
  await open()
  await expect(total).toHaveValue('')
  await expect(personal).toHaveValue('2')
  await close()
  revoke()
  await page.reload()
  await open()
  await expect(dialog.getByRole('checkbox', { name: 'Review' })).toBeChecked()
  await expect(total).toHaveCount(0)
  await expect(personal).toHaveCount(0)
})

test('an editable shared task board keeps the server filter after a concurrent edit and on the next visit', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const base = { field: 'name', op: 'eq', value: 'First' }
  const updated = { ...base, value: 'Second' }
  const tab = { id: previous, name: 'Boards', scope: 'shared', editable: true, version: 1, taskBoard: 'task:boards:inbox',
    display: { mode: 'board', boardTotal: { field: 'name', op: 'count' } }, filter: base }
  let writes = 0
  const reads: object[] = []
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: {
    ...schema.fields, name: { ...schema.fields.name, attributes: [{ ...schema.fields.name.attributes[0], operators: ['eq'] }] },
  } } }))
  await page.route('**/api/web/records/Task/views', route => route.fulfill({ json: {
    items: [tab], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: true,
  } }))
  await page.route('**/api/web/records/Task/views/' + previous, route => {
    const body = route.request().postDataJSON()
    expect(route.request().method()).toBe('PUT')
    expect(body).toEqual({ name: tab.name, scope: tab.scope, taskBoard: tab.taskBoard, display: tab.display,
      version: tab.version, filter: { ...base, value: writes ? 'Final' : 'Stale' } })
    tab.version++
    if (++writes === 1) {
      tab.filter = updated
      return route.fulfill({ status: 409, json: { error: 'record_version_conflict' } })
    }
    tab.filter = body.filter
    return route.fulfill({ json: tab })
  })
  await page.route('**/api/web/tasks/query', route => {
    const { groupBy, filter, measure } = route.request().postDataJSON()
    if (groupBy) {
      expect(measure).toEqual(tab.display.boardTotal)
      reads.push(filter)
    }
    return route.fulfill({ json: { items: [], columns: [] } })
  })
  await page.goto('/crm/tasks/inbox')
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  await expect.poll(() => reads.at(-1)).toEqual(base)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = page.getByRole('dialog', { name: 'Configure' })
  const dialog = page.getByRole('dialog', { name: 'View filter' })
  const input = dialog.getByRole('combobox', { name: 'Value', exact: true })
  const apply = dialog.getByRole('button', { name: 'Apply' })
  await settings.getByRole('button', { name: 'View filter' }).click()
  await expect(input).toHaveValue(base.value)
  await input.fill('Stale')
  await apply.click()
  // Reloading the newer version replaces the transient save error with a stale-view warning.
  await expect(dialog.getByRole('status').getByText(/The data has changed/)).toBeVisible()
  await expect(apply).toBeDisabled()
  await expect.poll(() => reads.at(-1)).toEqual(updated)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('alertdialog', { name: 'Discard changes?' }).getByRole('button', { name: 'Yes' }).click()
  await settings.getByRole('button', { name: 'View filter' }).click()
  await expect(input).toHaveValue(updated.value)
  await input.fill('Final')
  await apply.click()
  await expect(dialog).toHaveCount(0)
  await settings.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(() => reads.at(-1)).toEqual({ ...base, value: 'Final' })
  reads.length = 0
  await page.reload()
  await expect.poll(() => reads.at(-1)).toEqual({ ...base, value: 'Final' })
  expect(reads).not.toContain(undefined)
  expect(writes).toBe(2)
})

test('task column conditions reopen a parent and a single subtask on another board', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const boards = [
    { id: folder, version: 1, values: { name: 'Editorial' } },
    { id: member, version: 1, values: { name: 'Production' } },
  ]
  const stages = [
    { id: previous, version: 1, values: { name: 'Publish', boardId: folder, position: 1, outcome: 'open' } },
    { id: task, version: 1, values: { name: 'Proof', boardId: member, position: 1, outcome: 'open' } },
  ]
  const link = (name: string, target: string, multiple = false) => ({
    ...relation(name, target, multiple),
    attributes: [{ key: name + (multiple ? 'Ids' : 'Id'), role: 'id', kind: multiple ? 'json' : 'uuid', sortable: false,
      operators: ['has', 'isNull'] }],
  })
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let manager = true
  let rules: object = { required: ['name'] }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskBoard', 'TaskList', 'TaskStage'].map(object => ({ object, serviceOnly: true, navigation: false, actions: object === 'TaskList' ? ['read'] : actions })),
  } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, kanban: { manage: manager, entryRequired: true, entryConditions: true, exitConditions: false }, fields: {
      ...schema.fields, name: { ...schema.fields.name, attributes: [{ ...schema.fields.name.attributes[0], operators: ['eq'] }] },
      board: link('board', 'TaskBoard'), stage: link('stage', 'TaskStage'),
      parentTask: link('parentTask', 'Task'), subtasks: link('subtasks', 'Task', true),
    },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Media', boardId: null } }],
  } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [], total: 0 } }))
  for (const object of ['TaskStage', 'TaskBoard']) {
    const rows = object === 'TaskStage' ? stages : boards
    await page.route('**/api/web/records/' + object + '/schema', route => route.fulfill({ json: {
      ...shared, object, fields: { name: field('name'), board: relation('board', 'TaskBoard'),
        outcome: field('outcome', 'enum'), position: field('position', 'integer') },
    } }))
    await page.route('**/api/web/records/' + object + '/capabilities', route => route.fulfill({ json: {
      revision: 'r', items: rows.map(({ id, version }) => ({ id, version, actions: ['update'] })),
    } }))
    await page.route('**/api/web/records/' + object + '/query', route => {
      const { id, filter } = route.request().postDataJSON()
      const items = id ? rows.filter(row => row.id === id) :
        object === 'TaskBoard' ? boards : stages.filter(row => row.values.boardId === filter?.value)
      return route.fulfill({ json: { items } })
    })
  }
  await page.route('**/api/web/records/TaskStage/' + previous, async route => {
    expect(manager).toBe(true)
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON()
      expect(body.version).toBe(stages[0].version)
      expect(body.columnRules).not.toHaveProperty('required')
      await pending
      rules = body.columnRules
      stages[0].version++
    }
    return route.fulfill({ json: { ...stages[0], columnRules: rules } })
  })
  const open = async () => {
    await page.getByRole('button', { name: 'Column settings · Publish' }).click()
    await page.getByRole('menuitem', { name: 'Column settings' }).click()
  }
  const filter = page.getByRole('dialog', { name: 'Filter', exact: true })
  const choose = async (field: string, choice: string) => {
    await filter.getByRole('combobox', { name: field, exact: true }).last().click()
    await page.getByRole('option', { name: choice, exact: true }).click()
  }
  const apply = filter.getByRole('button', { name: 'Apply', exact: true })
  const add = page.getByRole('button', { name: 'Add condition', exact: true })
  await page.goto('/crm/tasks/' + list)
  await page.getByRole('tab', { name: 'Boards', exact: true }).click()
  await open()
  await add.click()
  await choose('Check task', 'Parent task')
  await filter.getByRole('combobox', { name: 'Value', exact: true }).fill('Release')
  await apply.click()
  await expect(filter).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Column settings' })).toBeVisible()
  await add.click()
  await choose('Check task', 'No matching subtask')
  await choose('Field', 'Board')
  await choose('Value', 'Production')
  await filter.getByRole('button', { name: 'Condition', exact: true }).click()
  await choose('Field', 'Board column')
  await choose('Value', 'Proof')
  await apply.click()
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(add).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Column settings' })).toBeVisible()
  release()
  await expect(page.getByRole('dialog', { name: 'Column settings' })).toHaveCount(0)
  await expect.poll(() => rules).toEqual({ entry: [
    { op: 'exists', field: 'parentTask', args: [{ field: 'name', op: 'eq', value: 'Release' }] },
    { op: 'not', args: [{ op: 'exists', field: 'subtasks', args: [{ op: 'and', args: [
      { field: 'board', op: 'has', value: member }, { field: 'stage', op: 'has', value: task },
    ] }] }] },
  ] })
  await page.reload()
  await open()
  const edit = page.getByRole('button', { name: 'Edit condition' })
  const scope = filter.getByRole('combobox', { name: 'Check task' })
  await edit.first().click()
  await expect(scope).toHaveText('Parent task')
  await expect(filter.getByRole('combobox', { name: 'Value', exact: true })).toHaveValue('Release')
  await apply.click()
  await edit.last().click()
  await expect(scope).toHaveText('No matching subtask')
  const values = filter.getByRole('combobox', { name: 'Value', exact: true })
  await expect(values.first()).toHaveValue('Production')
  await expect(values.last()).toHaveValue('Proof')
  await choose('Check task', 'Any matching subtask')
  await apply.click()
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  // The manager's open editor can still refresh its rules after the PATCH.
  // Finish that session before loading the board with restricted permissions.
  await expect(page.getByRole('dialog', { name: 'Column settings' })).toHaveCount(0)
  await expect.poll(() => rules).toMatchObject({ entry: [expect.anything(), { field: 'subtasks', op: 'exists' }] })
  manager = false
  await page.reload()
  await open()
  await expect(page.getByRole('textbox', { name: 'Column name' })).toBeVisible()
  await expect(add).toHaveCount(0)
  await expect(edit).toHaveCount(0)
  await expect(page.getByText('Release')).toHaveCount(0)
})

test('a named task board remembers quick entry per column independently of its main switch and other boards', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const { dialog, open, close } = await configureTaskBoard(page)
  const entry = (name: string) => page.getByRole('region', { name, exact: true }).getByRole('textbox', { name: 'Add task' })
  const all = dialog.getByRole('switch', { name: 'Quick entry', exact: true })
  const review = dialog.getByRole('switch', { name: 'Quick entry · Review' })
  await expect(entry('Review')).toBeVisible()
  await open()
  await expect(all).toBeChecked()
  await review.click()
  await close()
  await expect(entry('Review')).toHaveCount(0)
  await expect(entry('Finished')).toBeVisible()
  await open()
  await all.click()
  await expect(review).toBeDisabled()
  await close()
  await expect(page.locator('[data-column]').getByRole('textbox', { name: 'Add task' })).toHaveCount(0)
  await expect(page.locator('[data-shell=views]').getByRole('button', { name: 'New record' })).toBeVisible()
  await page.getByRole('button', { name: 'Master', exact: true }).click()
  await expect(entry('Review')).toBeVisible()
  await expect(entry('Finished')).toBeVisible()
  await page.getByRole('button', { name: 'Mix', exact: true }).click()
  await expect(entry('Finished')).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Review', exact: true })).toBeVisible()
  await expect(page.locator('[data-column]').getByRole('textbox', { name: 'Add task' })).toHaveCount(0)
  await open()
  await expect(all).not.toBeChecked()
  await all.click()
  await close()
  await expect(entry('Review')).toHaveCount(0)
  await expect(entry('Finished')).toBeVisible()
  await open()
  await review.click()
  await close()
  await expect(entry('Review')).toBeVisible()
})

test('the daily task digest opens every matching task from one notification', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await columnWorkspace(page)
  const rows = [task, previous].map((id, i) => ({ id, version: 1, values: { name: 'Appointment ' + (i + 1), status: 'open' } }))
  await liveTaskCard(page, rows[0], schema.fields)
  await page.route('**/api/web/records/Task/' + task + '?includeAvatar=false&includeCover=false', route => route.fulfill({ json: rows[0] }))
  await page.route('**/api/web/notifications**', route => route.fulfill({ json: { unread: 1, items: [
    { id: member, category: 'task_digest', createdAt: '2027-05-09T08:00:00Z', object: 'Task', recordId: task },
  ] } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: {
    items: route.request().postDataJSON().scope === 'digest' ? rows : [],
  } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: rows.map(({ id, version }) => ({ id, version, actions: ['read'] })),
  } }))
  await page.goto('/crm/tasks/all')
  await page.getByRole('button', { name: 'Notifications' }).click()
  await page.getByRole('link', { name: 'Task summaries' }).click()
  await expect(page).toHaveURL(/tasks\/digest$/)
  for (const row of rows) await expect(page.locator('li[data-record="' + row.id + '"]')).toContainText(row.values.name)
})

for (const ru of [true, false]) test('list timing writes one weekly rule, checks row access and shares values with the reopened card in ' + (ru ? 'ru' : 'en'), async ({ page, iam }) => {
  iam.state = 'authenticated'
  if (ru) iam.preferences = { locale: 'ru' }
  await columnWorkspace(page, { timeZone: 'UTC' })
  const fields = {
    ...schema.fields, deadline: field('deadline', 'datetime'), reminderMinutes: field('reminderMinutes', 'integer'),
    reminderOffsets: { ...field('reminderOffsets', 'string_array'), multiple: true },
    repeat: { ...field('repeat', 'enum'), settings: { options: ['day', 'week', 'month', 'year'] } },
    repeatWeekdays: { ...field('repeatWeekdays', 'multi_enum'), multiple: true, settings: { options: ['mon', 'wed'] } },
    repeatZone: field('repeatZone'), repeatEvery: field('repeatEvery', 'integer'),
    priority: { ...field('priority', 'enum'), settings: { options: ['normal', 'urgent'] } },
  }
  const row = { id: task, version: 1, values: { name: 'Recording', status: 'open', deadline: '2027-05-11T10:00:00Z',
    priority: 'normal', reminderMinutes: null, reminderOffsets: null, repeat: null, repeatWeekdays: null, repeatZone: null, repeatEvery: null } }
  const restricted = { ...row, id: previous, values: { ...row.values, name: 'Read only' } }
  const refresh = await liveTaskCard(page, row, fields)
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields,
    schedule: { deadline: 'deadline' } } }))
  await page.route('**/api/web/tasks/query', route => {
    if (route.request().postDataJSON().scope !== 'all') return route.fulfill({ json: { items: [] } })
    expect(route.request().postDataJSON().fields).toEqual(expect.arrayContaining(['repeat', 'repeatWeekdays', 'repeatZone', 'deadline']))
    return route.fulfill({ json: { items: [row, restricted] } })
  })
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: { revision: 'r',
    items: [{ id: task, version: row.version, actions }, { id: previous, version: 1, actions: ['read'] }] } }))
  const writes: object[] = []
  await page.route('**/api/web/records/Task/' + task, route => {
    const { version, values } = route.request().postDataJSON()
    expect(version).toBe(row.version)
    writes.push(values)
    Object.assign(row.values, values)
    row.version++
    refresh()
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/tasks/all')
  const line = page.locator('li[data-record="' + task + '"]')
  const locked = page.locator('li[data-record="' + previous + '"]')
  const dates = (within: Locator) => within.getByRole('button', { name: ru ? 'Даты и напоминания' : 'Dates and reminders' })
  await expect(dates(locked)).toBeDisabled()
  await expect(locked.getByRole('combobox', { name: ru ? 'Приоритет' : 'Priority' })).toBeDisabled()
  await dates(line).click()
  const popup = page.getByRole('dialog', { name: ru ? 'Даты и напоминания' : 'Dates and reminders' })
  await popup.getByRole('combobox', { name: ru ? 'Повтор' : 'Repeat' }).click()
  await page.getByRole('option', { name: ru ? 'Еженедельно' : 'Weekly' }).click()
  await popup.getByRole('button', { name: ru ? 'понедельник' : 'Monday' }).click()
  await popup.getByRole('button', { name: ru ? 'среда' : 'Wednesday' }).click()
  const add = popup.getByRole('button', { name: ru ? 'Добавить напоминание' : 'Add reminder' })
  await add.click()
  const reminders = popup.getByRole('combobox', { name: ru ? 'Напоминание' : 'Reminder', exact: true })
  await expect(reminders.first()).toContainText(ru ? 'В момент начала' : 'At start')
  await add.click()
  await add.click()
  const offsets = popup.getByRole('textbox', { name: ru ? 'За сколько напомнить' : 'Reminder offset' })
  const minutes = offsets.first()
  await offsets.last().fill('2')
  const datesOfReminders = popup.getByRole('textbox', { name: ru ? 'Дата' : 'Date', exact: true })
  for (const [mode, date] of [
    [ru ? 'В указанный день' : 'On a specific day', ru ? '09052027' : '05092027'],
    [ru ? 'В указанное время' : 'At a specific time', ru ? '100520271530' : '051020271530'],
  ]) {
    await add.click()
    await reminders.last().click()
    await page.getByRole('option', { name: mode }).click()
    await datesOfReminders.last().pressSequentially(date)
  }
  await minutes.press('Enter')
  await expect.poll(() => writes).toEqual([{ repeat: 'week', repeatEvery: 1, repeatWeekdays: ['mon', 'wed'],
    repeatZone: 'UTC', reminderMinutes: 0, reminderOffsets: ['15', '120', 'day:2027-05-09', 'at:2027-05-10T15:30:00Z'] }])
  await line.getByRole('combobox', { name: ru ? 'Приоритет' : 'Priority' }).click()
  await page.getByRole('option', { name: ru ? 'Срочный' : 'Urgent' }).click()
  await expect.poll(() => writes.length).toBe(2)
  await expect(page).toHaveURL(/tasks\/all$/)
  await page.reload()
  await line.getByRole('button', { name: 'Recording', exact: true }).click()
  const timing = page.locator('[data-card-timing]')
  await expect(timing.getByRole('combobox', { name: ru ? 'Приоритет' : 'Priority' })).toContainText(ru ? 'Срочный' : 'Urgent')
  await dates(timing).click()
  await expect(datesOfReminders.first()).toHaveValue(ru ? '09.05.2027' : '05/09/2027')
  await expect(datesOfReminders.last()).toHaveValue(ru ? '10.05.2027, 15:30' : '05/10/2027, 15:30')
  await expect(minutes).toHaveValue('15')
  await expect(offsets.last()).toHaveValue('2')
  await expect(popup.getByRole('button', { name: ru ? 'среда' : 'Wednesday', pressed: true })).toBeVisible()
  await popup.getByRole('combobox', { name: ru ? 'Повтор' : 'Repeat' }).click()
  await page.getByRole('option', { name: ru ? 'Не повторяется' : 'Does not repeat' }).click()
  await minutes.press('Enter')
  await expect.poll(() => writes[2]).toEqual({ repeat: null, repeatWeekdays: null, repeatEvery: null, repeatZone: null })
})

for (const personal of [true, false]) test(`full task entry retains its ${personal ? 'personal' : 'shared'} list and opens as a list card`, async ({ page, iam }) => {
  iam.state = 'authenticated'
  const row = { id: task, version: 1, values: { name: '' } }
  await liveTaskCard(page, row, schema.fields)
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions, createCard: 'panel', createBoardCard: 'dialog' },
    { object: 'TaskList', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Studio', private: personal } }],
  } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: { revision: 'r',
    items: [{ id: task, version: 1, actions }] } }))
  const draft = { id: task, revision: 1, values: {} as Record<string, unknown> }
  let saved = false
  await page.route('**/api/web/tasks/query', route => {
    const selection = route.request().postDataJSON()
    const matches = selection.scope === 'list' && selection.id === draft.values.listId
    return route.fulfill({ json: { items: saved && matches ? [row] : [] } })
  })
  await page.route('**/api/web/records/Task/layouts/{compact,create}', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Task/drafts', route => route.fulfill({ json: draft }))
  await page.route('**/api/web/records/Task/drafts/' + task, route => {
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON()
      expect(patch.revision).toBe(draft.revision++)
      Object.assign(draft.values, patch.values)
    }
    return route.fulfill({ json: draft })
  })
  await page.route('**/api/web/records/Task/drafts/' + task + '/save', route => {
    Object.assign(row.values, draft.values)
    saved = true
    return route.fulfill({ json: row })
  })
  const path = '/crm/tasks/' + list
  await page.goto(path)
  await page.locator('[data-shell=views]').getByRole('button', { name: 'New record' }).click()
  const title = page.getByRole('region', { name: 'Record', exact: true }).locator('[data-card-title]').getByRole('textbox')
  await expect(title).toBeVisible()
  expect(draft.values.listId).toEqual(list)
  await title.fill('Tour preparation')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => saved).toBe(true)
  await expect(page).toHaveURL('/crm/Task/record/' + task)
  await expect(title).toHaveValue('Tour preparation')
  await page.goto(path)
  await expect(page.getByRole('button', { name: 'Tour preparation', exact: true })).toBeVisible()
})

for (const ru of [true, false]) test('quick entry asks before writing a known stage requirement and includes a new draft issue without a failed save in ' + (ru ? 'ru' : 'en'), async ({ page, iam }) => {
  iam.state = 'authenticated'
  if (ru) iam.preferences = { locale: 'ru' }
  const column = { id: member, version: 1, values: { name: 'Review', boardId: folder, position: 0, outcome: 'open' } }
  const draft = { id: task, revision: 1, values: {} as Record<string, unknown> }
  const patches: object[] = []
  let saves = 0
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    ...['TaskBoard', 'TaskStage', 'TaskList'].map(object => ({ object, navigation: false, serviceOnly: true, actions: ['read'] })),
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, kanban: { manage: true, entryRequired: true, entryConditions: false, exitConditions: false }, fields: { ...schema.fields, board: relation('board', 'TaskBoard'),
      stage: relation('stage', 'TaskStage'), description: field('description', ru ? 'rich_text' : 'long_text') },
  } }))
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: {
    items: [{ id: folder, version: 1, values: { name: 'Production' } }],
  } }))
  await page.route('**/api/web/records/TaskStage/query', route => route.fulfill({ json: { items: [column] } }))
  await page.route('**/api/web/records/TaskStage/' + member, route => route.fulfill({ json: {
    ...column, columnRules: { required: ['description'] },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: list, version: 1, values: { name: 'Studio' } }],
  } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/Task/drafts', route => route.fulfill({ json: draft }))
  let proceed!: () => void
  const slow = new Promise<void>(resolve => { proceed = resolve })
  await page.route('**/api/web/records/Task/drafts/' + task, async route => {
    const body = route.request().postDataJSON()
    expect(body.revision).toBe(draft.revision)
    patches.push(body.values)
    await slow
    Object.assign(draft.values, body.values)
    draft.revision++
    await route.fulfill({ json: { ...draft, issues: draft.values.outcome ? [] : [
      { object: 'Task', id: previous, field: 'assignee', code: 'required' },
      { object: 'Task', id: task, field: 'outcome', code: 'required' },
    ] } })
  })
  await page.route('**/api/web/records/Task/drafts/' + task + '/save', route => {
    saves++
    expect(route.request().postDataJSON().revision).toBe(3)
    return route.fulfill({ json: { id: task, version: 1, values: draft.values } })
  })
  await page.goto('/crm/tasks/' + list)
  await page.getByRole('tab', { name: ru ? 'Доски' : 'Boards', exact: true }).click()
  const form = page.getByRole('region', { name: 'Review', exact: true }).locator('header form')
  const title = form.getByRole('textbox', { name: ru ? 'Добавить задачу' : 'Add task' })
  const prepared = page.waitForResponse('**/api/web/records/TaskStage/' + member, { timeout: 3500 })
  await title.fill('Review mix')
  await prepared
  await title.press('Enter')
  const dialog = page.getByRole('dialog', { name: ru ? 'Добавить задачу' : 'Add task' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: ru ? 'Отмена' : 'Cancel' }).click()
  await expect(title).toHaveValue('Review mix')
  await form.getByRole('button', { name: ru ? 'Добавить' : 'Add', exact: true }).click()
  const description = dialog.getByRole('textbox', { name: ru ? 'Описание' : 'Description' })
  if (ru) {
    await description.fill('   ')
    await expect(dialog.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
  }
  await description.fill('Notes')
  expect(patches).toEqual([])
  const save = dialog.getByRole('button', { name: ru ? 'Сохранить' : 'Save' })
  await save.click()
  await expect(save).toBeDisabled()
  proceed()
  await dialog.getByRole('textbox', { name: ru ? 'Результат' : 'Result' }).fill('Approved')
  expect(saves).toBe(0)
  await save.click()
  await expect(title).toHaveValue('')
  expect(saves).toBe(1)
  expect(patches).toEqual([{ listId: list, boardId: folder, stageId: member, name: 'Review mix', description: ru
    ? { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Notes' }] }] } }
    : 'Notes' },
    { outcome: 'Approved' }])
})

test('task tag links share an exact cross-list selection and fail closed on reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  const model = { ...schema, tagField: 'tags', fields: { ...schema.fields, tags: { ...field('tags', 'multi_enum'), multiple: true } } }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: model }))
  const rows = [task, previous].map((id, i) => ({ id, version: 1, values: {
    name: ['Send designs', 'Review designs'][i], status: 'open', tags: ['orange'], listId: [list, folder][i],
  } }))
  let available = true
  await page.route('**/api/web/tags', route => route.fulfill({ json: {
    version: 1, items: available ? [{ key: 'orange', label: 'Design', color: 'orange', active: true }] : [],
  } }))
  const queries: object[] = []
  await page.route('**/api/web/tasks/query', route => {
    const query = route.request().postDataJSON()
    queries.push(query)
    return route.fulfill({ json: { items: query.scope === 'all' ? rows : rows.slice(0, 1) } })
  })
  const menu = page.locator('[data-shell=menu]').getByRole('group', { name: 'Tags', exact: true })
  const check = async () => {
    await expect(page).toHaveURL('/crm/tasks/tag-orange')
    await expect(page.getByText('Review designs', { exact: true })).toBeVisible()
    expect(queries.at(-1)).toMatchObject({ scope: 'all', filter: { field: 'tags', op: 'contains', value: 'orange' } })
    expect(queries.at(-1)).not.toHaveProperty('id')
  }
  await page.goto('/crm/tasks/' + list)
  await page.locator('[data-list-tags]').getByRole('button', { name: 'Design', exact: true }).click()
  await check()
  await page.reload()
  await check()
  await page.goBack()
  await menu.getByRole('button', { name: 'Design', exact: true }).click()
  await check()
  await expect(menu.getByRole('button', { name: 'Add tag' })).toHaveCount(0)
  available = false
  queries.length = 0
  await page.reload()
  await expect(page.getByRole('alert')).toBeVisible()
  expect(queries).toEqual([])
})

test('task sidebar keeps independent smart filters and versioned tags without a helper task', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, tagField: 'tags', fields: { ...schema.fields, tags: { ...field('tags', 'multi_enum'), multiple: true },
      name: { ...schema.fields.name, attributes: [{ ...schema.fields.name.attributes[0], operators: ['eq', 'contains'] }] } },
  } }))
  const writes: object[] = []
  const queries: object[] = []
  await page.route('**/api/web/tasks/query', route => {
    queries.push(route.request().postDataJSON())
    return route.fulfill({ json: { items: [] } })
  })
  const items: object[] = [{ id: previous, name: 'Team scope', version: 2, scope: 'shared', smartFilter: true,
    editable: false, filter: { field: 'name', op: 'contains', value: 'team' } }]
  await page.route('**/api/web/records/Task/views', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      items, preferences: { favorites: [], version: 0 }, canCreatePersonal: true, canCreateShared: false,
    } })
    const created = { ...route.request().postDataJSON(), id: member, version: 1, editable: true }
    items.push(created)
    return route.fulfill({ status: 201, json: created })
  })
  let catalog = { version: 1, items: [] as object[] }
  await page.route('**/api/web/tags', route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON()
      writes.push(body)
      catalog = { version: catalog.version + 1, items: [{ ...body.items[0], key: 'stable' }] }
    }
    return route.fulfill({ json: catalog })
  })
  await page.goto('/crm/tasks/all')
  const menu = page.locator('[data-shell=menu]')
  const filters = menu.getByRole('group', { name: 'Smart filters', exact: true })
  const tags = menu.getByRole('group', { name: 'Tags', exact: true })
  const open = (name: string) => menu.getByRole('button', { name, exact: true }).click()
  const toggle = filters.getByRole('button', { name: 'Smart filters', exact: true })
  const arrow = toggle.locator('svg')
  await expect(arrow).toHaveCSS('opacity', '0')
  await toggle.hover()
  await expect(arrow).toHaveCSS('opacity', '1')
  await open('Team scope')
  await expect(page).toHaveURL('/crm/tasks/filter-' + previous)
  await expect.poll(() => queries.at(-1)).toMatchObject({ scope: 'all', filter: { field: 'name', op: 'contains', value: 'team' } })
  await expect(page.locator('[data-shell=filters]')).not.toContainText('Team scope')
  await open('Smart filters')
  await expect(filters.getByText('Team scope')).toHaveCount(0)
  await tags.getByRole('button', { name: 'Add tag' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Tag name' }).fill('Music')
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(tags.getByText('Music')).toBeVisible()
  expect(writes).toMatchObject([{ version: 1, items: [{ key: '', label: 'Music', active: true }] }])
  const music = tags.getByRole('button', { name: 'Music', exact: true })
  const more = tags.getByRole('button', { name: 'More · Music' })
  await music.hover()
  const highlight = await music.evaluate(node => getComputedStyle(node).backgroundColor)
  const clear = 'rgba(0, 0, 0, 0)'
  expect(highlight).not.toBe(clear)
  await expect(more).toHaveCSS('background-color', clear)
  await more.hover()
  await expect(music).toHaveCSS('background-color', highlight)
  await expect(more).not.toHaveCSS('background-color', clear)
  await more.click()
  await page.getByRole('menuitem', { name: 'Edit' }).click()
  await expect(dialog.getByRole('textbox', { name: 'Tag name' })).toHaveValue('Music')
  await dialog.getByRole('textbox', { name: 'Tag name' }).fill('Recording')
  await dialog.getByRole('button', { name: 'Choose color', exact: true }).click()
  await page.getByRole('button', { name: 'blue', exact: true }).click()
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await open('Recording')
  await expect(page).toHaveURL('/crm/tasks/tag-stable')
  expect(writes[1]).toMatchObject({ version: 2, items: [{ key: 'stable', label: 'Recording', color: 'blue' }] })
  await open('Tags')
  await open('Smart filters')
  await expect(tags.getByText('Recording')).toHaveCount(0)
  await filters.getByRole('button', { name: 'New smart filter' }).click()
  await dialog.getByRole('textbox', { name: 'Filter name' }).fill('Mine')
  await dialog.getByRole('combobox', { name: 'Value', exact: true }).fill('Studio')
  await dialog.getByRole('button', { name: 'Save filter', exact: true }).click()
  await expect(filters.getByText('Mine', { exact: true })).toBeVisible()
  expect(items[1]).toMatchObject({ name: 'Mine', smartFilter: true, scope: 'personal' })
})

test('the workflow answer dialog inherits the dark theme from the task card', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.preferences = { mode: 'dark' }
  const row = { id: task, version: 1, values: { name: 'Dispatch', status: 'open' }, workflowTask: { runId: previous } }
  await liveTaskCard(page, row, schema.fields)
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: task, version: row.version, actions }],
  } }))
  await page.route('**/api/web/workflow-inbox?*', route => route.fulfill({ json: { items: [{
    id: previous, taskId: task, object: 'Order', process: 'delivery', status: 'waiting', node: 'ask', waitRevision: 2,
    task: { title: 'Delivery instructions' }, form: { place: { kind: 'text', required: true, label: 'Location' } },
  }] } }))
  await page.goto('/crm/Task/record/' + task)
  await page.getByRole('button', { name: 'Fill in form' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delivery instructions' })
  await expect(dialog).toHaveCSS('color-scheme', 'dark')
  await dialog.getByRole('textbox', { name: /Location/ }).fill('Entrance 4')
})
