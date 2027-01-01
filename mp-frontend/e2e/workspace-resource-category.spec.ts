import { routeLive } from './live-route'
import { expect, test } from './iam'
import { expectListFit } from './workspace-fixture'

const actions = ['read', 'update', 'create', 'relate', 'delete']
const views = { items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false }
const descriptor = (object: string, keys: string[]) => ({ object, revision: 'r', maxHops: 2, titleField: 'name',
  fields: Object.fromEntries(keys.map(key => [key, {
    type: key === 'kind' ? 'enum' : ['name', 'timeZone'].includes(key) ? 'short_text' : 'integer',
    multiple: false, create: true, update: true,
    settings: key === 'kind' ? { options: ['person', 'place', 'equipment'] } : {},
    attributes: [{ key, kind: 'text', role: 'value', sortable: true, operators: ['eq'] }],
  }])) })

test('resource section cards create a person category and edit work mode without changing its type', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  const id = 'ce9100b6-47f4-4d37-b6ee-000000000007'
  const schema = descriptor('ResourceSection', ['name', 'kind'])
  const fields = { ...schema.fields, requiresPresence: {
    type: 'boolean', multiple: false, create: true, update: true,
    settings: { displayMode: 'select', nullable: true },
    attributes: [{ key: 'requiresPresence', kind: 'boolean', role: 'value', sortable: true }],
  } }
  let revision = 1
  const values = { name: '', kind: null as string | null, requiresPresence: null as boolean | null }
  const draft = () => ({ id, revision, values, ruleStates: { requiresPresence: { visible: values.kind === 'person' } } })
  let version = 0
  const menuVersions = new Set<number>()
  let release!: () => void
  const refreshing = new Promise<void>(resolve => { release = resolve })
  const record = () => ({ id, version, values, ruleStates: draft().ruleStates })
  const updates = new Set<() => void>()
  await routeLive(page, ws => {
    let cursor = 0
    let selection = 0
    const emit = () => {
      const items = version ? [record()] : []
      ws.send(JSON.stringify({ type: cursor ? 'update' : 'ready', selection, cursor: ++cursor,
        page: { items, order: items.map(r => r.id), total: items.length, nextCursor: '' } }))
    }
    ws.onMessage(message => {
      if ('field' in JSON.parse(String(message))) return
      selection++
      updates.add(emit)
      emit()
    })
    ws.onClose(() => updates.delete(emit))
  })
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const req = route.request()
    const reply = (json: object, status = 200) => route.fulfill({ json, status })
    switch (req.method() + ' ' + new URL(req.url()).pathname.slice('/api/web/records'.length)) {
      case 'GET ': return reply({ revision: 'r', items: ['ResourceSection', 'PlanningResource'].map(object => ({
        object, actions, navigation: true,
      })) })
      case 'GET /ResourceSection/schema': return reply({ ...schema, fields })
      case 'POST /ResourceSection/query':
        menuVersions.add(version)
        if (version === 2) {
          await refreshing
          return reply({ items: [record(), { id: other, version: 1, values: { name: 'Another category' } }] })
        }
        return reply({ items: version ? [record()] : [] })
      case 'GET /ResourceSection/views': return reply(views)
      case 'GET /ResourceSection/layouts/create': case 'GET /ResourceSection/layouts/compact':
      case 'GET /ResourceSection/' + id + '/pipeline': return route.fulfill({ status: 404 })
      case 'POST /ResourceSection/capabilities': return reply({ revision: 'r', items: version ? [{ id, version, actions }] : [] })
      case 'POST /ResourceSection/drafts': return reply(draft(), 201)
      case 'GET /ResourceSection/drafts/' + id: return reply(draft())
      case 'PATCH /ResourceSection/drafts/' + id:
        expect(req.postDataJSON().revision).toBe(revision)
        if (revision === 1) expect(req.postDataJSON().values).toEqual({ kind: 'person' })
        revision++
        Object.assign(values, req.postDataJSON().values)
        return reply(draft())
      case 'POST /ResourceSection/drafts/' + id + '/save':
        expect(req.postDataJSON()).toEqual({ revision })
        expect(values).toEqual({ name: 'Editors', kind: 'person', requiresPresence: false })
        version++
        updates.forEach(emit => emit())
        return reply(record(), 201)
      case 'PATCH /ResourceSection/' + id:
        expect(req.postDataJSON()).toEqual({ version: 1, values: { requiresPresence: true } })
        values.requiresPresence = true
        version++
        updates.forEach(emit => emit())
        return reply(record())
      default: return route.fallback()
    }
  })
  await page.goto('/crm/ResourceSection')
  await page.getByRole('button', { name: 'New record' }).click()
  const card = page.getByRole('dialog', { name: 'Record' }).or(page.getByRole('region', { name: 'Record' }))
  const title = card.locator('[data-card-title]').getByRole('textbox')
  await title.fill('Editors')
  const mode = card.getByRole('combobox', { name: 'Work mode' })
  await expect(mode).toHaveCount(0)
  await card.getByRole('combobox', { name: 'Resource type' }).click()
  await page.getByRole('option', { name: 'Person' }).click()
  await expect(mode).toHaveText('Both modes')
  await mode.click()
  await page.getByRole('option', { name: /Long-running work/ }).click()
  await card.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page).toHaveURL(new RegExp('/ResourceSection/record/' + id))
  await expect.poll(() => menuVersions.has(1)).toBe(true)
  await expect(card.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
  await expect(mode).toHaveText(/Long-running work/)
  await mode.click()
  await page.getByRole('option', { name: 'Presence required' }).click()
  await mode.press('Tab')
  await expect.poll(() => version).toBe(2)
  await expect.poll(() => menuVersions.has(2)).toBe(true)
  await expect(mode).toHaveText('Presence required')
  try { await title.fill('Still typing') } finally { release() }
  await expect(page.getByRole('button', { name: 'Another category' })).toBeVisible()
  await expect(title).toBeFocused()
  await expect(title).toHaveValue('Still typing')
})

const category = 'ce9100b6-47f4-4d37-b6ee-000000000008'
const other = 'ce9100b6-47f4-4d37-b6ee-000000000009'
const member = 'ce9100b6-47f4-4d37-b6ee-000000000010'

for (const wip of [false, true]) test('category list, timeline and calendar stay scoped to ' +
  (wip ? 'ongoing task roles' : 'bookable places'), async ({ page, iam }) => {
  iam.state = 'authenticated'
  const kind = wip ? 'person' : 'place'
  const folder = { id: category, version: 1, values: { name: 'Selected', kind, requiresPresence: wip ? false : null, wipLimit: 1 } }
  const resource = (id: string, name: string, sectionId: string) => ({
    id, version: 1, values: { sectionId, name, kind, capacity: 1, taskWipLimit: 2 },
    relationAccess: { section: { canOpen: true } },
  })
  const objects = ['ResourceSection', 'PlanningResource', 'Task', ...(wip ? [] : ['Booking', 'Occupancy'])]
  const requests: string[] = []
  let failSecondPage = true
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const req = route.request()
    const reply = (json: object) => route.fulfill({ json })
    const path = new URL(req.url()).pathname.slice('/api/web/records'.length)
    if (path.endsWith('/schema')) return reply(descriptor(path.split('/')[1], ['name', 'kind']))
    switch (path) {
      case '': return reply({ revision: 'r', items: objects.map(object => ({ object, actions, navigation: true })) })
      case '/ResourceSection/views': return reply(views)
      case '/ResourceSection/query': return reply({ items: [folder] })
      case '/PlanningResource/query': {
        expect(req.postDataJSON().filter).toEqual({ op: 'has', field: 'section', value: category })
        if (req.postDataJSON().cursor === 'second' && failSecondPage) {
          return route.fulfill({ status: 503, json: { error: 'unavailable' } })
        }
        if (req.postDataJSON().cursor) return reply({ items: [resource(other, 'Second', category)] })
        return reply({ items: [resource(member, 'First', category), resource(other, 'Foreign', other)], nextCursor: 'second' })
      }
      case '/Task/query': {
        expect(wip).toBe(true)
        const filter = req.postDataJSON().filter
        expect(filter.args).toContainEqual({ op: 'or', args: [{ op: 'has', field: 'requestedPerformers', value: member }] })
        requests.push('tasks')
        return reply({ items: [{ id: other, version: 2, values: {
          name: 'Mixing', requestedPerformers: [{ id: member, canOpen: true }],
          start: new Date().toISOString(), end: new Date(Date.now() + 1800000).toISOString(),
        } }] })
      }
      default: return route.fallback()
    }
  })
  await page.route('**/api/web/planning/calendar', route => {
    expect(wip).toBe(false)
    expect(route.request().postDataJSON().resourceIds).toEqual([member])
    requests.push('bookings')
    return route.fulfill({ json: { items: [] } })
  })
  await page.goto('/crm/ResourceSection/category/' + category)
  const first = page.getByRole('button', { name: 'First', exact: true })
  await expect(first).toBeVisible()
  await expect(page.getByText(wip ? 'Tasks in progress limit (WIP) · 1' : 'Concurrent bookings · 1')).toBeVisible()
  await expect(page.getByText('Foreign')).toHaveCount(0)
  await page.getByRole('button', { name: 'Next resources' }).click()
  const failure = page.getByRole('tabpanel').locator('[data-view-error=failed]')
  await expect(failure).toBeInViewport()
  await expect(page.getByRole('button', { name: 'Previous resources' })).toBeEnabled()
  failSecondPage = false
  await failure.getByRole('button', { name: 'Refresh' }).click()
  await expect(page.getByRole('button', { name: 'Second', exact: true })).toBeVisible()
  await expect(failure).toHaveCount(0)
  await page.getByRole('button', { name: 'Previous resources' }).click()
  await expect(first).toBeVisible()
  await page.setViewportSize({ width: 1650, height: 900 })
  await expectListFit(page.locator('[data-shell=views]'), page.getByRole('listitem').filter({ has: first }))
  for (const name of ['Timeline', 'Calendar']) {
    const count = requests.length
    await page.getByRole('tab', { name, exact: true }).click()
    await expect.poll(() => requests.length).toBeGreaterThan(count)
    const calendar = page.getByRole('tabpanel').locator('.crm-calendar')
    await expect(calendar).toBeVisible()
    expect((await calendar.boundingBox())!.width).toBeGreaterThan(960)
    await expect(page.getByText('Foreign')).toHaveCount(0)
    if (wip) await expect(page.getByText('Mixing', { exact: true }).first()).toBeVisible()
  }
  expect([...new Set(requests)]).toEqual([wip ? 'tasks' : 'bookings'])
  await page.getByRole('tab', { name: 'List', exact: true }).click()
  await expect(first).toBeVisible()
})

test('creating a resource in a category preselects the type and the category without a personal override', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const section = { id: category, version: 1, values: { name: 'Studio rooms', kind: 'place', wipLimit: 3 } }
  const schema = descriptor('PlanningResource', ['name', 'kind', 'timeZone', 'capacity', 'wipLimit'])
  const fields = { ...schema.fields, section: { type: 'relation', relation: 'one', targets: ['ResourceSection'],
    create: true, update: true, multiple: false, attributes: [
      { key: 'sectionId', role: 'id', kind: 'uuid', sortable: false },
      { key: 'sectionName', role: 'name', kind: 'text', sortable: false },
    ] } }
  let revision = 1
  let saved = false
  const patch: Record<string, unknown> = {}
  const record = () => ({ id: member, version: 1, values: { ...patch, sectionName: section.values.name },
    relationAccess: { section: { canOpen: true } } })
  await routeLive(page, ws => ws.onMessage(() => {
    const items = saved ? [record()] : []
    ws.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1,
      page: { items, order: items.map(r => r.id), total: items.length } }))
  }))
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const req = route.request()
    const reply = (json: object) => route.fulfill({ json })
    switch (req.method() + ' ' + new URL(req.url()).pathname.slice('/api/web/records'.length)) {
      case 'GET ': return reply({ revision: 'r', items: ['ResourceSection', 'PlanningResource'].map(object =>
        ({ object, actions, navigation: true })) })
      case 'GET /PlanningResource/schema': return reply({ ...schema, fields })
      case 'POST /ResourceSection/query': return reply({ items: [section] })
      case 'GET /PlanningResource/views': return reply(views)
      case 'GET /PlanningResource/layouts/compact': case 'GET /PlanningResource/layouts/create': return route.fulfill({ status: 404 })
      case 'POST /PlanningResource/query': return reply({ items: saved ? [record()] : [] })
      case 'POST /PlanningResource/capabilities': return reply({ revision: 'r', items: [{ id: member, version: 1, actions }] })
      case 'GET /PlanningResource/' + member + '/pipeline': return route.fulfill({ status: 404 })
      case 'POST /PlanningResource/drafts': return reply({ id: member, revision: 1, values: {} })
      case 'PATCH /PlanningResource/drafts/' + member:
        expect(req.postDataJSON().revision).toBe(revision)
        Object.assign(patch, req.postDataJSON().values)
        return reply({ id: member, revision: ++revision, values: patch })
      case 'GET /PlanningResource/drafts/' + member:
        return reply({ id: member, revision, values: record().values })
      case 'POST /PlanningResource/drafts/' + member + '/save':
        expect(req.postDataJSON()).toEqual({ revision })
        expect(patch).toMatchObject({ name: 'Studio A', sectionId: category, kind: 'place', capacity: 1 })
        expect(patch).not.toHaveProperty('wipLimit')
        saved = true
        return reply(record())
      default: return route.fallback()
    }
  })
  await page.goto('/crm/ResourceSection/category/' + category)
  await page.getByRole('button', { name: 'New resource', exact: true }).click()
  await expect(page).toHaveURL('/crm/PlanningResource/draft/' + member)
  await expect(page.getByRole('combobox', { name: 'Resource type' })).toHaveText('Place')
  expect(patch).toMatchObject({ sectionId: category, kind: 'place', capacity: 1 })
  expect(patch).not.toHaveProperty('wipLimit')
  await page.locator('[data-card-title]').getByRole('textbox').fill('Studio A')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page).toHaveURL('/crm/PlanningResource/record/' + member)
  await expect(page.getByRole('region', { name: 'Record', exact: true })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('button', { name: 'Studio A', exact: true })).toBeVisible()
  await expect(page.getByText('Concurrent bookings · 3')).toBeVisible()
})
