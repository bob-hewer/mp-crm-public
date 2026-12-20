import { expect, test } from './iam'

const task = 'ede08886-c59e-434d-bf36-30bf12e06c07'
const list = '95e91ce9-57c4-4858-8ff6-a30d92759293'
const person = '70856c2e-d298-4a59-9ef7-04ca5f558b96'
const resource = '2b69934a-41f0-40b6-bf5d-03c16bf689af'
const role = '8d96cd7a-b66f-4514-8005-86ff85a37815'
const section = '1c2460cc-9569-4083-8275-963c837af48f'
const occupancy = '532c08b3-daa4-4649-8ffd-5923d309b543'
const actions = ['read', 'update', 'relate', 'assign']
const fields = Object.fromEntries(['name', 'start', 'end'].map(key => {
  const type = key === 'name' ? 'short_text' : 'datetime'
  return [key, { type, multiple: false, create: true, update: true,
    attributes: [{ key, role: 'value', kind: type, sortable: true }] }]
}))

test('Gantt previews a real list move, applies the approved versions once and shows fixed occupancies beside the task', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.setViewportSize({ width: 1500, height: 980 })
  const noon = await page.evaluate(() => new Date().setHours(12, 0, 0, 0))
  const at = (hours: number) => new Date(noon + hours * 3600000).toISOString()
  const values = { name: 'Design review', start: at(-2), end: at(1), assigneeId: person, assigneeName: 'Anna',
    parentTaskId: null, predecessors: [], requestedPerformers: [{ id: role, canOpen: true }] }
  const row = { id: task, version: 3, values, relationAccess: { assignee: { canOpen: true } } }
  const moved = { start: at(-1), end: at(2) }
  const expected = { changes: [{ id: task, version: 3, values: moved }] }
  let previews = 0
  let applyKey: string | undefined
  await page.route(/\/api\/web\/(records|tasks|planning)(\/|$)/, async route => {
    const request = route.request()
    const send = (json: object) => route.fulfill({ json })
    const key = request.headers()['idempotency-key']
    if (request.method() !== 'GET') expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    switch (request.method() + ' ' + new URL(request.url()).pathname.slice('/api/web/'.length)) {
      case 'GET records':
        return send({ revision: 'r', items: ['Task', 'TaskList', 'PlanningResource', 'ResourceSection', 'Booking', 'Occupancy'].map(object =>
          ({ object, actions: object === 'Task' ? actions : ['read'], navigation: object === 'Task' })) })
      case 'GET records/Task/schema':
        return send({ object: 'Task', revision: 'r', maxHops: 2, fields,
          views: { calendarEnabled: true, scheduleStartField: 'start', scheduleEndField: 'end' } })
      case 'POST records/TaskList/query':
        return send({ items: [{ id: list, version: 1, values: { name: 'Production' } }] })
      case 'POST records/Task/capabilities':
        return send({ revision: 'r', items: [{ id: task, version: row.version, actions }] })
      case 'POST tasks/query': {
        const query = request.postDataJSON()
        expect(query).toMatchObject({ scope: 'list', id: list })
        if (!query.fields.includes('start')) {
          expect(query).toMatchObject({ fields: ['name'], offset: 0 })
          expect(query.includeTotal).toBeUndefined()
          return send({ items: [{ ...row, values: { name: values.name } }] })
        }
        expect(query.fields).toEqual(['name', 'start', 'end'])
        if (query.offset) {
          expect(query.offset).toBe(1)
          expect(query.includeTotal).toBeUndefined()
          return send({ items: [{ id: person, version: 1, values: { name: 'Needs dates' } }] })
        }
        expect(query.includeTotal).toBe(true)
        return send({ items: [row], total: 2, nextOffset: 1 })
      }
      case 'POST tasks/preview':
        expect(key).toBeUndefined()
        expect(request.postDataJSON()).toEqual(expected)
        previews++
        return send({ items: [{ ...row, version: 4, values: { ...values, ...moved } }] })
      case 'POST tasks/apply':
        expect(key).toBeTruthy()
        expect(request.postDataJSON()).toEqual(expected)
        if (!applyKey) {
          applyKey = key
          return route.abort()
        }
        expect(key).toBe(applyKey)
        row.version++
        Object.assign(values, moved)
        return send({ items: [row] })
      case 'POST records/PlanningResource/query':
        return send({ items: [{ id: resource, version: 1, values: { name: 'Studio operator', kind: 'person',
          capacity: 2, contactId: person, contactName: 'Anna' }, relationAccess: { contact: { canOpen: true } } },
        { id: role, version: 1, values: { name: 'Sound designer', kind: 'person', sectionId: section,
          contactId: person, contactName: 'Anna' }, relationAccess: { contact: { canOpen: true }, section: { canOpen: true } } }] })
      case 'POST records/ResourceSection/query':
        return send({ items: [{ id: section, version: 1, values: { name: 'Design work', kind: 'person', requiresPresence: false } }] })
      case 'POST planning/calendar': {
        const { start, end, resourceIds } = request.postDataJSON()
        expect(resourceIds).toEqual([resource])
        expect(Date.parse(end) - Date.parse(start)).toBeLessThanOrEqual(366 * 86400000)
        return send({ items: [{ id: occupancy, version: 1, values: {
          resourceId: resource, name: 'Sound check', start: at(3), end: at(4), quantity: 1,
        } }] })
      }
      default: return route.fallback()
    }
  })
  await page.goto('/crm/tasks/' + list)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Gantt', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Gantt', exact: true })).toHaveAttribute('aria-selected', 'true')
  const bar = page.locator('.calendar-timeline-lane .calendar-event').filter({ hasText: 'Design review' })
  await expect(bar).toBeVisible()
  await expect(page.getByText('Tasks loaded · 1 / 2')).toBeVisible()
  await expect(page.getByRole('tab', { name: 'List', exact: true })).toHaveText('List')
  await expect(page.getByRole('switch', { name: 'Auto-scheduling' })).toBeDisabled()
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await expect(page.getByText('Without a visible interval · 1')).toBeVisible()
  await expect(page.getByRole('switch', { name: 'Auto-scheduling' })).toBeEnabled()
  const initial = (await bar.boundingBox())!
  const step = (await page.locator('.calendar-timeline-slot').first().boundingBox())!.width
  const drag = async () => {
    // Cancelling a preview restores the timeline and focus. Wait until
    // the restored event can receive the second pointer interaction.
    await bar.click({ trial: true })
    const bounds = (await bar.boundingBox())!
    const x = bounds.x + bounds.width / 2
    const y = bounds.y + bounds.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + step, y, { steps: 10 })
    await page.mouse.up()
  }
  await drag()
  const dialog = page.getByRole('dialog', { name: 'Preview changes' })
  await expect(dialog).toContainText('Design review')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  expect(applyKey).toBeUndefined()
  await expect.poll(async () => (await bar.boundingBox())!.x).toBeCloseTo(initial.x, 0)
  await drag()
  const apply = dialog.getByRole('button', { name: 'Apply changes' })
  await apply.click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await apply.click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(async () => (await bar.boundingBox())!.x).toBeCloseTo(initial.x + step, 0)
  expect(previews).toBe(2)
  expect(row.version).toBe(4)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Gantt and resources', exact: true }).click()
  const combined = page.getByRole('tab', { name: 'Gantt and resources', exact: true })
  await expect(combined).toHaveAttribute('aria-selected', 'true')
  const pane = page.getByRole('region', { name: 'Resources' })
  await expect(pane.getByText('Studio operator')).toBeVisible()
  await expect(pane.getByText('Sound designer')).toBeVisible()
  await expect(pane.locator('.calendar-category').filter({ hasText: 'Design work' })).toBeVisible()
  await expect(pane.locator('[data-task-id="' + task + '"]')).toContainText('Design review')
  const booked = pane.locator('[data-reserved]')
  await expect(booked).toContainText('Sound check')
  await expect(booked).toHaveAttribute('aria-disabled', 'true')
  await page.reload()
  await expect(combined).toHaveAttribute('aria-selected', 'true')
  await expect(booked).toContainText('Sound check')
  await expect(dialog).toHaveCount(0)
  expect(previews).toBe(2)
  expect(row.version).toBe(4)
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Remove', exact: true }).click()
  await expect(combined).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Gantt', exact: true })).toHaveAttribute('aria-selected', 'true')
})
