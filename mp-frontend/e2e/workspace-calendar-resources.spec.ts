import { routeLive } from './live-route'
import { expect, test } from './iam'

const resource = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const shift = 'ce9100b6-47f4-4d37-b6ee-000000000002'
const booking = 'ce9100b6-47f4-4d37-b6ee-000000000003'
const slot = 'ce9100b6-47f4-4d37-b6ee-000000000004'
const task = 'ce9100b6-47f4-4d37-b6ee-000000000005'
const user = 'ce9100b6-47f4-4d37-b6ee-000000000006'
const board = 'ce9100b6-47f4-4d37-b6ee-000000000007'
const placement = { relationAccess: { board: { canOpen: true } } }
const resources = (ids: string[]) => ({ items: [{ id: board, version: 1, values: {
  resources: ids.map(id => ({ id, canOpen: true })), autoBooking: false,
} }] })
const requestTask = { id: task, version: 5, ...placement, values: { boardId: board, name: 'Demo session', status: 'open',
  requestedPerformers: [{ id: resource, name: 'Technician', canOpen: true }], requestedResources: [] } }
const actions = ['read', 'update', 'create', 'relate', 'delete']
const row = { id: resource, version: 3, values: { name: 'Technician', capacity: 2, timeZone: 'Europe/Moscow',
  allBookingUsers: false, managers: [{ id: user, name: 'Jordan', canOpen: true }],
  kind: 'person', contactId: user, contactName: 'Alex' }, relationAccess: { contact: { canOpen: true } } }
const views = { items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false }
const descriptor = (object: string, keys: string[]) => ({ object, revision: 'r', maxHops: 2, titleField: 'name',
  fields: Object.fromEntries(keys.map(key => [key, {
    type: key === 'kind' ? 'enum' : ['name', 'timeZone'].includes(key) ? 'short_text' : 'integer',
    multiple: false, create: true, update: true,
    settings: key === 'kind' ? { options: ['person', 'place', 'equipment'] } : {},
    attributes: [{ key, kind: 'text', role: 'value', sortable: true, operators: ['eq'] }],
  }])) })

async function bookingCatalog(page: import('@playwright/test').Page) {
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'TaskBoard', 'Booking', 'Occupancy', 'PlanningResource'].map(object => ({
      object, navigation: object === 'PlanningResource', actions: object === 'Task' ? actions : ['read'],
    })) } }))
}

test.beforeEach(async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await routeLive(page, ws => ws.onMessage(message => {
    const body = JSON.parse(String(message))
    if ('field' in body) return
    const record = body.object === 'Task' ? requestTask : row
    ws.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1, page: { items: [record], order: [record.id], total: 1, nextCursor: '' } }))
  }))
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const request = route.request()
    const send = (json: object) => route.fulfill({ json })
    switch (new URL(request.url()).pathname.slice('/api/web/records'.length)) {
      case '': return send({ revision: 'r', items: ['PlanningResource', 'ResourceWorkingHours', 'Booking', 'Occupancy'].map(object =>
        ({ object, actions: object === 'PlanningResource' || object === 'ResourceWorkingHours' ? actions : ['read'],
          navigation: object === 'PlanningResource' })) })
      case '/PlanningResource/schema': {
        const schema = descriptor('PlanningResource', ['name', 'kind', 'timeZone', 'capacity'])
        return send({ ...schema, fields: { ...schema.fields,
          allBookingUsers: { type: 'boolean', multiple: false, create: true, update: true,
            settings: { nullable: false, protected: true },
            attributes: [{ key: 'allBookingUsers', kind: 'boolean', role: 'value', sortable: true, operators: ['eq'] }] },
          managers: { type: 'relation_many', relation: 'many', multiple: true, targets: ['User'], create: true, update: true, attributes: [] },
        } })
      }
      case '/PlanningResource/views': return send(views)
      case '/Task/schema': return send(descriptor('Task', ['name']))
      case '/TaskBoard/query': return send(resources([resource]))
      case '/PlanningResource/query': return send({ items: [row] })
      case '/PlanningResource/' + resource: return send(row)
      case '/PlanningResource/capabilities': return send({ revision: 'r', items: [{ id: resource, version: 3, actions }] })
      case '/ResourceWorkingHours/schema':
        return send(descriptor('ResourceWorkingHours', ['name', 'weekday', 'startMinute', 'endMinute', 'resource']))
      case '/PlanningResource/layouts/compact': return route.fulfill({ status: 404 })
      case '/PlanningResource/' + resource + '/pipeline': return route.fulfill({ status: 404 })
      default: return route.fallback()
    }
  })
})

test('resource card adds a working interval in local time and reports the loaded weekly unit hours', async ({ page }) => {
  let saved: object | undefined
  await page.route('**/api/web/records/ResourceWorkingHours**/*', route => {
    const request = route.request()
    if (request.url().endsWith('/capabilities')) return route.fulfill({
      json: { revision: 'r', items: [{ id: shift, version: 1, actions }] },
    })
    if (!request.url().endsWith('/query')) return route.fallback()
    expect(request.postDataJSON().filter).toEqual({ op: 'has', field: 'resource', value: resource })
    return route.fulfill({ json: { items: saved ? [saved] : [] } })
  })
  await page.route('**/api/web/records/ResourceWorkingHours', route => {
    const request = route.request()
    expect(request.headers()['idempotency-key']).toBeTruthy()
    expect(request.postDataJSON().values).toEqual({ name: 'Morning', weekday: 1, startMinute: 540, endMinute: 1080, resourceId: resource })
    saved = { id: shift, version: 1, values: request.postDataJSON().values }
    return route.fulfill({ status: 201, json: saved })
  })
  await page.route('**/api/web/planning/calendar', route => {
    const { start } = route.request().postDataJSON()
    expect(start).toContain('T21:00:00.000Z')
    return route.fulfill({ json: { items: [{ id: slot, version: 4, values: {
      resourceId: resource, start, end: new Date(Date.parse(start) + 3600000).toISOString(), quantity: 2,
    } }] } })
  })
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [{
    object: 'PlanningResource', scope: 'record', version: 1, placements: ['button'], key: 'syncHours',
    label: 'Sync hours', button: { position: -100 },
  }] } }))
  await page.goto('/crm/PlanningResource/record/' + resource)
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card).toContainText('Resource type')
  await expect(card).toContainText('Person')
  await expect(card).toContainText('Everyone can book')
  await expect(card).toContainText('Booking managers')
  await expect(card).toContainText('Jordan')
  const commands = card.getByRole('group', { name: 'Record actions' })
  await expect(commands.getByRole('button').first()).toHaveAccessibleName('Sync hours')
  await commands.getByRole('button', { name: 'Availability' }).click()
  const dialog = page.getByRole('dialog', { name: /Availability/ })
  await expect(dialog.getByRole('list', { name: 'Weekly utilization' }).getByText('2 unit h', { exact: true })).toBeVisible()
  const week = dialog.getByRole('list', { name: 'Working hours' })
  await expect(week.getByRole('listitem')).toHaveCount(7)
  await week.getByRole('button', { name: 'Add interval' }).first().press('Enter')
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Morning')
  await dialog.getByRole('button', { name: 'Save changes' }).click()
  await expect(week).toContainText('Morning · 09:00–18:00')
  await expect(dialog.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
})

test('imported task card keeps requests separate from bookings and allows one booking until release', async ({ page }) => {
  await page.route('**/api/web/tasks/contexts', route => route.fulfill({ json: { items: [] } }))
  const taskSchema = descriptor('Task', ['name'])
  const request = { type: 'relation_many', relation: 'many', multiple: true, create: true, update: true,
    targets: ['PlanningResource'], attributes: [] }
  const group = { title: '', style: 'linear', labelWidth: 160, width: 'full' }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'Booking', 'Occupancy', 'PlanningResource'].map(object => ({
      object, navigation: object === 'Task', actions: object === 'Task' ? actions : ['read'],
    })) } }))
  await page.route('**/api/web/records/Task/**', route => {
    const send = (json: object) => route.fulfill({ json })
    switch (new URL(route.request().url()).pathname.split('/').pop()) {
      case 'schema': return send({ ...taskSchema, fields: {
        ...taskSchema.fields, requestedPerformers: request, requestedResources: request,
      } })
      case 'compact': return send({ schema: { ...taskSchema, fields: { requestedPerformers: request } },
        layout: { revision: 'r', version: 1, fields: ['requestedPerformers'], content: [{ title: '', groups: [
          { ...group, widget: 'fields', rows: [['requestedPerformers']] },
          { ...group, widget: 'resources', rows: [] },
        ] }] } })
      case task: return send({ ...requestTask, version: 6 })
      case 'views': return send(views)
      case 'capabilities': return send({ revision: 'r', items: [{ id: task, version: 5, actions }] })
      default: return route.fulfill({ status: 404 })
    }
  })
  let saved: { start: string; end: string } | undefined
  await page.route('**/api/web/records/Booking/' + booking, route => route.fulfill({ json: {
    id: booking, version: 1, bookingActions: ['update', 'delete'], values: { ...saved, name: 'Sound check', taskId: task, performerId: resource },
    relationAccess: { task: { canOpen: true }, performer: { canOpen: true } },
  } }))
  await page.route('**/api/web/records/Occupancy/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ field: 'booking', op: 'has', value: booking })
    return route.fulfill({ json: { items: [{ id: slot, version: 1, values: {
      ...saved, bookingId: booking, resourceName: 'Technician', resourceId: resource, quantity: 1,
    } }] } })
  })
  await page.route('**/api/web/planning/**', route => {
    const req = route.request()
    const body = req.postDataJSON()
    if (req.url().endsWith('/assignments')) {
      expect(body).toEqual({ taskId: task })
      return route.fulfill({ json: { items: saved ? [{ id: booking, version: 1,
        values: { ...saved, name: 'Sound check', taskId: task }, relationAccess: { task: { canOpen: true } } }] : [] } })
    }
    if (req.url().endsWith('/availability')) {
      expect(body.requirements).toEqual([{ resourceId: resource, quantity: 1 }])
      return route.fulfill({ json: [{ start: body.start, end: body.end }] })
    }
    if (req.url().endsWith('/reservations/release')) {
      expect(body).toEqual({ id: booking, version: 1, taskVersion: 6 })
      saved = undefined
      return route.fulfill({ status: 204 })
    }
    expect(req.url()).toContain('/reservations/create')
    expect(body).toMatchObject({ name: 'Sound check', performerId: resource, taskId: task, taskVersion: 5,
      allocations: [{ resourceId: resource, resourceVersion: 3, quantity: 1 }] })
    saved = { start: body.start, end: body.end }
    return route.fulfill({ status: 201, json: { id: booking, version: 1, values: {} } })
  })
  let allowed: string[] = []
  await page.route('**/api/web/records/TaskBoard/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({ id: board, fields: ['resources', 'autoBooking'] })
    return route.fulfill({ json: resources(allowed) })
  })
  await page.goto('/crm/Task/record/' + task)
  await expect(page.locator('[data-card-title]').getByRole('textbox')).toHaveValue('Demo session')
  await expect(page.getByRole('tab', { name: 'Resources' })).toHaveCount(0)
  allowed = [resource]
  await page.reload()
  await page.getByRole('tab', { name: 'Resources' }).click()
  const section = page.getByRole('tabpanel', { name: 'Resources' })
  await expect(section).toContainText('Technician')
  await expect(page.locator('[data-placement=requestedPerformers]')).toHaveCount(1)
  await expect(section).toContainText('Places and equipment')
  expect(saved).toBeUndefined()
  await section.getByRole('button', { name: 'New booking' }).click()
  const form = page.getByRole('dialog', { name: 'New booking' })
  await expect(form).toContainText('Demo session')
  await expect(form.getByRole('combobox', { name: 'Task awaiting booking' })).toHaveCount(0)
  const sync = form.getByRole('switch', { name: 'Sync task assignee' })
  await expect(sync).not.toBeChecked()
  await sync.click()
  await expect(form.getByRole('combobox', { name: 'Performer' })).toContainText('Technician')
  await form.getByRole('textbox', { name: 'Booking name' }).fill('Sound check')
  await form.getByRole('button', { name: 'Check availability' }).click()
  await form.getByRole('button', { name: 'Reserve', exact: true }).click()
  await expect(section).toContainText('Sound check')
  await expect(section).toContainText('Units · 1')
  await expect(section.getByRole('button', { name: 'Edit or release' })).toBeVisible()
  await expect(section.getByRole('button', { name: 'New booking' })).toHaveCount(0)
  await section.getByRole('button', { name: 'Edit or release' }).click()
  const release = page.getByRole('dialog', { name: 'Booking details' })
  await expect(release.getByRole('button', { name: 'Edit booking' })).toBeVisible()
  await release.getByRole('button', { name: 'Release booking' }).click()
  await page.getByRole('dialog', { name: 'Release booking' }).getByRole('button', { name: 'Release booking' }).click()
  await expect(section.getByRole('button', { name: 'New booking' })).toBeEnabled()
  await expect(section).not.toContainText('Sound check')
  await expect(section).toContainText('Technician')
})

test('booking choices distinguish roles by folder and omit ongoing work', async ({ page }) => {
  await bookingCatalog(page)
  const project = 'ce9100b6-47f4-4d37-b6ee-000000000011'
  const mix = 'ce9100b6-47f4-4d37-b6ee-000000000012'
  const studio = 'ce9100b6-47f4-4d37-b6ee-000000000013'
  const projectRole = 'ce9100b6-47f4-4d37-b6ee-000000000014'
  const mixRole = 'ce9100b6-47f4-4d37-b6ee-000000000015'
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: resources([resource, mixRole]) }))
  const category = (id: string, name: string, requiresPresence: boolean) => ({
    id, version: 1, values: { name, kind: 'person', requiresPresence },
  })
  const profession = (id: string, sectionId: string, showInCalendar = true) => ({ ...row, id,
    values: { ...row.values, name: 'Alex', sectionId, showInCalendar },
    relationAccess: { ...row.relationAccess, section: { canOpen: true } },
  })
  await page.route('**/api/web/records/ResourceSection/query', route => route.fulfill({ json: { items: [
    category(project, 'Arranging', false), category(mix, 'Mixing', true), category(studio, 'Recording', true),
  ] } }))
  await page.route('**/api/web/records/PlanningResource/query', route => route.fulfill({ json: { items: [
    { ...row, id: task, bookingRestricted: true, values: { ...row.values, name: 'Forbidden role' } },
    profession(projectRole, project), profession(mixRole, mix, false), profession(resource, studio),
  ] } }))
  await page.route('**/api/web/planning/calendar', route => {
    expect(route.request().postDataJSON().resourceIds).toEqual([resource])
    return route.fulfill({ json: { items: [] } })
  })
  await page.route('**/api/web/planning/backlog', route => route.fulfill({ json: {
    items: [{ id: task, version: 5, ...placement, values: { boardId: board, name: 'Recording' } }],
  } }))
  await page.goto('/crm/PlanningResource')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  await page.getByRole('button', { name: 'New booking' }).click()
  const form = page.getByRole('dialog', { name: 'New booking' })
  await expect(form.getByRole('group', { name: 'Recording · Alex' })).toBeVisible()
  await expect(form.getByRole('group', { name: 'Mixing · Alex' })).toHaveCount(0)
  await form.getByRole('combobox', { name: 'Resources', exact: true }).click()
  const manual = page.getByRole('option', { name: 'Mixing · Alex' })
  await expect(manual).toBeVisible()
  await expect(page.getByRole('option', { name: /Arranging/ })).toHaveCount(0)
  await expect(page.getByRole('option', { name: /Forbidden role/ })).toHaveCount(0)
  await manual.click()
  if (await manual.isVisible()) await page.keyboard.press('Escape')
  await form.getByRole('combobox', { name: 'Task awaiting booking' }).click()
  await page.getByRole('option', { name: 'Recording', exact: true }).click()
  await form.getByRole('combobox', { name: 'Performer' }).click()
  await expect(page.getByRole('option', { name: 'Mixing · Alex' })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Recording · Alex' })).toBeVisible()
})

test('resource calendar finds a new interval and assigns the selected performer to a backlog task', async ({ page }) => {
  await bookingCatalog(page)
  let start: number | undefined
  let allowed = false
  let saved = false
  await page.route('**/api/web/planning/**', route => {
    const request = route.request()
    const body = request.postDataJSON()
    if (request.url().endsWith('/calendar')) return route.fulfill({ json: { items: [] } })
    if (request.url().endsWith('/backlog')) return route.fulfill({ json: { items: [{ id: task, version: 5, ...placement, values: { boardId: board, name: 'Draft',
      start: '2026-03-02T10:00:00Z', end: '2026-03-02T11:00:00Z' } }] } })
    if (request.url().endsWith('/availability')) {
      start ??= Date.parse(body.start) + 3600000
      expect(body.requirements).toEqual([{ resourceId: resource, quantity: 1 }])
      return route.fulfill({ json: [{ start: new Date(start).toISOString(), end: new Date(start + 3600000).toISOString() }] })
    }
    expect(request.url()).toContain('/create')
    expect(request.headers()['idempotency-key']).toBeTruthy()
    expect(body).toMatchObject({ name: 'Review', performerId: resource, taskId: task, taskVersion: 5,
      allocations: [{ resourceId: resource, resourceVersion: 3, quantity: 1 }] })
    expect(Date.parse(body.start)).toEqual(start)
    if (!allowed) return route.fulfill({ status: 403, json: {} })
    saved = true
    return route.fulfill({ status: 201, json: { id: booking, version: 1, values: {} } })
  })
  await page.goto('/crm/PlanningResource')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  await page.getByRole('button', { name: 'New booking' }).click()
  const form = page.getByRole('dialog')
  await form.getByRole('combobox', { name: 'Task awaiting booking' }).click()
  await page.getByRole('option', { name: 'Draft' }).click()
  await form.getByRole('combobox', { name: 'Performer' }).click()
  await page.getByRole('option', { name: 'Technician' }).click()
  await form.getByRole('textbox', { name: 'Booking name' }).fill('Review')
  const check = form.getByRole('button', { name: 'Check availability' })
  const submit = form.getByRole('button', { name: 'Reserve', exact: true })
  await check.click()
  await expect(form).toContainText('Available starts')
  await expect(form.getByRole('button', { name: 'Keep in backlog' })).toBeVisible()
  expect(start).toBe(Date.parse('2026-03-02T11:00:00Z'))
  await expect(submit).toBeDisabled()
  await form.getByRole('button', { name: /\d{4}/ }).click()
  await check.click()
  await submit.click()
  await expect(form).toContainText('You do not have permission for this booking operation.')
  await expect(form.getByRole('textbox', { name: 'Booking name' })).toHaveValue('Review')
  allowed = true
  await submit.click()
  await expect(form).toHaveCount(0)
  expect(saved).toBe(true)
})

test('resource calendar reloads the full booking, preserves the performer and edits the quantity before release', async ({ page }) => {
  await bookingCatalog(page)
  let version = 5
  let quantity = 1
  let released = false
  const today = await page.evaluate(() => new Date().setHours(10, 0, 0, 0))
  const dates = { start: new Date(today).toISOString(), end: new Date(today + 3600000).toISOString() }
  const current = () => ({ id: booking, version, bookingActions: ['update', 'delete'], values: { name: 'Session', taskId: task, performerId: resource, ...dates },
    relationAccess: { task: { canOpen: true }, performer: { canOpen: true } } })
  const occupancy = () => ({ id: slot, version, values: { name: 'Session', bookingId: booking, resourceId: resource, quantity, ...dates },
    relationAccess: { booking: { canOpen: true }, resource: { canOpen: true } } })
  await page.route('**/api/web/records/Booking/' + booking, route => route.fulfill({ json: current() }))
  await page.route('**/api/web/records/Task/' + task, route => route.fulfill({ json: { id: task, version: 8, ...placement, values: { boardId: board, name: 'Design' } } }))
  await page.route('**/api/web/records/Occupancy/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ op: 'has', field: 'booking', value: booking })
    return route.fulfill({ json: { items: [occupancy()] } })
  })
  await page.route('**/api/web/planning/**', route => {
    const request = route.request()
    if (request.url().endsWith('/backlog')) return route.fulfill({ json: { items: released ? [requestTask] : [] } })
    if (request.url().endsWith('/calendar')) return route.fulfill({ json: { items: released ? [] : [occupancy()] } })
    expect(request.headers()['idempotency-key']).toBeTruthy()
    if (request.url().endsWith('/change')) {
      expect(request.postDataJSON()).toEqual({ id: booking, version: 5, name: 'Session', ...dates, taskId: task, taskVersion: 8,
        performerId: resource, allocations: [{ resourceId: resource, resourceVersion: 3, quantity: 2 }] })
      version++
      quantity = 2
      return route.fulfill({ json: current() })
    }
    expect(request.url()).toContain('/release')
    expect(request.postDataJSON()).toEqual({ id: booking, version: 6, taskVersion: 8 })
    released = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/PlanningResource')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  await page.getByText('Session · 1', { exact: true }).click()
  await page.getByRole('button', { name: 'Edit booking' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit booking' })
  await expect(dialog.getByRole('combobox', { name: 'Performer' })).toContainText('Technician')
  await dialog.getByRole('textbox', { name: 'Units per resource' }).fill('2')
  await dialog.getByRole('button', { name: 'Save changes' }).click()
  await page.getByRole('button', { name: 'Calendar actions' }).click()
  await page.getByRole('menuitem', { name: 'Arrange bookings' }).click()
  const panel = page.getByRole('complementary', { name: 'Arrange bookings' })
  await page.getByText('Session · 2', { exact: true }).dragTo(panel, { steps: 16 })
  expect(released).toBe(false)
  await page.getByRole('dialog', { name: 'Release booking' }).getByRole('button', { name: 'Release booking' }).click()
  await expect(page.getByText('Booking released.')).toBeVisible()
  expect(released).toBe(true)
  await expect(panel.getByRole('button', { name: 'Demo session' })).toBeVisible()
})

test('timeline offers the next available time and keeps the draft to compare a later conflict', async ({ page }) => {
  const start = await page.evaluate(() => new Date().setHours(10, 0, 0, 0))
  const dates = { start: new Date(start).toISOString(), end: new Date(start + 3600000).toISOString() }
  const after = (minutes: number) => new Date(start + minutes * 60000).toISOString()
  const next = { start: after(90), end: after(150) }
  const room = 'ce9100b6-47f4-4d37-b6ee-000000000010'
  const roomSlot = 'ce9100b6-47f4-4d37-b6ee-000000000011'
  const window = { start: after(15), end: after(45) }
  const later = { start: after(105), end: after(135) }
  let version = 1
  const occupancy = { id: slot, version, values: { name: 'Session', bookingId: booking, resourceId: resource, quantity: 1, ...dates },
    relationAccess: { booking: { canOpen: true }, resource: { canOpen: true } } }
  const part = { ...occupancy, id: roomSlot, values: { ...occupancy.values, ...window, resourceId: room, quantity: 2 } }
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: resources([resource, room]) }))
  await page.route('**/api/web/records/Task/' + task, route => route.fulfill({ json: { ...requestTask, version,
    values: { ...requestTask.values, name: version === 1 ? 'Setup' : 'New task title' } } }))
  const roomURL = '**/api/web/records/PlanningResource/' + room + '*'
  await page.route(roomURL, route => route.fulfill({ json: { id: room, version,
    values: { name: version === 1 ? 'Studio' : 'New room name', capacity: 4, kind: 'place' } } }))
  await page.route('**/api/web/records/Booking/' + booking, route => route.fulfill({ json: { id: booking, version,
    relationAccess: { task: { canOpen: true } }, bookingActions: ['update'], values: { name: version === 1 ? 'Session' : 'Current session', taskId: task, performerId: null, ...dates } } }))
  await page.route('**/api/web/records/Occupancy/query', route => route.fulfill({ json: { items: [occupancy, part] } }))
  let changes = 0
  await page.route('**/api/web/planning/**', route => {
    const request = route.request()
    if (request.url().endsWith('/calendar')) return route.fulfill({ json: { items: [occupancy] } })
    if (request.url().endsWith('/availability')) {
      if (request.postDataJSON().start === window.start) {
        expect(request.postDataJSON()).toMatchObject({ bookingId: booking, bookingVersion: 1,
          requirements: [{ resourceId: room, quantity: 2 }], durationSeconds: 1800 })
        return route.fulfill({ json: [later] })
      }
      expect(request.postDataJSON()).toMatchObject({ bookingId: booking, bookingVersion: 1,
        requirements: [{ resourceId: resource, quantity: 1 }], durationSeconds: 3600 })
      return route.fulfill({ json: [{ start: dates.end, end: after(180) }] })
    }
    expect(request.url()).toContain('/change')
    expect(request.postDataJSON()).toMatchObject({ id: booking, version: 1, name: 'Draft session',
      ...changes ? next : dates, taskId: task, taskVersion: 1, allocations: [
        { resourceId: resource, resourceVersion: 3, quantity: 1 },
        { resourceId: room, resourceVersion: 1, quantity: 2, window: changes ? later : window },
      ] })
    if (++changes === 1) return route.fulfill({ status: 409, json: { error: 'booking_busy' } })
    version++
    return route.fulfill({ status: 409, json: { error: 'record_version_conflict' } })
  })
  const category = { id: shift, version: 1, values: { name: 'People', kind: 'person', requiresPresence: true } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['ResourceSection', 'PlanningResource', 'Task', 'Booking', 'Occupancy'].map(object => ({ object, actions, navigation: true })),
  } }))
  await page.route('**/api/web/records/ResourceSection/schema', route => route.fulfill({ json: descriptor('ResourceSection', ['name', 'kind']) }))
  await page.route('**/api/web/records/ResourceSection/views', route => route.fulfill({ json: views }))
  await page.route('**/api/web/records/ResourceSection/query', route => route.fulfill({ json: { items: [category] } }))
  await page.route('**/api/web/records/PlanningResource/query', route => route.fulfill({ json: { items: [
    { ...row, values: { ...row.values, sectionId: shift }, relationAccess: { section: { canOpen: true } } },
  ] } }))
  await page.goto('/crm/ResourceSection/category/' + shift)
  await page.getByRole('tab', { name: 'Timeline', exact: true }).click()
  await page.getByRole('button', { name: /Session · People · Technician/ }).click()
  await expect(page.getByRole('dialog', { name: 'Booking details' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Release booking' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Edit booking' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit booking' })
  const name = dialog.getByRole('textbox', { name: 'Booking name' })
  await name.fill('Draft session')
  const save = dialog.getByRole('button', { name: 'Save changes' })
  await save.click()
  await expect(dialog).toContainText('The selected resources are busy.')
  await expect(name).toHaveValue('Draft session')
  await dialog.getByRole('group', { name: /Available starts/ }).getByRole('button').first().click()
  await save.click()
  const refresh = dialog.getByRole('button', { name: 'Refresh' })
  const unavailable = (route: import('@playwright/test').Route) =>
    route.fulfill({ status: 503, json: { error: 'unavailable' } })
  await page.route(roomURL, unavailable)
  await refresh.click()
  await expect(dialog).toContainText('Could not load current resource details.')
  await expect(dialog).toContainText('Units · 2')
  await expect(name).toHaveValue('Draft session')
  await page.unroute(roomURL, unavailable)
  await refresh.click()
  await expect(dialog).toContainText('Current session')
  await expect(dialog).toContainText('New task title')
  await expect(dialog).toContainText('New room name')
  await expect(dialog).toContainText('Version 1 → 2')
  await expect(dialog).toContainText('Capacity · 4')
  await expect(dialog).not.toContainText('Could not load current resource details.')
  await expect(name).toHaveValue('Draft session')
  await expect(save).toBeDisabled()
  expect(changes).toBe(2)
})

test('dragging a task from the booking backlog proposes the chosen slot without changing the requested dates until confirmed', async ({ page }) => {
  await bookingCatalog(page)
  await page.clock.setFixedTime(new Date('2026-06-02T09:00:00Z'))
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { calendarTiming: [15, 45] } },
    personal: { revision: 1, values: { timeZone: 'Europe/Moscow' } }, canManage: false,
  } }))
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: resources([resource, shift]) }))
  await page.route('**/api/web/records/PlanningResource/query', route => route.fulfill({ json: { items: [
    row, { ...row, id: slot, values: { ...row.values, name: 'Off board', showInCalendar: false } },
    { ...row, id: shift, bookingRestricted: true, values: { ...row.values, name: 'Restricted' } },
  ] } }))
  const wanted = { ...requestTask, values: { ...requestTask.values, start: '2026-06-03T13:15:00Z', end: '2026-06-03T14:45:00Z' } }
  let saved = false
  await page.route('**/api/web/planning/**', route => {
    const request = route.request()
    const body = request.postDataJSON()
    if (request.url().endsWith('/calendar')) return route.fulfill({ json: { items: [] } })
    if (request.url().endsWith('/backlog')) return route.fulfill({ json: { items: saved ? [] : [wanted] } })
    if (request.url().endsWith('/availability')) {
      expect(body).toMatchObject({ start: '2026-06-02T07:00:00.000Z', durationSeconds: 2700, requirements: [{ resourceId: resource, quantity: 1 }] })
      return route.fulfill({ json: [{ start: body.start, end: body.end }] })
    }
    expect(request.url()).toContain('/reservations/create')
    expect(body).toMatchObject({ taskId: task, taskVersion: 5, name: 'Practice', start: '2026-06-02T07:00:00.000Z',
      end: '2026-06-02T07:45:00.000Z', allocations: [{ resourceId: resource, resourceVersion: 3, quantity: 1 }] })
    saved = true
    return route.fulfill({ status: 201, json: { id: booking, version: 1, values: {} } })
  })
  await page.goto('/crm/PlanningResource')
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click()
  await page.getByRole('button', { name: 'Calendar actions' }).click()
  await page.getByRole('menuitem', { name: 'Arrange bookings' }).click()
  const queue = page.getByRole('complementary', { name: 'Arrange bookings' })
  const card = queue.getByRole('button', { name: 'Demo session' })
  await expect(card).toBeVisible()
  const drop = async () => {
    const lane = page.locator('.crm-calendar [data-time="10:00:00"]').last()
    await lane.scrollIntoViewIfNeeded()
    const source = (await card.boundingBox())!
    const target = (await lane.boundingBox())!
    // Scheduler measures the slot behind the resource column hit surface.
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
    await page.mouse.down()
    await page.mouse.move(target.x + target.width / 2, target.y + 2, { steps: 16 })
    await page.mouse.up()
  }
  await drop()
  const form = page.getByRole('dialog', { name: 'New booking' })
  await expect(form.getByRole('group', { name: 'Technician' })).toBeVisible()
  await expect(form).toBeFocused()
  await page.keyboard.press('Tab')
  const name = form.getByRole('textbox', { name: 'Booking name' })
  await expect(name).toBeFocused()
  const help = page.getByRole('tooltip').filter({ hasText: 'People who can see this booking' })
  await expect(help).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(help).toBeHidden()
  await expect(name).toBeFocused()
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(card).toBeVisible()
  await expect(card).toBeVisible()
  expect(saved).toBe(false)
  await page.setViewportSize({ width: 390, height: 720 })
  await card.press('Enter')
  await expect(form.getByRole('group', { name: 'Technician' })).toBeVisible()
  await expect(form).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(form).toHaveCount(0)
  await page.setViewportSize({ width: 1280, height: 720 })
  await drop()
  await form.getByRole('combobox', { name: 'Resources', exact: true }).click()
  await expect(page.getByRole('option', { name: 'Technician' })).toBeVisible()
  await expect(page.getByRole('option', { name: /Off board|Restricted/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await form.getByRole('textbox', { name: 'Booking name' }).fill('Practice')
  await form.getByRole('button', { name: 'Check availability' }).click()
  const reserve = form.getByRole('button', { name: 'Reserve', exact: true })
  await expect(reserve).toBeEnabled()
  expect(saved).toBe(false)
  await reserve.click()
  await expect(form).toHaveCount(0)
  await expect(queue).toContainText('No tasks awaiting booking')
  expect(saved).toBe(true)
})

test('global calendar opens the independent booking backlog and returns to the selected week', async ({ page, iam }) => {
  iam.preferences = { mode: 'dark', locale: 'en' }
  await bookingCatalog(page)
  const schema = descriptor('Task', ['name', 'start', 'end'])
  for (const key of ['start', 'end']) {
    schema.fields[key].type = 'datetime'
    schema.fields[key].attributes[0].kind = 'datetime'
  }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: schema }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  const wanted = { ...requestTask, values: { ...requestTask.values, start: '2026-06-03T13:15:00Z', end: '2026-06-03T14:45:00Z' } }
  let attempts = 0
  await page.route('**/api/web/planning/**', route => {
    const request = route.request()
    const body = request.postDataJSON()
    if (request.url().endsWith('/calendar')) return route.fulfill({ json: { items: [] } })
    if (request.url().endsWith('/backlog')) {
      expect(body).toEqual({ limit: 200 })
      return route.fulfill({ json: { items: attempts === 2 ? [] : [wanted] } })
    }
    if (request.url().endsWith('/availability')) {
      expect(Date.parse(body.start)).toEqual(Date.parse(wanted.values.start))
      return route.fulfill({ json: [{ start: body.start, end: body.end }] })
    }
    expect(request.url()).toContain('/reservations/create')
    expect(body).toMatchObject({ taskId: task, taskVersion: 5 })
    if (++attempts === 1) return route.fulfill({ status: 409, json: {} })
    return route.fulfill({ status: 201, json: { id: booking, version: 1, values: {} } })
  })
  await page.goto('/crm/calendar')
  const calendar = page.getByRole('region', { name: 'Calendar', exact: true })
  const period = calendar.getByRole('combobox', { name: 'Calendar range' })
  await period.click()
  await page.getByRole('option', { name: 'Week', exact: true }).click()
  await calendar.getByRole('button', { name: 'Next week' }).click()
  const heading = calendar.getByRole('heading', { level: 2 })
  const week = await heading.innerText()
  const menu = page.locator('[data-shell=menu]')
  const inbox = menu.getByRole('checkbox', { name: 'Inbox' })
  await inbox.click()
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [] } }))
  const search = menu.getByRole('combobox', { name: 'Global search' })
  await search.fill('Inb')
  await search.press('Escape')
  const command = page.getByRole('button', { name: 'Calendar actions' })
  await expect(command).toBeVisible()
  await command.click()
  await page.getByRole('menuitem', { name: 'Arrange events' }).click()
  const queue = page.getByRole('complementary', { name: 'Arrange events' })
  const card = queue.getByRole('button', { name: 'Demo session' })
  const form = page.getByRole('dialog', { name: 'New booking' })
  await card.click()
  await form.getByRole('button', { name: 'Cancel' }).click()
  for (const conflict of [true, false]) {
    await card.click()
    await form.getByRole('textbox', { name: 'Booking name' }).fill('Practice')
    await form.getByRole('button', { name: 'Check availability' }).click()
    await form.getByRole('button', { name: 'Reserve', exact: true }).click()
    if (conflict) {
      await expect(form).toContainText('The schedule changed')
      await form.getByRole('button', { name: 'Cancel' }).click()
    }
  }
  await expect(queue).toContainText('No tasks awaiting booking')
  await expect(calendar).toBeVisible()
  await queue.getByRole('button', { name: 'Close' }).click()
  await expect(queue).toHaveCount(0)
  await expect(search).toHaveValue('Inb')
  await expect(inbox).not.toBeChecked()
  await expect(heading).toHaveText(week)
  await expect(period).toHaveText('Week', { useInnerText: true })
})
