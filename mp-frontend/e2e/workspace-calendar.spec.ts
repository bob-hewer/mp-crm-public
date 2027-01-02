import { routeLive } from './live-route'
import { expect, test } from './iam'
import { expectDanger } from './danger'
import { openUserMenu } from './user-menu'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const resource = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const actions = ['read', 'update']
const scope = { revision: 'r', acl: 1, cursor: 1, objects: ['Task'] }
const schema = {
  revision: 'r', maxHops: 2, object: 'Task', titleField: 'name',
  views: { calendarEnabled: true, scheduleStartField: 'start', scheduleEndField: 'end' },
  fields: Object.fromEntries(['name', 'start', 'end'].map(key => [key, {
    type: key === 'name' ? 'short_text' : 'datetime', multiple: false, create: true, update: true,
    attributes: [{ key, role: 'value', kind: key === 'name' ? 'text' : 'datetime', sortable: true,
      operators: ['eq', 'gt', 'lt', 'gte', 'isNull'] }],
  }])),
}
async function calendarCommand(page: import('@playwright/test').Page, name = 'Calendar settings') {
  await page.getByRole('button', { name: 'Calendar actions' }).click()
  await page.getByRole('menuitem', { name }).click()
}

test.beforeEach(async ({ iam, page }) => {
  iam.state = 'authenticated'
  await routeLive(page, ws => ws.onMessage(data => {
    if (!JSON.parse(String(data)).query) return ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))
    ws.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1, page: { items: [], order: [], total: 0, nextCursor: '' } }))
  }))
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const path = new URL(route.request().url()).pathname.slice('/api/web/records'.length)
    const send = (json: object) => route.fulfill({ json })
    switch (path) {
      case '': return send({ revision: 'r', items: [
        { object: 'Task', navigation: true, label: 'Tasks', actions },
        ...['Booking', 'PlanningResource', 'Occupancy'].map(object => ({ object, navigation: false, actions: ['read'] })),
      ] })
      case '/Task/schema': return send(schema)
      case '/Task/views': return send({ items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false })
      case '/Task/capabilities': return send({ revision: 'r', items: [{ id, version: 3, actions }] })
      case '/PlanningResource/query': return send({ items: [{ id: resource, version: 7, values: { name: 'Room 1' } }] })
      default: return route.fallback()
    }
  })
})

test('loads the visible month, uses a source continuation and starts a fresh range on navigation', async ({ page }) => {
  const calls: { from: string; to: string }[] = []
  await page.route('**/api/web/presentation/calendar', route => {
    const query = route.request().postDataJSON()
    calls.push(query)
    expect(query.sources[0]).toMatchObject({ object: 'Task', startField: 'start', endField: 'end', titleField: 'name' })
    const more = query.sources[0].query.cursor === 'next'
    const day = new Date(query.from + 'T09:00:00Z')
    day.setUTCDate(day.getUTCDate() + (more ? 11 : 10))
    const row = { id: more ? resource : id, version: 3, values: {
      name: more ? 'Continuation' : 'Session', start: day.toISOString(), end: new Date(+day + 3600000).toISOString(),
    } }
    return route.fulfill({ json: { scope, items: [{ source: 0, row, allDay: false }], sources: [more ? {} : { nextCursor: 'next' }] } })
  })
  await page.goto('/crm/Task')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click({ timeout: 8000 })
  await expect(page.getByText('Session', { exact: true })).toBeVisible()
  const bar = page.locator('[data-shell=filters]')
  await expect(bar.getByRole('heading', { level: 2 })).not.toBeEmpty()
  await expect(bar.getByRole('combobox', { name: 'Calendar range' })).toHaveText('Month', { useInnerText: true })
  await expect(bar.getByRole('combobox', { name: 'Calendar view' })).toHaveText('By day', { useInnerText: true })
  await expect(bar.getByRole('button', { name: 'Today', exact: true })).toHaveCount(1)
  await page.getByRole('button', { name: 'Load more events' }).click()
  await expect(page.getByText('Continuation', { exact: true })).toBeVisible()
  const filters = bar.getByRole('group', { name: 'Filters and search' })
  const next = bar.getByRole('button', { name: 'Next month' })
  const tools = (await filters.boundingBox())!
  const control = (await next.boundingBox())!
  expect(tools.y + tools.height / 2).toBeCloseTo(control.y + control.height / 2, 0)
  await page.setViewportSize({ width: 360, height: 780 })
  await filters.getByRole('button', { name: 'Search' }).press('Enter')
  await expect(filters.getByRole('textbox')).toBeFocused()
  await expect(filters).toBeInViewport({ ratio: 1 })
  await expect(next).toBeInViewport({ ratio: 1 })
  expect(await bar.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
  await next.press('Enter')
  await expect.poll(() => calls.at(-1)?.from).not.toBe(calls[0].from)
  await expect(page.getByText('Continuation', { exact: true })).toHaveCount(0)
})

test('a failed month stays selected and retries inside the calendar without replacing the toolbar', async ({ page }) => {
  const requests: { from: string }[] = []
  let fail = false
  await page.route('**/api/web/presentation/calendar', route => {
    const body = route.request().postDataJSON()
    requests.push(body)
    if (fail) return route.fulfill({ status: 404, json: { error: 'not_found' } })
    const start = new Date(Date.parse(body.from) + 10 * 86400000)
    const row = { id, version: 3, values: { name: 'Selected month', start: start.toISOString(), end: new Date(+start + 3600000).toISOString() } }
    return route.fulfill({ json: { scope, items: [{ source: 0, row, allDay: false }], sources: [{}] } })
  })
  await page.goto('/crm/Task')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  const event = page.getByText('Selected month', { exact: true })
  await expect(event).toBeVisible()
  const bar = page.locator('[data-shell=filters]')
  const next = bar.getByRole('button', { name: 'Next month' })
  const title = bar.getByRole('heading', { level: 2 })
  const initial = await title.textContent()
  fail = true
  await next.click()
  const calendar = page.getByRole('region', { name: 'Calendar', exact: true })
  const failure = calendar.locator('[data-view-error=failed]')
  await expect(failure).toContainText('Could not complete the request')
  await expect(failure).not.toContainText('404')
  await expect(calendar.locator('.crm-calendar')).toBeHidden()
  await expect(event).toHaveCount(0)
  await expect(next).toBeEnabled()
  await expect(title).not.toHaveText(initial!)
  const month = await title.textContent()
  const request = requests.at(-1)
  expect(request?.from).not.toBe(requests[0].from)
  fail = false
  await failure.getByRole('button', { name: 'Refresh' }).click()
  await expect(event).toBeInViewport()
  await expect(failure).toHaveCount(0)
  await expect(title).toHaveText(month!)
  expect(requests.at(-1)).toEqual(request)
})

test('a calendar continuation retries its cursor from the alert and keeps the accepted events', async ({ page }) => {
  const cursors: (string | undefined)[] = []
  await page.route('**/api/web/presentation/calendar', route => {
    const { sources, from } = route.request().postDataJSON()
    const { cursor } = sources[0].query
    cursors.push(cursor)
    if (cursor && cursors.length === 2) return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    const start = new Date(Date.parse(from) + (cursor ? 11 : 10) * 86400000)
    const row = { id: cursor ? resource : id, version: 3, values: {
      name: cursor ? 'Later' : 'First', start: start.toISOString(), end: new Date(+start + 3600000).toISOString(),
    } }
    return route.fulfill({ json: { scope, items: [{ source: 0, row, allDay: false }], sources: [cursor ? {} : { nextCursor: 'next' }] } })
  })
  await page.goto('/crm/Task')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  await page.getByRole('button', { name: 'Load more events' }).click()
  const alert = page.getByRole('alert')
  const retry = alert.getByRole('button', { name: 'Refresh' })
  await expect(retry).toBeVisible()
  await expect(alert.getByRole('button', { name: 'Dismiss message' })).toHaveCount(0)
  await expect(page.getByText('First', { exact: true })).toBeVisible()
  await expect(page.locator('[data-view-error]')).toHaveCount(0)
  await retry.click()
  await expect(page.getByText('Later', { exact: true })).toBeVisible()
  await expect(page.getByText('First', { exact: true })).toBeVisible()
  await expect(alert).toHaveCount(0)
  expect(cursors).toEqual([undefined, 'next', 'next'])
})

test('workspace progress follows the requested calendar range and ignores periodic refreshes', async ({ page }) => {
  await page.clock.install()
  const releases: (() => void)[] = []
  const ranges: string[] = []
  await page.route('**/api/web/presentation/calendar', async route => {
    ranges.push(route.request().postDataJSON().from)
    await new Promise<void>(resolve => releases.push(resolve))
    await route.fulfill({ json: { scope, items: [], sources: [{}] } })
  })
  await page.goto('/crm/Task')
  const progress = page.locator('.workspace-progress')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  await expect.poll(() => ranges.length).toBe(1)
  await expect(progress).toBeVisible()
  // Compare both edges at fixed phases without depending on machine speed.
  const edges = await progress.evaluate(track => {
    const strip = track.firstElementChild!
    const animation = strip.getAnimations()[0]
    animation.pause()
    const duration = Number(animation.effect!.getTiming().duration)
    const { x, width } = track.getBoundingClientRect()
    return [0.25, 0.5, 0.75, 1.25].map(phase => {
      animation.currentTime = duration * phase
      const { left, right } = strip.getBoundingClientRect()
      return [Math.round(Math.max(0, left - x) / width * 100), Math.round(Math.min(width, right - x) / width * 100)]
    })
  })
  expect(edges).toEqual([[0, 50], [0, 100], [50, 100], [0, 50]])
  releases[0]()
  await expect(progress).toBeHidden()
  const next = page.getByRole('button', { name: 'Next month' })
  await expect(next).toBeVisible()
  await page.clock.fastForward(16000)
  await expect.poll(() => ranges.length).toBe(2)
  expect(ranges[1]).toBe(ranges[0])
  await expect(progress).toBeHidden()
  await next.click()
  await expect.poll(() => ranges.length).toBe(3)
  expect(ranges[2]).not.toBe(ranges[0])
  await expect(progress).toBeVisible()
  releases[2]()
  await expect(progress).toBeHidden()
  releases[1]()
})

test('calendar without booking permission keeps tasks and hides resource planning', async ({ page }) => {
  let categories = 0
  await page.route('**/api/web/records/ResourceSection/query', route => {
    categories++
    return route.fulfill({ json: { items: [] } })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object: 'Task', navigation: true, actions },
      ...['PlanningResource', 'ResourceSection'].map(object => ({ object, navigation: false, serviceOnly: true, actions: ['read'] }))],
  } }))
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: { scope, items: [], sources: [{}] } }))
  await page.goto('/crm/Task')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Planning', exact: true })).toHaveCount(0)
  expect(categories).toBe(0)
})

test('checks resource availability and submits a versioned booking', async ({ page }) => {
  let booking: object | undefined
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: { scope, items: [], sources: [{}] } }))
  await page.route('**/api/web/planning/**', async route => {
    const request = route.request()
    const body = request.postDataJSON()
    if (request.url().endsWith('/calendar')) expect(body.resourceIds).toEqual([resource])
    if (request.url().endsWith('/availability')) {
      expect(body.requirements).toEqual([{ resourceId: resource, quantity: 1 }])
      return route.fulfill({ json: [{ start: body.start, end: body.end }] })
    }
    if (request.url().endsWith('/reservations/create')) {
      expect(request.headers()['idempotency-key']).toBeTruthy()
      booking = body
      return route.fulfill({ status: 201, json: { id, version: 1, values: { name: body.name } } })
    }
    return route.fulfill({ json: { items: [] } })
  })
  await page.goto('/crm/Task')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click({ timeout: 8000 })
  await page.getByRole('button', { name: 'Planning', exact: true }).click()
  await page.getByRole('button', { name: 'New booking' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Booking name' }).fill('Concert')
  await dialog.getByRole('button', { name: 'Check availability' }).click()
  await dialog.getByRole('button', { name: 'Reserve', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(booking).toMatchObject({ name: 'Concert', allocations: [{ resourceId: resource, resourceVersion: 7, quantity: 1 }] })
})

test('the calendar section uses authorized sources from Shell and opens the event card', async ({ page }) => {
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, label: 'Tasks', actions, openCard: 'panel' },
    { object: 'TaskList', navigation: false, serviceOnly: true, actions },
    { object: 'Order', navigation: true, tasksEnabled: true, label: 'Orders', actions },
    { object: 'Project', navigation: true, tasksEnabled: true, label: 'Projects', actions },
  ] } }))
  for (const object of ['Order', 'Project', 'TaskList']) {
    await page.route('**/api/web/records/' + object + '/schema', route => route.fulfill({ json: {
      ...schema, object, views: { calendarEnabled: false },
    } }))
  }
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/TaskList/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id: resource, version: 1, actions }],
  } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: resource, version: 1, values: { name: 'Production', private: true } }],
  } }))
  await page.route('**/api/web/tasks/query', route => {
    expect(route.request().method()).toBe('POST')
    const query = route.request().postDataJSON()
    const { scope, object, id: list, from, fields } = query
    if (scope === 'subtree') {
      expect(query).toEqual({ scope: 'subtree', id, offset: 0, includeTotal: true })
      return route.fulfill({ json: { items: [], total: 0 } })
    }
    if (scope === 'all') return route.fulfill({ json: { items: [] } })
    if (scope === 'inbox') expect(list).toBeUndefined()
    else if (scope === 'list') expect(list).toBe(resource)
    else expect(['Order', 'Project']).toContain(object)
    expect(fields.sort()).toEqual(['end', 'name', 'start'])
    const day = new Date(from)
    day.setUTCDate(day.getUTCDate() + 10)
    return route.fulfill({ json: { items: object === 'Project' ? [
      { id, version: 3, values: { name: 'Team call', start: day.toISOString() } },
    ] : [] } })
  })
  await page.goto('/crm/tasks/all')
  await page.locator('[data-shell=rail]').getByRole('button', { name: 'Calendar' }).click()
  await expect(page).toHaveURL('/crm/calendar')
  const menu = page.locator('[data-shell=menu]')
  await expect(menu.getByRole('checkbox', { name: 'Tasks' })).toHaveCount(0)
  await expect(menu.getByRole('checkbox', { name: 'Production' })).toBeChecked()
  await expect(menu.getByRole('checkbox', { name: 'Orders' })).toBeChecked()
  const toggle = menu.getByRole('checkbox', { name: 'Projects' })
  await expect(toggle).toBeChecked()
  const event = page.getByText('Team call', { exact: true }).first()
  await expect(event).toBeVisible()
  await toggle.click()
  await expect(event).toBeHidden()
  await toggle.click()
  await page.route('**/api/web/records/Task/layouts/compact', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Task/' + id + '/pipeline', route => route.fulfill({ status: 404 }))
  await routeLive(page, ws => ws.onMessage(() => ws.send(JSON.stringify({
    type: 'ready', selection: 1, cursor: 1, page: {
      items: [{ id, version: 3, values: { name: 'Team call' } }], order: [id], total: 1, nextCursor: '',
    },
  }))))
  await page.route('**/api/web/tasks/contexts', route => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({ id, offset: 0 })
    return route.fulfill({ json: { items: [] } })
  })
  // The dialog opens before the task's own context and subtree reads finish.
  const [contexts, subtree] = await Promise.all([
    page.waitForResponse('**/api/web/tasks/contexts'),
    page.waitForResponse(response => response.url().endsWith('/api/web/tasks/query') &&
      response.request().postDataJSON().scope === 'subtree'),
    event.click(),
  ])
  expect(contexts.status()).toBe(200)
  expect(subtree.status()).toBe(200)
  await expect(page).toHaveURL('/crm/Task/record/' + id)
  const dialog = page.getByRole('dialog', { name: 'Record', exact: true })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/calendar')
  await expect(event).toBeVisible()
})

for (const modules of [['crm', 'tasks'], ['tasks'], ['crm'], []]) {
  const label = modules.join(', ') || 'none'
  const crm = modules.includes('crm')
  const tasks = modules.includes('tasks')
  async function workspace(page: import('@playwright/test').Page) {
    await page.route('**/api/web/workspace', route => route.fulfill({ json: {
      workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
      canManage: false, adminActions: Object.fromEntries(modules.map(key => [key, ['read']])),
    } }))
    if (tasks) {
      await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
      await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: { items: [] } }))
    }
    if (crm) {
      await page.route('**/api/web/records/Meeting/schema', route => route.fulfill({ json: { ...schema, object: 'Meeting' } }))
      await page.route('**/api/web/records/Meeting/views', route => route.fulfill({ json: {
        items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
      } }))
    }
    // Even a previously loaded catalog cannot authorize disabled modules.
    await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
      { object: 'Task', navigation: false, serviceOnly: true, actions },
      { object: 'TaskList', navigation: false, serviceOnly: true, actions },
      { object: 'Meeting', navigation: true, label: 'Meetings', actions },
    ] } }))
  }
  test('module grants filter menu and calendar sources · ' + label, async ({ page }) => {
    await workspace(page)
    await page.route('**/api/web/records/Meeting/schema', route => route.fulfill({ json: { ...schema, object: 'Meeting' } }))
    await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
      items: [{ id: resource, version: 1, values: { name: 'Production' } }],
    } }))
    await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
    await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: { scope, items: [], sources: [{}] } }))
    const rail = page.locator('[data-shell=rail]')
    const menu = page.locator('[data-shell=menu]')
    const denied = page.getByText('Access denied or the item is no longer available')
    await page.goto('/crm/calendar')
    if (!modules.length) await expect(denied).toBeVisible()
    else {
      await expect(menu.getByRole('checkbox')).toHaveCount(modules.length + Number(tasks))
      await expect(page.getByRole('button', { name: 'Calendar actions' })).toBeVisible()
    }
    await expect(menu.getByRole('checkbox', { name: 'Meetings' })).toHaveCount(Number(crm))
    await expect(menu.getByRole('checkbox', { name: 'Production' })).toHaveCount(Number(tasks))
    await expect(menu.getByRole('checkbox', { name: 'Inbox' })).toHaveCount(Number(tasks))
    await expect(rail.getByRole('button', { name: 'CRM', exact: true })).toHaveCount(Number(crm))
    await expect(rail.getByRole('button', { name: 'Tasks', exact: true })).toHaveCount(Number(tasks))
    await expect(rail.getByRole('button', { name: 'Calendar', exact: true })).toHaveCount(Number(crm || tasks))
  })
  if (tasks && !crm) test('tasks-only access rejects a direct CRM task list even with a cached catalog', async ({ page }) => {
    await workspace(page)
    await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
      { object: 'Task', navigation: false, serviceOnly: true, actions: [...actions, 'create'] },
      { object: 'Meeting', navigation: true, label: 'Meetings', actions, tasksEnabled: true },
    ] } }))
    const scopes: string[] = []
    await page.route('**/api/web/tasks/query', route => {
      scopes.push(route.request().postDataJSON().scope)
      return route.fulfill({ json: { items: [] } })
    })
    await page.goto('/crm/tasks/crm-Meeting')
    await expect(page).toHaveURL('/crm/tasks/all')
    await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
    await expect(page.locator('[data-shell=menu]')).not.toContainText('Meetings')
    await expect(page.getByRole('textbox', { name: 'Add task' })).toBeVisible()
    expect(scopes).toEqual(['all'])
  })
  for (const [key, path] of [['crm', '/crm/Meeting'], ['tasks', '/crm/tasks']]) {
    if (modules.includes(key)) continue
    test('module grants reject a direct link to ' + path + ' · ' + label, async ({ page }) => {
      await workspace(page)
      await page.goto(path)
      await expect(page).toHaveURL(crm ? '/crm/Meeting' : tasks ? '/crm/tasks' : '/crm/profile')
      await expect(page.getByText('Access denied or the item is no longer available')).toBeVisible()
    })
  }
}

test('a saved calendar keeps its filter, point mapping, period and option colors after reload', async ({ page }) => {
  const filter = { field: 'name', op: 'eq', value: 'Session' }
  const view = { id, version: 1, editable: true, name: 'Current sessions', scope: 'personal', filter }
  const phase = { ...schema.fields.name, type: 'enum', settings: { label: 'Stage', options: [{ key: 'new', color: '#CC0000' }] },
    attributes: [{ ...schema.fields.name.attributes[0], key: 'phase' }] }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields: { ...schema.fields, phase } } }))
  await page.route('**/api/web/records/Task/views', route => route.fulfill({ json: {
    items: [view], preferences: { version: 1, defaultId: id, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  const calls: object[] = []
  await page.route('**/api/web/presentation/calendar', route => {
    const { from, sources } = route.request().postDataJSON()
    const source = sources[0]
    expect(source.query.filter).toEqual(filter)
    expect(source.query).not.toHaveProperty('sort')
    calls.push(source)
    const day = new Date(from + 'T09:00:00Z')
    day.setUTCDate(day.getUTCDate() + 2)
    return route.fulfill({ json: { scope, items: [{ source: 0, allDay: false, row: {
      id, version: 3, values: { start: day.toISOString(), name: 'Session', phase: 'new' },
    } }], sources: [{}] } })
  })
  await page.goto('/crm/Task')
  const tab = page.getByRole('tab', { name: view.name })
  const menu = page.getByRole('button', { name: 'View options' })
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await menu.click()
  await page.getByRole('menuitem', { name: 'Calendar · for me' }).click()
  await expect(page.getByRole('button', { name: 'Next month' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Planning', exact: true })).toHaveCount(0)
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await menu.click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const form = page.getByRole('dialog', { name: 'Calendar settings' })
  for (const [label, value] of [['Default view', 'Week'], ['End field', 'No end'], ['Event color field', 'Stage']]) {
    await form.getByRole('combobox', { name: label }).click()
    await page.getByRole('option', { name: value, exact: true }).click()
  }
  const saved = page.waitForResponse('**/api/web/workspace/preferences')
  await form.getByRole('button', { name: 'Apply' }).click()
  expect((await saved).request().postData()).not.toContain('Session')
  await expect(page.getByRole('button', { name: 'Next week' })).toBeVisible()
  await page.reload()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('button', { name: 'Next week' })).toBeVisible()
  await expect(page.getByText('Session', { exact: true })).toBeVisible()
  expect(calls.at(-1)).toMatchObject({ startField: 'start', colorField: 'phase', query: { filter } })
  expect(calls.at(-1)).not.toHaveProperty('endField')
})

// Object-level calendar settings and movement use an ordinary scheduled object.
// The service-only Task appears in the global calendar through lists.
async function useMeetingCalendar(page: import('@playwright/test').Page) {
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Meeting', navigation: true, label: 'Meetings', actions },
  ] } }))
  await page.route('**/api/web/records/Meeting/schema', route => route.fulfill({ json: { ...schema, object: 'Meeting' } }))
  await page.route('**/api/web/records/Meeting/capabilities', route =>
    route.fulfill({ json: { revision: 'r', items: [{ id, version: 3, actions }] } }))
}

test('an object calendar keeps its month through a side card and a cancelled creation', async ({ page }) => {
  await useMeetingCalendar(page)
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Meeting', navigation: true, actions: [...actions, 'create'], openCard: 'dialog',
      openCalendarCard: 'panel', createCalendarCard: 'panel' },
  ] } }))
  await page.route('**/api/web/records/Meeting/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
  } }))
  const row = { id, version: 3, values: { name: 'Review', start: '', end: '' } }
  await page.route('**/api/web/presentation/calendar', route => {
    const day = new Date(route.request().postDataJSON().from + 'T09:00:00Z')
    day.setUTCDate(day.getUTCDate() + 10)
    row.values.start = day.toISOString()
    row.values.end = new Date(+day + 3600000).toISOString()
    return route.fulfill({ json: { scope: { ...scope, objects: ['Meeting'] },
      items: [{ source: 0, row, allDay: false }], sources: [{}] } })
  })
  await page.route('**/api/web/records/Meeting/layouts/*', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Meeting/' + id + '/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Meeting/drafts**', route => route.fulfill({ json: { id: resource, revision: 1, values: {} } }))
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await routeLive(page, ws => ws.onMessage(() => ws.send(JSON.stringify({
    type: 'ready', selection: 1, cursor: 1, page: { items: [row], order: [id], total: 1, nextCursor: '' },
  }))))
  await page.goto('/crm/Meeting')
  const tab = page.getByRole('tab', { name: 'Calendar', exact: true })
  await tab.click()
  const event = page.locator('.calendar-event').filter({ hasText: 'Review' })
  await expect(event).toBeVisible()
  const next = page.waitForResponse('**/api/web/presentation/calendar')
  await page.getByRole('button', { name: 'Next month' }).click()
  await next
  const heading = page.locator('[data-shell=filters]').getByRole('heading', { level: 2 })
  const month = await heading.innerText()
  for (const draft of [false, true]) {
    await (draft ? page.getByRole('button', { name: 'New record', exact: true }) : event).click()
    const panel = page.getByRole('region', { name: 'Record', exact: true })
    await expect(panel.locator('[data-card-title]').getByRole('textbox')).toHaveValue(draft ? '' : 'Review')
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(panel).toHaveCount(0)
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(heading).toHaveText(month)
    await expect(event).toBeVisible()
  }
})

test('the weekly calendar follows the user locale and time zone independently of the rolling task period', async ({ page }) => {
  await useMeetingCalendar(page)
  // UTC is already Sunday, Los Angeles is still on Saturday.
  await page.clock.setFixedTime(new Date('2026-03-08T01:00:00Z'))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { firstDayOfWeek: 'monday' } },
    personal: { revision: 3, values: { firstDayOfWeek: 'sunday', timeZone: 'America/Los_Angeles',
      taskNavigation: { weekStart: 'today' }, calendar: { display: { period: 'week', startHour: 8, endHour: 18 } } } },
    canManage: false,
  } }))
  const weeks: object[] = []
  await page.route('**/api/web/presentation/calendar', route => {
    weeks.push(route.request().postDataJSON())
    return route.fulfill({ json: { scope, items: [], sources: [{}] } })
  })
  await page.goto('/crm/calendar')
  await expect.poll(() => weeks.at(-1)).toMatchObject({ timeZone: 'America/Los_Angeles', from: '2026-03-01', to: '2026-03-08' })
  await page.getByRole('button', { name: 'Next week' }).click()
  await expect.poll(() => weeks.at(-1)).toMatchObject({ from: '2026-03-08', to: '2026-03-15' })
})

test('a calendar restored with a duration and an all-day flag shows the event in the all-day row', async ({ page }) => {
  await useMeetingCalendar(page)
  const mapping = { startField: 'start', durationField: 'duration', allDayField: 'allDay', titleField: 'name' }
  const calendar = { objects: { Meeting: { startField: 'end' } }, display: { period: 'week', startHour: 8, endHour: 18 } }
  const extra = Object.fromEntries(['duration', 'allDay'].map(key => {
    const type = key === 'duration' ? 'integer' : 'boolean'
    return [key, { ...schema.fields.start, type, attributes: [{ ...schema.fields.start.attributes[0], kind: type, key }] }]
  }))
  await page.route('**/api/web/records/Meeting/schema', route => route.fulfill({ json: { ...schema, object: 'Meeting',
    schedule: { start: 'start', duration: 'duration', allDay: 'allDay' }, fields: { ...schema.fields, ...extra } } }))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 0, values: {} }, personal: { revision: 0, values: { calendar } }, canManage: false,
  } }))
  await page.route('**/api/web/presentation/calendar', route => {
    const { from, sources } = route.request().postDataJSON()
    expect(sources[0]).toMatchObject(mapping)
    const start = new Date(from + 'T00:00:00Z')
    start.setUTCDate(start.getUTCDate() + 2)
    return route.fulfill({ json: { scope, items: [{ source: 0, allDay: true,
      row: { id, version: 3, values: { name: 'Conference', start: start.toISOString(), duration: 86400, allDay: true } },
    }], sources: [{}] } })
  })
  await page.goto('/crm/calendar')
  await expect(page.locator('.calendar-all-day-row').getByText('Conference', { exact: true })).toBeVisible()
  await calendarCommand(page)
  const form = page.getByRole('dialog', { name: 'Calendar settings' })
  await expect(form.getByRole('combobox', { name: /Duration in seconds|All-day flag/ })).toHaveCount(0)
  await form.getByText('Use object colors').click()
  const saved = page.waitForRequest('**/api/web/workspace/preferences')
  await form.getByRole('button', { name: 'Apply' }).click()
  expect((await saved).postDataJSON().values.calendar).toMatchObject({ objects: calendar.objects, colorByObject: false })
})

test('global source visibility, schedule, layout and selected week survive a reload', async ({ page }) => {
  await useMeetingCalendar(page)
  const calls: object[] = []
  await page.route('**/api/web/presentation/calendar', route => {
    calls.push(route.request().postDataJSON().sources[0])
    return route.fulfill({ json: { scope, items: [], sources: [{}] } })
  })
  await page.goto('/crm/calendar')
  await calendarCommand(page)
  const form = page.getByRole('dialog', { name: 'Calendar settings' })
  await expect(form.getByRole('combobox', { name: /Source|Start field|End field|Title field|Event color field/ })).toHaveCount(0)
  await expect(form.getByRole('button', { name: 'Reset source fields' })).toHaveCount(0)
  await form.getByText('Show root tasks').click()
  const applied = page.waitForResponse('**/api/web/workspace/preferences')
  await form.getByRole('button', { name: 'Apply' }).click()
  await applied
  await expect.poll(() => calls.at(-1)).toMatchObject({ object: 'Meeting', startField: 'start', endField: 'end' })
  const toggle = page.locator('[data-shell=menu]').getByRole('checkbox', { name: 'Meetings' })
  const hidden = page.waitForResponse('**/api/web/workspace/preferences')
  await toggle.click()
  await hidden
  const calendar = page.getByRole('region', { name: 'Calendar', exact: true })
  const period = calendar.getByRole('combobox', { name: 'Calendar range' })
  const layout = calendar.getByRole('combobox', { name: 'Calendar view' })
  const heading = calendar.getByRole('heading', { level: 2 })
  await period.click()
  await page.getByRole('option', { name: 'Week', exact: true }).click()
  await layout.click()
  await page.getByRole('option', { name: 'Schedule', exact: true }).click()
  await expect(layout).toHaveText('Schedule', { useInnerText: true })
  const previous = await heading.innerText()
  await calendar.getByRole('button', { name: 'Next week' }).click()
  await expect(heading).not.toHaveText(previous)
  const next = await heading.innerText()
  await page.reload()
  await expect(period).toHaveText('Week', { useInnerText: true })
  await expect(layout).toHaveText('Schedule', { useInnerText: true })
  await expect(heading).toHaveText(next)
  await expect(toggle).not.toBeChecked()
  const before = calls.length
  await toggle.click()
  await expect.poll(() => calls.length).toBeGreaterThan(before)
  expect(calls.at(-1)).toMatchObject({ object: 'Meeting', startField: 'start', endField: 'end' })
})

test('a global calendar failure keeps settings and date navigation active', async ({ page }) => {
  await useMeetingCalendar(page)
  const dates: string[] = []
  let available = false
  await page.route('**/api/web/presentation/calendar', route => {
    dates.push(route.request().postDataJSON().from)
    return available ? route.fulfill({ json: { scope, items: [], sources: [{}] } }) :
      route.fulfill({ status: 503, json: { error: 'unavailable' } })
  })
  await page.goto('/crm/calendar')
  const failure = page.locator('[data-view-error=failed]')
  await expect(failure).toBeInViewport()
  await expect(failure).toContainText('Service unavailable')
  await calendarCommand(page)
  const settings = page.getByRole('dialog', { name: 'Calendar settings' })
  await expect(settings).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settings).toHaveCount(0)
  await page.getByRole('button', { name: 'Next month' }).click()
  await expect.poll(() => dates.at(-1)).not.toBe(dates[0])
  await expect(failure).toBeVisible()
  const selected = dates.at(-1)
  available = true
  await failure.getByRole('button', { name: 'Refresh' }).click()
  await expect(page.locator('.crm-calendar [data-date]').first()).toBeVisible()
  await expect(failure).toHaveCount(0)
  expect(dates.at(-1)).toBe(selected)
})

test('restores a reviewed selection of two resources using fresh resource rows', async ({ page }) => {
  const ids = [resource, id]
  const queries: string[][] = []
  await page.route('**/api/web/records/PlanningResource/query', route => route.fulfill({ json: {
    items: ids.map((key, index) => ({ id: key, version: 3, values: { name: 'Room ' + (index + 1) } })),
  } }))
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: { scope, items: [], sources: [{}] } }))
  await page.route('**/api/web/planning/calendar', route => {
    queries.push(route.request().postDataJSON().resourceIds)
    return route.fulfill({ json: { items: [] } })
  })
  const calendar = page.getByRole('tab', { name: 'Calendar', exact: true })
  const planning = page.getByRole('button', { name: 'Planning', exact: true })
  await page.goto('/crm/Task')
  await calendar.click()
  await planning.click()
  await expect.poll(() => queries.at(-1)).toEqual([resource])
  await page.getByRole('combobox', { name: 'Resources' }).click()
  const saved = page.waitForResponse('**/api/web/workspace/preferences')
  await page.getByRole('option', { name: 'Room 2' }).click()
  const body = (await saved).request().postDataJSON()
  expect(body.values['recordViews.Task'].resources.calendar).toEqual(ids)
  await expect.poll(() => queries.at(-1)).toEqual(ids)
  // Verify the confirmed preference never briefly switches back to the
  // default resource between the mutation and the query cache notification.
  await page.keyboard.press('Escape')
  await expect(page.getByRole('columnheader', { name: 'Room 2' })).toBeVisible()
  expect(queries.slice(queries.findIndex(selection => selection.length === 2)).every(selection => selection.length === 2)).toBe(true)
  queries.length = 0
  await page.reload()
  await expect(calendar).toHaveAttribute('aria-selected', 'true')
  await expect(planning).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => queries[0]).toEqual(ids)
})

test('a rejected calendar drag reverts the event and submits only one move', async ({ page }) => {
  const moves: object[] = []
  await page.route('**/api/web/presentation/calendar', route => {
    const { from } = route.request().postDataJSON()
    const day = new Date(from + 'T09:00:00Z')
    day.setUTCDate(day.getUTCDate() + 10)
    const row = { id, version: 3, values: { name: 'Review', start: day.toISOString(), end: new Date(+day + 3600000).toISOString() } }
    return route.fulfill({ json: { scope, items: [{ source: 0, row, allDay: false }], sources: [{}] } })
  })
  await page.route('**/api/web/presentation/calendar/move', route => {
    moves.push(route.request().postDataJSON())
    return route.fulfill({ status: 409, json: { error: 'conflict' } })
  })
  await page.goto('/crm/Task')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  const event = page.locator('.calendar-event').filter({ hasText: 'Review' })
  await expect(event).toBeVisible()
  const x = await event.evaluate(node => node.getBoundingClientRect().x)
  await event.dragTo(page.locator('.crm-calendar [data-date]').nth(12), { steps: 14 })
  await expect(page.getByText(/The data has changed/)).toBeVisible()
  await expect.poll(() => event.evaluate(node => node.getBoundingClientRect().x)).toBeCloseTo(x, 0)
  await page.getByRole('alert').getByRole('button', { name: 'Refresh' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(event).toBeVisible()
  expect(moves).toHaveLength(1)
  expect(moves[0]).toMatchObject({ id, object: 'Task', version: 3, startField: 'start', endField: 'end' })
})

test('moves a point in the global calendar by record ID and re-reads the accepted date', async ({ page }) => {
  await useMeetingCalendar(page)
  let start: string | undefined
  const moves: object[] = []
  await page.route('**/api/web/presentation/calendar', route => {
    const { from } = route.request().postDataJSON()
    const day = new Date(from + 'T09:00:00Z')
    day.setUTCDate(day.getUTCDate() + 10)
    start ??= day.toISOString()
    return route.fulfill({ json: { scope, items: [{ source: 0, allDay: false, row: {
      id, version: 3 + moves.length, values: { name: 'Global meeting', start },
    } }], sources: [{}] } })
  })
  await page.route('**/api/web/presentation/calendar/move', route => {
    const req = route.request()
    const body = req.postDataJSON()
    expect(req.headers()['idempotency-key']).toBeTruthy()
    moves.push(body)
    start = body.start
    return route.fulfill({ json: { id, version: 4, values: { name: 'Global meeting', start } } })
  })
  const grants = page.waitForResponse('**/api/web/records/Meeting/capabilities')
  await page.goto('/crm/calendar')
  const event = page.locator('.calendar-event').filter({ hasText: 'Global meeting' })
  await expect(event).toBeVisible()
  await grants
  const before = start
  await event.dragTo(page.locator('.crm-calendar [data-date]').nth(12), { steps: 14 })
  await expect.poll(() => moves).toHaveLength(1)
  expect(start).not.toEqual(before)
  expect(moves[0]).toEqual({ object: 'Meeting', id, version: 3, startField: 'start', start })
  await expect(event).toBeVisible()
  // The refreshed event is version 4, while the stale grant is for version 3.
  await event.dragTo(page.locator('.crm-calendar [data-date]').nth(15), { steps: 14 })
  expect(moves).toHaveLength(1)
})

test('applies the imported all-day height and keeps the requested size when the calendar is smaller', async ({ page }) => {
  await useMeetingCalendar(page)
  const display = { period: 'week', startHour: 8, endHour: 24, allDayHeight: 72 }
  const settings = {
    workspace: { formatVersion: 1, revision: 0, values: { calendar: { display } } },
    personal: { revision: 0, values: {} }, canManage: false,
  }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: settings }))
  await page.route('**/api/web/workspace/preferences', route => {
    settings.personal = { revision: settings.personal.revision + 1, values: route.request().postDataJSON().values }
    return route.fulfill({ json: settings })
  })
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: { scope, items: [], sources: [{}] } }))
  await page.goto('/crm/calendar')
  const row = page.locator('.calendar-all-day-row')
  await expect(row).toHaveCSS('height', '72px')
  const form = page.getByRole('dialog', { name: 'Calendar settings' })
  const input = form.getByLabel('All-day row height (px)', { exact: true })
  const save = async () => {
    const saved = page.waitForResponse('**/api/web/workspace/preferences')
    await form.getByRole('button', { name: 'Apply' }).click()
    return (await saved).request().postDataJSON().values.calendar.display
  }
  await calendarCommand(page)
  const roots = form.getByRole('switch', { name: 'Show root tasks' })
  await expect(roots).toBeChecked()
  await roots.click()
  await expect(input).toHaveValue('72')
  await form.getByRole('combobox', { name: 'First hour' }).click()
  await page.getByRole('option', { name: '09:00', exact: true }).click()
  expect(await save()).toEqual({ ...display, startHour: 9 })
  await page.reload()
  await calendarCommand(page)
  await expect(roots).not.toBeChecked()
  await form.getByRole('button', { name: 'Cancel' }).click()
  await calendarCommand(page)
  await input.fill('600')
  expect(await save()).toEqual({ ...display, startHour: 9, allDayHeight: 600 })
  await page.reload()
  await expect(row).toBeVisible()
  for (const height of [640, 920]) {
    await page.setViewportSize({ width: 1200, height })
    await expect.poll(() => row.evaluate(el =>
      Math.round(el.getBoundingClientRect().height) - Math.floor(el.closest('.crm-calendar')!.clientHeight / 4))).toBe(0)
  }
  await calendarCommand(page)
  await expect(input).toHaveValue('600')
  await input.clear()
  expect(await save()).not.toHaveProperty('allDayHeight')
  await expect(page.locator('.crm-calendar[data-manual-all-day]')).toHaveCount(0)
})

test('general settings and calendar settings edit the same pair of minutes for everyone', async ({ page }) => {
  await useMeetingCalendar(page)
  const snapshot = {
    workspace: { formatVersion: 1, revision: 1, values: { timeZone: 'UTC' } },
    personal: { revision: 0, values: {} }, canManage: true,
  }
  const writes: object[] = []
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: { scope, items: [], sources: [{}] } }))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: snapshot }))
  await page.route('**/api/web/admin/workspace', route => {
    const edit = route.request().postDataJSON()
    expect(edit.revision).toBe(snapshot.workspace.revision)
    writes.push(edit.values)
    snapshot.workspace = { ...edit, revision: edit.revision + 1 }
    return route.fulfill({ json: snapshot })
  })
  const step = page.getByRole('combobox', { name: 'Resize step' })
  const duration = page.getByRole('combobox', { name: 'Default duration' })
  const option = (minutes: number) => page.getByRole('option', { name: minutes + ' min', exact: true })
  await page.goto('/crm/calendar')
  await calendarCommand(page)
  await expect(step).toHaveText('15 min')
  await expect(duration).toHaveText('30 min')
  await duration.click()
  await expect(page.getByRole('option')).toHaveText([15, 30, 45, 60, 90, 120, 150, 180, 210, 240].map(n => n + ' min'))
  await option(45).click()
  await expect(duration).toHaveText('45 min')
  await step.click()
  await expect(page.getByRole('option')).toHaveText(['5 min', '10 min', '15 min', '30 min'])
  await option(10).click()
  await expect(step).toHaveText('10 min')
  await expect(duration).toHaveText('50 min')
  await expect(page.getByText(/rounded up from 45 min to 50 min/)).toBeVisible()
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(writes).toEqual([{ timeZone: 'UTC', calendarTiming: [10, 50] }])
  await page.goto('/crm/general')
  await expect(duration).toHaveText('50 min')
  await expect(step).toHaveText('10 min')
  await step.click()
  await option(30).click()
  await expect(duration).toHaveText('60 min')
  await duration.click()
  await option(240).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => writes).toHaveLength(2)
  expect(writes[1]).toEqual({ timeZone: 'UTC', calendarTiming: [30, 240] })
  await page.goto('/crm/calendar')
  await calendarCommand(page)
  await expect(step).toHaveText('30 min')
  await expect(duration).toHaveText('240 min')
  snapshot.canManage = false
  await page.reload()
  await calendarCommand(page)
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(step).toHaveCount(0)
  await expect(duration).toHaveCount(0)
})

test('dragging either timed edge snaps the change to the CRM step, without rounding the saved times', async ({ page }) => {
  await useMeetingCalendar(page)
  await page.clock.setFixedTime(new Date('2026-02-19T10:00:00Z'))
  const display = { period: 'day', startHour: 8, endHour: 14 }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { calendarTiming: [30, 240] } },
    personal: { revision: 1, values: { timeZone: 'UTC', calendar: { display } } }, canManage: false,
  } }))
  const values = { name: 'Review', start: '2026-02-19T10:02:00.000Z', end: '2026-02-19T11:02:00.000Z' }
  const moves: object[] = []
  await page.route('**/api/web/records/Meeting/capabilities', route =>
    route.fulfill({ json: { revision: 'r', items: [{ id, version: 3 + moves.length, actions }] } }))
  const row = () => ({ id, version: 3 + moves.length, values })
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: {
    scope, sources: [{}], items: [{ source: 0, allDay: false, row: row() }],
  } }))
  await page.route('**/api/web/presentation/calendar/move', route => {
    const move = route.request().postDataJSON()
    moves.push(move)
    values.start = move.start
    values.end = move.end
    return route.fulfill({ json: row() })
  })
  await page.goto('/crm/calendar')
  const event = page.locator('.calendar-event--timed').filter({ hasText: 'Review' })
  await expect(event).toContainText('10:02')
  const lanes = page.locator('.calendar-hour-lane')
  const hours = () => lanes.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top))
  const layout = await hours()
  expect(layout).toHaveLength(6)
  async function drag(edge: 'start' | 'end', minutes: number) {
    const box = (await event.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + (edge === 'start' ? 2 : box.height - 2)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y + minutes * (layout[1] - layout[0]) / 60, { steps: 12 })
    await page.mouse.up()
  }
  await drag('start', -20)
  await expect.poll(() => moves[0]).toMatchObject({
    start: '2026-02-19T09:32:00.000Z', end: '2026-02-19T11:02:00.000Z', id, version: 3,
  })
  await expect(event).toContainText('09:32')
  await drag('end', -20)
  await expect.poll(() => moves[1]).toMatchObject({
    start: '2026-02-19T09:32:00.000Z', end: '2026-02-19T10:32:00.000Z', id, version: 4,
  })
  await expect(event).toContainText('10:32')
  expect(moves).toHaveLength(2)
  expect(await hours()).toEqual(layout)
})

test('retrying a timing conflict preserves another tab’s personal calendar changes', async ({ page }) => {
  await useMeetingCalendar(page)
  const state = {
    workspace: { formatVersion: 1, revision: 1, values: { calendarTiming: [15, 30] } },
    personal: { revision: 1, values: {} }, canManage: true,
  }
  const writes: object[] = []
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: { scope, items: [], sources: [{}] } }))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: state }))
  await page.route('**/api/web/workspace/preferences', route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: state })
  })
  await page.route('**/api/web/admin/workspace', route => {
    const { revision, values } = route.request().postDataJSON()
    writes.push(values)
    if (revision === 1) {
      state.workspace = { formatVersion: 1, revision: 2, values: { calendarTiming: [10, 50] } }
      state.personal = { revision: 2, values: { calendar: { colorByObject: false } } }
      return route.fulfill({ status: 409, json: { error: 'workspace_conflict' } })
    }
    state.workspace = { formatVersion: 1, revision: 3, values }
    return route.fulfill({ json: state })
  })
  await page.goto('/crm/calendar')
  await calendarCommand(page)
  const dialog = page.getByRole('dialog', { name: 'Calendar settings' })
  const apply = dialog.getByRole('button', { name: 'Apply', exact: true })
  await dialog.getByRole('combobox', { name: 'Default duration' }).click()
  await page.getByRole('option', { name: '45 min' }).click()
  await apply.click()
  const review = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Keep current' }) })
  await expect(review).toContainText('50 min')
  await expect(review).toContainText('45 min')
  await review.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog.getByRole('combobox', { name: 'Default duration' })).toHaveText('45 min')
  await apply.click()
  await review.getByRole('button', { name: 'Replace with mine' }).click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([{ calendarTiming: [15, 45] }, { calendarTiming: [15, 45] }])
})

test('a click in the object calendar opens one private draft at local time and closing it leaves no event', async ({ page }) => {
  await useMeetingCalendar(page)
  await page.clock.setFixedTime(new Date('2026-02-19T04:00:00Z'))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Meeting', navigation: true, actions: [...actions, 'create'], createCalendarCard: 'panel' },
  ] } }))
  const display = { period: 'day', startHour: 8, endHour: 14 }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { calendarTiming: [10, 50] } },
    personal: { revision: 1, values: { timeZone: 'America/Los_Angeles', 'recordViews.Meeting': { tabs: { calendar: { display } } } } },
    canManage: false,
  } }))
  await page.route('**/api/web/records/Meeting/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
  } }))
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: { scope, items: [], sources: [{}] } }))
  await page.route('**/api/web/records/Meeting/layouts/*', route => route.fulfill({ status: 404 }))
  const writes: string[] = []
  let draft = { id, revision: 1, values: {} }
  await page.route('**/api/web/records/Meeting/drafts**', route => {
    const request = route.request()
    if (request.method() === 'POST') draft = { id: crypto.randomUUID(), revision: 1, values: {} }
    if (request.method() !== 'GET') writes.push(request.method())
    if (request.method() === 'PATCH') {
      draft.revision++
      draft.values = request.postDataJSON().values
    }
    return route.fulfill({ json: draft })
  })
  await page.goto('/crm/Meeting')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  const lanes = page.locator('.calendar-hour-lane')
  await expect(lanes).toHaveCount(6)
  const { x, y, width, height } = (await lanes.nth(2).boundingBox())!
  await page.mouse.click(x + width / 2, y + height / 2)
  const panel = page.getByRole('region', { name: 'Record', exact: true })
  await expect(panel.locator('[data-card-title]').getByRole('textbox')).toBeVisible()
  expect(draft.values).toEqual({ start: '2026-02-18T18:00:00.000Z', end: '2026-02-18T18:50:00.000Z' })
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/Meeting')
  await expect(panel).toHaveCount(0)
  await expect(page.locator('.calendar-event')).toHaveCount(0)
  expect(writes).toEqual(['POST', 'PATCH', 'DELETE'])
  // A short horizontal drag begins and ends in the same slot. FullCalendar
  // can report both dateClick and select on the one pointer release.
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.down()
  await page.mouse.move(x + width / 2 + 10, y + height / 2, { steps: 4 })
  await page.mouse.up()
  await expect(panel.locator('[data-card-title]').getByRole('textbox')).toBeVisible()
  await expect(page).toHaveURL('/crm/Meeting/draft/' + draft.id)
  expect(writes).toEqual(['POST', 'PATCH', 'DELETE', 'POST', 'PATCH'])
})

for (const [minutes, duration, end] of [[15, 30, '17:15'], [270, 240, '21:30']] as const) {
  test('a ' + minutes + ' minute selection survives changing object, card mode and back without creating a record', async ({ page }) => {
    const sameMode = minutes === 270
    await page.clock.setFixedTime(new Date('2026-02-19T04:00:00Z'))
    const display = { period: 'day', startHour: 8, endHour: 14 }
    await page.route('**/api/web/workspace', route => route.fulfill({ json: {
      workspace: { formatVersion: 1, revision: 1, values: { calendarTiming: [15, duration] } },
      personal: { revision: 1, values: { timeZone: 'America/Los_Angeles', calendar: { display } } }, canManage: sameMode,
    } }))
    const writable = [...actions, 'create']
    await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
      { object: 'Meeting', navigation: true, label: 'Meeting', actions: writable },
      { object: 'Task', navigation: false, serviceOnly: true, label: 'Task', actions: writable, createCalendarCard: sameMode ? 'dialog' : 'panel' },
      { object: 'Private', navigation: true, actions },
      { object: 'ReadOnlyTime', navigation: true, actions: writable },
    ] } }))
    for (const object of ['Meeting', 'Task', 'Private', 'ReadOnlyTime']) {
      const fields = object === 'ReadOnlyTime' ? { ...schema.fields, end: { ...schema.fields.end, create: false } } : schema.fields
      await page.route('**/api/web/records/' + object + '/schema', route => route.fulfill({ json: {
        ...schema, fields, object, schedule: { start: 'start', end: 'end' },
      } }))
    }
    await page.route('**/api/web/records/*/layouts/*', route => route.fulfill({ status: 404 }))
    await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: {
      scope, items: [], sources: route.request().postDataJSON().sources.map(() => ({})),
    } }))
    await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
    const edits: object[] = []
    const opened: string[] = []
    const discarded: string[] = []
    const saved: string[] = []
    let finishRead!: () => void
    const taskRead = new Promise<void>(resolve => { finishRead = resolve })
    for (const [object, key] of [['Meeting', id], ['Task', resource]]) {
      const draft = { id: key, revision: 1, values: {} }
      await page.route('**/api/web/records/' + object + '/drafts**', async route => {
        const request = route.request()
        if (sameMode && object === 'Task' && request.method() === 'GET') await taskRead
        if (request.method() === 'POST') (request.url().endsWith('/save') ? saved : opened).push(object)
        if (request.method() === 'PATCH') {
          edits.push(request.postDataJSON().values)
          draft.revision++
          draft.values = { ...draft.values, ...request.postDataJSON().values }
        }
        if (request.method() === 'DELETE') discarded.push(object)
        return route.fulfill({ json: draft })
      })
    }
    await page.goto('/crm/calendar')
    const lanes = page.locator('.calendar-hour-lane')
    await expect(lanes).toHaveCount(6)
    const toolbar = page.locator('[data-shell=layout]')
    if (sameMode) {
      const menu = await openUserMenu(page)
      await menu.getByRole('button', { name: 'Layout settings' }).click()
      await expect(toolbar).toBeVisible()
    }
    const first = (await lanes.nth(1).boundingBox())!
    const hour = (await lanes.nth(2).boundingBox())!.y - first.y
    const x = first.x + first.width / 2
    await page.mouse.move(x, first.y + hour / 24)
    await page.mouse.down()
    await page.mouse.move(x, first.y + hour * (minutes - 2.5) / 60, { steps: 12 })
    await page.mouse.up()
    const modal = page.getByRole('dialog', { name: 'Record', exact: true })
    const panel = page.getByRole('region', { name: 'Record', exact: true })
    const title = modal.locator('[data-card-title]').getByRole('textbox')
    await expect(title).toBeVisible()
    const picker = modal.getByRole('combobox', { name: 'Object type' })
    const initial = await picker.elementHandle()
    const header = await modal.locator('header').first().elementHandle()
    if (sameMode) await expect(modal.getByRole('button', { name: 'Main block' })).toBeVisible()
    await title.fill('Only a draft')
    await modal.getByRole('combobox', { name: 'Object type' }).click()
    await expect(page.getByRole('option')).toHaveText(['Meeting', 'Task'])
    await page.getByRole('option', { name: 'Task', exact: true }).click()
    const task = sameMode ? modal : panel
    if (sameMode) {
      await expect(picker).toHaveText('Task')
      await expect(task.locator('[data-card-timing]')).toBeVisible()
      finishRead()
    }
    await expect(task.locator('[data-card-title]').getByRole('textbox')).toHaveValue('')
    const interval = { start: '2026-02-18T17:00:00.000Z', end: '2026-02-18T' + end + ':00.000Z' }
    expect(edits).toEqual([interval, interval])
    if (sameMode) {
      expect(await initial.evaluate(node => node.isConnected)).toBe(true)
      expect(await header.evaluate(node => node.isConnected)).toBe(true)
      await expect(task.getByRole('button', { name: 'Main block' })).toBeVisible()
      await task.getByRole('button', { name: 'Close', exact: true }).click()
      await page.getByRole('alertdialog', { name: 'Delete this draft and all of its changes?' })
        .getByRole('button', { name: 'Cancel' }).click()
      expect(discarded).toEqual([])
    }
    await task.getByRole('combobox', { name: 'Object type' }).click()
    await page.getByRole('option', { name: 'Meeting', exact: true }).click()
    await expect(title).toHaveValue('Only a draft')
    if (sameMode) expect(await initial.evaluate(node => node.isConnected)).toBe(true)
    await expect(modal.getByRole('button', { name: 'Discard draft' })).toHaveCount(0)
    const close = modal.getByRole('button', { name: 'Close', exact: true })
    await close.click()
    await page.getByRole('alertdialog', { name: 'Delete this draft and all of its changes?' })
      .getByRole('button', { name: 'Cancel' }).click()
    await expect(title).toHaveValue('Only a draft')
    expect(discarded).toEqual([])
    await close.click()
    const confirm = page.getByRole('button', { name: 'Discard draft', exact: true })
    await expectDanger(confirm, 'background-color')
    await confirm.click()
    await expect(page).toHaveURL('/crm/calendar')
    await expect(page.locator('.calendar-event')).toHaveCount(0)
    if (sameMode) {
      await toolbar.getByRole('button', { name: 'Cancel' }).click()
      await expect(toolbar).toHaveCount(0)
    }
    expect(opened).toEqual(['Meeting', 'Task'])
    expect(saved).toEqual([])
    await expect.poll(() => discarded.sort()).toEqual(['Meeting', 'Task'])
  })
}

test('a calendar click in a named list sets its placement, duration and all-day flag on the Task draft', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-02-19T04:00:00Z'))
  const display = { period: 'day', startHour: 8, endHour: 14 }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, canManage: false,
    personal: { revision: 1, values: { timeZone: 'UTC', taskViews: { [resource]: ['calendar'] },
      'recordViews.Task': { tabs: { calendar: { display } } } } },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, actions: [...actions, 'create', 'relate'] },
    { object: 'TaskList', navigation: false, serviceOnly: true, actions: ['read'] },
  ] } }))
  const fields = { ...schema.fields,
    list: { ...schema.fields.name, type: 'relation', relation: 'one', targets: ['TaskList'], attributes: [
      { key: 'listId', kind: 'uuid', role: 'id', sortable: false }, { key: 'listName', kind: 'text', role: 'name', sortable: false },
    ] },
    ...Object.fromEntries(['allDay', 'duration'].map(key => {
      const type = key === 'allDay' ? 'boolean' : 'integer'
      return [key, { ...schema.fields.start, type, attributes: [{ ...schema.fields.start.attributes[0], kind: type, key }] }]
    })),
  }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema, fields } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: {
    items: [{ id: resource, version: 1, values: { name: 'Production' } }],
  } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  const draft = { id, revision: 1, values: {} }
  await page.route('**/api/web/records/Task/layouts/*', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Task/drafts**', route => {
    if (route.request().method() === 'PATCH') {
      draft.revision++
      draft.values = route.request().postDataJSON().values
    }
    return route.fulfill({ json: draft })
  })
  const path = '/crm/tasks/' + resource
  await page.goto(path)
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  const slot = (await page.locator('.calendar-hour-lane').nth(2).boundingBox())!
  await page.mouse.click(slot.x + slot.width / 2, slot.y + slot.height / 2)
  await expect(page).toHaveURL('/crm/Task/draft/' + id)
  expect(draft.values).toEqual({ start: '2026-02-19T10:00:00.000Z', end: '2026-02-19T10:30:00.000Z',
    listId: resource, duration: 1800, allDay: false })
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL(path)
  await expect(page.getByRole('tab', { name: 'Calendar', exact: true })).toHaveAttribute('aria-selected', 'true')
})

test('calendar settings keep the record filter across a reload and a temporary search', async ({ page }) => {
  const filter = { field: 'name', op: 'eq', value: 'Studio' }
  let saved: object | undefined
  let selection: object | undefined
  await page.route('**/api/web/records/Task/views', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      items: saved ? [saved] : [], preferences: { version: 1, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
    } })
    expect(route.request().postDataJSON()).toEqual({ builtin: 'calendar', name: 'Calendar', scope: 'personal', filter })
    saved = { ...route.request().postDataJSON(), id, version: 1, editable: true }
    return route.fulfill({ status: 201, json: saved })
  })
  await page.route('**/api/web/presentation/calendar', route => {
    selection = route.request().postDataJSON().sources[0].query
    return route.fulfill({ json: { scope, items: [], sources: [{}] } })
  })
  await page.goto('/crm/Task')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  const settings = page.getByRole('dialog', { name: 'Calendar settings' })
  await settings.getByRole('button', { name: 'View filter' }).click()
  const dialog = page.getByRole('dialog', { name: 'View filter' })
  await dialog.getByRole('combobox', { name: 'Value', exact: true }).fill(filter.value)
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await settings.getByRole('button', { name: 'Cancel' }).click()
  const tools = page.locator('[data-shell=filters]')
  await tools.getByRole('button', { name: 'Search' }).click()
  await tools.getByRole('textbox').fill('Stu')
  await expect.poll(() => selection).toMatchObject({ filter, search: 'Stu' })
  await tools.getByRole('textbox').fill('')
  selection = undefined
  await page.reload()
  await expect.poll(() => selection).toMatchObject({ filter })
  expect(selection).not.toHaveProperty('search')
})

test('drags an unscheduled meeting from the side backlog to the calendar and back', async ({ page }) => {
  await useMeetingCalendar(page)
  const allDay = { ...schema.fields.start, type: 'boolean', attributes: [{ ...schema.fields.start.attributes[0], key: 'allDay', kind: 'boolean' }] }
  await page.route('**/api/web/records/Meeting/schema', route => route.fulfill({ json: { ...schema, object: 'Meeting',
    schedule: { start: 'start', end: 'end', allDay: 'allDay' }, fields: { ...schema.fields, allDay } } }))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { calendarTiming: [15, 45] } },
    personal: { revision: 0, values: { calendar: { display: { period: 'week', startHour: 8, endHour: 18 } } } }, canManage: true,
  } }))
  const meeting = { id, version: 3, values: { name: 'Unscheduled meeting', allDay: false, start: null as string | null, end: null as string | null } }
  await page.route('**/api/web/records/Meeting/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ field: 'start', op: 'isNull' })
    return route.fulfill({ json: { items: meeting.values.start ? [] : [meeting] } })
  })
  await page.route('**/api/web/records/Meeting/capabilities', route =>
    route.fulfill({ json: { revision: 'r', items: [{ id, version: meeting.version, actions }] } }))
  await page.route('**/api/web/presentation/calendar', route => route.fulfill({ json: {
    scope, items: meeting.values.start ? [{ source: 0, allDay: meeting.values.allDay, row: meeting }] : [], sources: [{}],
  } }))
  await page.route('**/api/web/records/Meeting/' + id, route => {
    const req = route.request()
    expect(req.method()).toBe('PATCH')
    expect(req.headers()['idempotency-key']).toBeTruthy()
    const { version, values } = req.postDataJSON()
    expect(version).toBe(meeting.version++)
    Object.assign(meeting.values, values)
    return route.fulfill({ json: meeting })
  })
  await page.goto('/crm/calendar')
  const backlog = page.getByRole('complementary', { name: 'Arrange events' })
  await calendarCommand(page, 'Arrange events')
  await expect(backlog).toHaveCSS('width', '300px')
  expect((await backlog.boundingBox())!.x).toBeGreaterThan((await page.locator('.crm-calendar').boundingBox())!.x)
  const item = backlog.locator('[data-calendar-record]')
  await expect(item).toContainText(meeting.values.name)
  await expect(item).toHaveCSS('height', '27px')
  const day = page.locator('.calendar-all-day-row [data-date]').nth(2)
  const slot = page.locator('.crm-calendar [data-time="11:00:00"]').last()
  const event = page.locator('.calendar-event').filter({ hasText: meeting.values.name })
  await item.dragTo(day, { steps: 16 })
  await expect(event).toHaveClass(/calendar-event--all-day/)
  expect(meeting.values.allDay).toBe(true)
  const from = (await event.boundingBox())!
  const to = (await slot.boundingBox())!
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, to.y + 2, { steps: 16 })
  await page.mouse.up()
  await expect.poll(() => meeting.values.allDay).toBe(false)
  expect(Date.parse(meeting.values.end!) - Date.parse(meeting.values.start!)).toBe(45 * 60000)
  await expect(event).not.toHaveClass(/calendar-event--all-day/)
  await event.dragTo(day, { steps: 16 })
  await expect.poll(() => meeting.values.allDay).toBe(true)
  await expect(event).toHaveClass(/calendar-event--all-day/)
  await expect(item).toHaveCount(0)
  await event.dragTo(backlog, { steps: 16 })
  await expect(item).toContainText(meeting.values.name)
  await expect(event).toHaveCount(0)
  expect(meeting.values).toMatchObject({ start: null, end: null })
})

test('a scheduled task stays in the sidebar until its last child is scheduled', async ({ page }) => {
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Task', navigation: false, serviceOnly: true, label: 'Tasks', actions },
    { object: 'TaskList', navigation: false, serviceOnly: true, actions },
  ] } }))
  await page.route('**/api/web/records/TaskList/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: { ...schema,
    fields: { ...schema.fields, parentTask: { type: 'relation', multiple: false, create: true, update: true,
      attributes: [{ key: 'parentTaskId', role: 'id', kind: 'uuid', sortable: false }] } },
  } }))
  const rows = [id, resource].map((key, i) => ({ id: key, version: 1,
    values: { name: i ? 'Child' : 'Root', parentTaskId: i ? id : null, start: null as string | null, end: null } }))
  await page.route('**/api/web/tasks/query', route => {
    const q = route.request().postDataJSON()
    if (q.scope !== 'inbox') return route.fulfill({ json: { items: [] } })
    if (q.filter) expect(q.fields).toContain('parentTask')
    return route.fulfill({ json: { items: rows.filter(row => !!row.values.start === !!q.from) } })
  })
  await page.route('**/api/web/records/Task/query', route => route.fulfill({ json: { items: [rows[0]] } }))
  await page.route('**/api/web/records/Task/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: rows.map(({ id, version }) => ({ id, version, actions })),
  } }))
  for (const row of rows) await page.route('**/api/web/records/Task/' + row.id, route => {
    row.version++
    Object.assign(row.values, route.request().postDataJSON().values)
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/calendar')
  await calendarCommand(page, 'Arrange events')
  const panel = page.getByRole('complementary', { name: 'Arrange events' })
  const child = panel.getByRole('button', { name: 'Child' })
  const root = panel.getByRole('button', { name: 'Root' })
  await expect(child).toBeVisible()
  const date = page.locator('.crm-calendar [data-date]').nth(12)
  await root.dragTo(date, { steps: 16 })
  await expect(page.locator('.calendar-event').filter({ hasText: 'Root' })).toBeVisible()
  await expect(root).toBeVisible()
  await expect(root).not.toHaveAttribute('data-calendar-record')
  expect((await child.boundingBox())!.x).toBeGreaterThan((await root.boundingBox())!.x)
  await child.dragTo(date, { steps: 16 })
  await expect(child).toHaveCount(0)
  await expect(root).toHaveCount(0)
})
