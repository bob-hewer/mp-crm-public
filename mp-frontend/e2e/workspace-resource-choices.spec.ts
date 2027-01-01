import { routeLive } from './live-route'
import { expect, test } from './iam'

test.use({ locale: 'en-US' })

test('task picker distinguishes roles of one performer and keeps the selected role after a live update', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const task = 'ce9100b6-47f4-4d37-b6ee-000000000001'
  const arranger = 'ce9100b6-47f4-4d37-b6ee-000000000002'
  const engineer = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  const room = 'ce9100b6-47f4-4d37-b6ee-000000000004'
  const board = 'ce9100b6-47f4-4d37-b6ee-000000000005'
  const sections = ['Arranger', 'Engineer', 'Rehearsal rooms'].map((name, i) => ({
    id: 'ce9100b6-47f4-4d37-b6ee-00000000001' + i, version: 1, values: { name },
  }))
  const rows = [arranger, engineer, room].map((id, i) => ({
    id, version: 3, values: { name: i === 2 ? 'Studio' : 'Vasya', kind: i === 2 ? 'place' : 'person',
      sectionId: sections[i].id }, relationAccess: { section: { canOpen: true } },
  }))
  const actions = ['read', 'update', 'relate']
  const schema = { revision: 'r', maxHops: 2, titleField: 'name' }
  const name = { type: 'short_text', create: true, update: true, multiple: false,
    attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] }
  const many = (key: string) => ({ type: 'relation_many', relation: 'many', multiple: true, create: true, update: true,
    targets: ['PlanningResource'], attributes: [
      { key: key + 'Ids', role: 'id', kind: 'json', sortable: false },
      { key: key + 'Names', role: 'name', kind: 'json', sortable: false },
    ] })
  let version = 1
  const snapshot = () => ({ id: task, version, relationAccess: { board: { canOpen: true } }, values: { boardId: board, name: 'Session', requestedResources: [],
    requestedPerformers: version === 1 ? [] : [{ name: 'Vasya', id: engineer, canOpen: true }] } })
  const subscriptions = new Set<() => void>()
  let categoryReads = 0
  let projections = 0
  const searches: string[] = []
  await routeLive(page, ws => {
    let selection = 0
    let cursor = 0
    const send = () => ws.send(JSON.stringify({ type: cursor ? 'update' : 'ready', selection, cursor: ++cursor,
      page: { items: [snapshot()], order: [task], total: 1, nextCursor: '' } }))
    ws.onMessage(message => {
      if (!('query' in JSON.parse(String(message)))) return
      selection++
      subscriptions.add(send)
      send()
    })
    ws.onClose(() => subscriptions.delete(send))
  })
  await page.route('**/api/web/planning/assignments', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/tasks/contexts', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/presentation/analytics', route => {
    const data = route.request().postDataJSON()
    expect(data).toMatchObject({ object: 'PlanningResource', kind: 'records',
      membersOf: { object: 'Task', id: task, field: 'requestedPerformers', version: 2 } })
    projections++
    return route.fulfill({ json: { scope: { revision: 'r', acl: 1, cursor: 1, objects: ['Task', 'PlanningResource'] },
      records: { items: [rows[1]] } } })
  })
  await page.route(/\/api\/web\/records(\/.*)?$/, route => {
    const request = route.request()
    const send = (json: object) => route.fulfill({ json })
    switch (new URL(request.url()).pathname.slice('/api/web/records'.length)) {
      case '': return send({ revision: 'r', items: ['Task', 'PlanningResource', 'ResourceSection', 'Booking', 'Occupancy'].map(object => ({
        object, actions: object === 'Task' ? actions : ['read'], navigation: object === 'Task',
      })) })
      case '/TaskBoard/query': return send({ items: [{ id: board, version: 1, values: {
        resources: rows.map(row => ({ id: row.id, canOpen: true })), autoBooking: false,
      } }] })
      case '/Task/schema': return send({ ...schema, object: 'Task', fields: { name,
        requestedPerformers: many('requestedPerformers'), requestedResources: many('requestedResources') } })
      case '/Task/views': return send({ items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false })
      case '/Task/capabilities': return send({ revision: 'r', items: [{ id: task, version, actions }] })
      case '/Task/layouts/compact': case '/Task/' + task + '/pipeline': return route.fulfill({ status: 404 })
      case '/Task/' + task + '/relations/requestedPerformers/delta':
        expect(request.postDataJSON()).toEqual({ version: 1, add: [{ object: 'PlanningResource', id: engineer }], remove: [] })
        version++
        subscriptions.forEach(send => send())
        return send(snapshot())
      case '/ResourceSection/query':
        categoryReads++
        return send({ items: sections })
      case '/PlanningResource/schema': return send({ ...schema, object: 'PlanningResource', fields: {
        name, kind: { ...name, type: 'enum' }, section: { ...name, type: 'relation', targets: ['ResourceSection'], relation: 'one' },
      } })
      case '/PlanningResource/query': {
        const body = request.postDataJSON()
        expect(body).toMatchObject({ source: { object: 'Task', id: task }, fields: ['name', 'kind', 'section'] })
        expect(['requestedPerformers', 'requestedResources']).toContain(body.candidateField)
        if (body.search) searches.push(body.search)
        return send({ items: rows })
      }
      default: return route.fallback()
    }
  })
  await page.goto('/crm/Task/record/' + task)
  await page.getByRole('tab', { name: 'Resources', exact: true }).click()
  const panel = page.getByRole('tabpanel', { name: 'Resources' })
  const people = panel.getByRole('combobox', { name: 'Performer roles' })
  await people.click()
  await people.fill('Vasy')
  await expect(page.getByRole('option', { name: 'Arranger · Vasya' })).toBeVisible()
  await expect(page.getByRole('option', { name: /Studio/ })).toHaveCount(0)
  await page.getByRole('option', { name: 'Engineer · Vasya' }).click()
  await panel.getByRole('combobox', { name: 'Places and equipment' }).click()
  await expect.poll(() => version).toBe(2)
  await expect.poll(() => projections).toBe(1)
  await expect(panel.getByText('Engineer · Vasya', { exact: true })).toBeVisible()
  expect(searches).toContain('Vasy')
  await expect(page.getByRole('option', { name: 'Rehearsal rooms · Studio' })).toBeVisible()
  await expect(page.getByRole('option', { name: /Vasya/ })).toHaveCount(0)
  expect(categoryReads).toBe(1)
  expect(projections).toBe(1)
})
