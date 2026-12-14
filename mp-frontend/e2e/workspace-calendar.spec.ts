import { expect, test } from './iam'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const resource = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const actions = ['read', 'update']
const scope = { revision: 'r', acl: 1, cursor: 1, objects: ['Task'] }
const schema = {
  revision: 'r', maxHops: 2, object: 'Task', titleField: 'name',
  fields: Object.fromEntries(['name', 'start', 'end'].map(key => [key, {
    type: key === 'name' ? 'short_text' : 'datetime', multiple: false, create: true, update: true,
    attributes: [{ key, role: 'value', kind: key === 'name' ? 'text' : 'datetime', sortable: true,
      operators: ['eq', 'gt', 'lt', 'gte', 'isNull'] }],
  }])),
}
test.beforeEach(async ({ iam, page }) => {
  iam.state = 'authenticated'
  await page.routeWebSocket('**/api/web/live', ws => ws.onMessage(data => {
    if (!JSON.parse(String(data)).query) return ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))
    ws.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1, page: { items: [], order: [], total: 0, nextCursor: '' } }))
  }))
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const path = new URL(route.request().url()).pathname.slice('/api/web/records'.length)
    const send = (json: object) => route.fulfill({ json })
    switch (path) {
      case '': return send({ revision: 'r', items: [{ object: 'Task', navigation: true, label: 'Tasks', actions }] })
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
  await page.getByRole('button', { name: 'Calendar', exact: true }).click({ timeout: 8000 })
  await expect(page.getByText('Session', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Load more events' }).click()
  await expect(page.getByText('Continuation', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Next month' }).click()
  await expect.poll(() => calls.at(-1)?.from).not.toBe(calls[0].from)
  await expect(page.getByText('Continuation', { exact: true })).toHaveCount(0)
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
  await page.getByRole('button', { name: 'Calendar', exact: true }).click({ timeout: 8000 })
  await page.getByRole('button', { name: 'Planning', exact: true }).click()
  await page.getByRole('button', { name: 'New booking' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Booking name' }).fill('Concert')
  await dialog.getByRole('button', { name: 'Check availability' }).click()
  await dialog.getByRole('button', { name: 'Reserve', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(booking).toMatchObject({ name: 'Concert', allocations: [{ resourceId: resource, resourceVersion: 7, quantity: 1 }] })
})
