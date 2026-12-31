import type { Page } from '@playwright/test'
import { expect, test } from './iam'
import { id, openLiveWorkspace, watchWorkspace } from './workspace-fixture'

const list = '95e91ce9-57c4-4858-8ff6-a30d92759293'
const child = 'b92ac30f-b9b4-43c9-b3f0-159831937f46'
const actions = ['read', 'create']
const fields = Object.fromEntries(['name', 'start', 'end', 'status'].map(key => {
  const type = key === 'name' ? 'short_text' : key === 'status' ? 'enum' : 'datetime'
  return [key, { type, multiple: false, create: true, update: false,
    settings: key === 'status' ? { options: ['open', 'completed'] } : undefined,
    attributes: [{ key, role: 'value', kind: type === 'datetime' ? type : 'text', sortable: true }] }]
}))
const schema = { object: 'Task', revision: 'r', maxHops: 2, titleField: 'name', fields: { ...fields,
  list: { type: 'relation', multiple: false, create: true, update: false, relation: 'one', targets: ['TaskList'], attributes: [
    { key: 'listId', role: 'id', kind: 'uuid', sortable: false }, { key: 'listName', role: 'name', kind: 'text', sortable: false },
  ] },
} }

async function taskWorkspace(page: Page) {
  const state = { aclRevision: 1, canManage: false, adminActions: { tasks: ['read'] },
    workspace: { revision: 1, formatVersion: 1, values: {} },
    personal: { revision: 1, values: { taskViews: { [list]: ['gantt', 'calendar'] } } } }
  const directory = { id: list, version: 1, values: { name: 'Production', private: true } }
  const noon = await page.evaluate(() => new Date().setHours(12, 0, 0, 0))
  const row = { id, version: 1, values: { name: 'Mix single', status: 'open', listId: list,
    start: new Date(noon).toISOString(), end: new Date(noon + 3600000).toISOString() } }
  const data = { state, directory, row, visible: true, allowed: true }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions },
    { object: 'TaskList', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/records/TaskList/schema', route => route.fulfill({ json: {
    ...schema, object: 'TaskList', fields: { name: fields.name },
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: data.allowed ? [directory] : [],
  } }))
  await page.route('**/api/web/tasks/query', route => {
    if (!data.allowed) {
      if (route.request().postDataJSON().scope === 'all') return route.fulfill({ json: { items: [], total: 0 } })
      return route.fulfill({ status: 404 })
    }
    const items = data.visible ? [row] : []
    return route.fulfill({ json: { items, total: items.length } })
  })
  await page.route('**/api/web/records/Task/drafts', route => route.fulfill({ json: { id: child, revision: 1, values: {} } }))
  return data
}

test('keeps quick entry while a task leaves the list and rejects a late page after revocation', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const data = await taskWorkspace(page)
  const channel = await watchWorkspace(page)
  await openLiveWorkspace(page, '/crm/tasks/' + list)
  const menu = page.locator('[data-shell=menu]')
  const lines = page.getByRole('listitem').filter({ hasText: 'Mix single' })
  await expect(lines).toHaveCount(1)
  await expect(menu).toContainText('Production')
  await expect.poll(() => channel.sessions.length).toBe(1)
  const entry = page.getByRole('textbox', { name: 'Add task' })
  await entry.fill('My draft')
  const original = await entry.elementHandle()
  data.directory.version++
  data.directory.values.name = 'Mastering'
  channel.notify('taskLists')
  await expect(menu).toContainText('Mastering')
  expect(channel.sessions).toHaveLength(1)
  data.visible = false
  channel.notify('tasks')
  await expect(lines).toHaveCount(0)
  await expect(entry).toHaveValue('My draft')
  data.visible = true
  channel.notify('tasks')
  channel.notify('tasks')
  await expect(lines).toHaveCount(1)
  await expect(entry).toHaveValue('My draft')
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let delivered!: () => void
  const latePage = new Promise<void>(resolve => { delivered = resolve })
  await page.route('**/api/web/tasks/query', async route => {
    await blocked
    await route.fulfill({ json: { items: [data.row], total: 1 } })
    delivered()
  }, { times: 1 })
  const started = page.waitForRequest('**/api/web/tasks/query')
  channel.notify('tasks')
  await started
  data.allowed = false
  data.state.aclRevision++
  channel.sessions[0].send(JSON.stringify({ type: 'resync', cursor: 0 }))
  await expect(menu).not.toContainText('Mastering')
  await expect(lines).toHaveCount(0)
  await expect(page).toHaveURL('/crm/tasks/all')
  await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
  expect(await original.evaluate(node => node.isConnected)).toBe(false)
  await expect(entry).toHaveValue('')
  release()
  await latePage
  await expect(lines).toHaveCount(0)
  await expect(entry).toHaveValue('')
})

test('a named list updates columns, Gantt and both calendars across tabs, reconnect and resume', async ({ page, context, browser, baseURL, iam }) => {
  iam.state = 'authenticated'
  const gantt = await context.newPage()
  const calendar = await browser.newPage({ baseURL })
  const global = await context.newPage()
  const tabs = await Promise.all([page, gantt, calendar, global].map(async (tab, index) => {
    if (tab !== page) await iam.attach(tab)
    const data = await taskWorkspace(tab)
    const channel = await watchWorkspace(tab)
    await openLiveWorkspace(tab, tab === global ? '/crm/calendar' : '/crm/tasks/' + list)
    if (tab !== global) await tab.getByRole('tab', { name: ['Boards', 'Gantt', 'Calendar'][index], exact: true }).click()
    await expect.poll(() => channel.sessions.length).toBe(1)
    return { tab, data, channel }
  }))
  const column = (name: string) => page.getByRole('region', { name, exact: true })
  const bar = gantt.locator('.calendar-timeline-lane .calendar-event')
  await expect(column('Open')).toContainText('Mix single')
  await expect(bar).toContainText('Mix single')
  for (const tab of [calendar, global]) await expect(tab.getByText('Mix single', { exact: true }).first()).toBeVisible()
  for (const { data, channel } of tabs) {
    data.row.version++
    Object.assign(data.row.values, { name: 'Publish release', status: 'completed' })
    channel.notify('tasks')
  }
  await expect(column('Open').locator('header')).toContainText('Open0')
  await expect(column('Completed').locator('header')).toContainText('Completed1')
  await expect(column('Completed')).toContainText('Publish release')
  await expect(bar).toContainText('Publish release')
  for (const tab of [calendar, global]) await expect(tab.getByText('Publish release', { exact: true }).first()).toBeVisible()
  for (const { tab, data, channel } of tabs) {
    data.visible = false
    if (tab === gantt) await channel.sessions[0].close()
    else if (tab === calendar) await tab.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    else channel.notify('tasks')
  }
  await expect.poll(() => tabs[1].channel.sessions.length).toBeGreaterThan(1)
  await expect(column('Completed').locator('header')).toContainText('Completed0')
  for (const { tab } of tabs) await expect(tab.getByText('Publish release', { exact: true })).toHaveCount(0)
  await expect(bar).toHaveCount(0)
  await calendar.close()
})

test('an open task keeps the reply draft while its links, comments and subtask count change', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 1720, height: 940 })
  const data = await taskWorkspace(page)
  let linked = true
  let version = 1
  let invalidate!: () => void
  const channel = await watchWorkspace(page, (socket, body) => {
    if (body.id !== id) return
    socket.send(JSON.stringify({ type: 'ready', cursor: 1, selection: 1, comments: true,
      page: { items: [data.row], order: [id], total: 1, nextCursor: '' } }))
    invalidate = () => socket.send(JSON.stringify({ type: 'update', cursor: 1, selection: 1, comments: true }))
  })
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id, version: 1, actions: ['read', 'read_feed', 'comment'] }],
  } }))
  await page.route('**/api/web/records/Task/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Task/layouts/compact', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/tasks/query', route => {
    if (route.request().postDataJSON().scope !== 'subtree') return route.fallback()
    const items = linked ? [{ id: child, version: 1, values: { name: 'Check track', parentTaskId: id } }] : []
    return route.fulfill({ json: { items, total: items.length } })
  })
  await page.route('**/api/web/tasks/contexts', route => route.fulfill({ json: {
    items: linked ? [{ id: child, object: 'Order', title: 'Vinyl' }] : [],
  } }))
  await page.route('**/api/web/records/Task/*/comments', route => route.fulfill({ json: {
    canComment: true, canAttach: false, items: [{
      id: child, version, text: version === 1 ? 'First cut' : 'Final cut', createdAt: '2026-03-01T10:00:00Z',
    }],
  } }))
  await openLiveWorkspace(page, '/crm/Task/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const subtasks = card.getByRole('heading').filter({ hasText: 'Subtasks' })
  await expect(subtasks).toHaveText('Subtasks1')
  await expect(card).toContainText('Check track')
  await expect(card).toContainText('Vinyl')
  await expect(card).toContainText('First cut')
  const reply = card.getByRole('textbox', { name: 'Record comment' })
  await reply.fill('Unsent')
  linked = false
  version++
  channel.notify('tasks')
  invalidate()
  invalidate()
  await expect(card.getByRole('article')).toHaveCount(1)
  await expect(card).toContainText('Final cut')
  await expect(subtasks).toHaveText('Subtasks0')
  await expect(card).not.toContainText('Check track')
  await expect(card).not.toContainText('Vinyl')
  await expect(reply).toContainText('Unsent')
})
