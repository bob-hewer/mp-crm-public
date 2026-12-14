import type { Page } from '@playwright/test'
import { expect, test } from './iam'

test.use({ locale: 'en-US' })

const run = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const object = 'Order'

test('a delegated monitor can find jobs and answer a personal automation task through settings', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { jobs: ['read'] },
  } }))
  for (const path of ['groups', 'runs?*', 'schedules']) {
    await page.route('**/api/web/admin/jobs/' + path, route => {
      expect(route.request().method()).toBe('GET')
      return route.fulfill({ json: [] })
    })
  }
  let answered = false
  await page.route('**/api/web/workflow-inbox', route => route.fulfill({ json: { items: answered ? [] : [{
    id: run, object, node: 'accept', process: 'review', status: 'waiting',
    approval: true, form: { approved: { kind: 'boolean', required: true } },
    task: { title: 'Review price', approve: 'Accept', reject: 'Return' },
  }] } }))
  await page.route('**/api/web/workflow-runs/' + run + '/answer', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toEqual({ node: 'accept', values: { approved: true } })
    answered = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/general')
  const menu = page.locator('[data-shell=menu]')
  await menu.getByRole('button', { name: 'Background jobs', exact: true }).click()
  await expect(page.getByText('No jobs.', { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Schedules' }).click()
  await expect(page.getByText('No schedules.', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Schedule export' })).toHaveCount(0)
  await expect(menu.getByRole('button', { name: 'Workflow actions' })).toHaveCount(0)
  await menu.getByRole('button', { name: 'Automations', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Drafts' })).toHaveCount(0)
  await page.getByRole('tab', { name: 'Inbox' }).click()
  await page.getByRole('button', { name: 'Open task' }).click()
  const dialog = page.getByRole('dialog', { name: 'Review price' })
  await expect(dialog.getByRole('button', { name: 'Return' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Cancel process' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Accept' }).click()
  await expect(dialog).toContainText('Answer sent')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByText('No assigned tasks.')).toBeVisible()
  expect(answered).toBe(true)
})

async function configureOrders(page: Page, ids: string[] = []) {
  const revision = 'a'.repeat(64)
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision, items: [{ object, label: 'Orders', navigation: true, actions: ['read'] }],
  } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    revision, maxHops: 1, object, titleField: 'name', fields: {
      name: { type: 'short_text', create: false, update: false, multiple: false,
        attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true }] },
    },
  } }))
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
  } }))
  const items = ids.map((id, i) => ({ id, version: 3, values: { name: 'Order ' + (i + 1) } }))
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    socket.onMessage(() => {
      selection++
      socket.send(JSON.stringify({ type: selection === 1 ? 'ready' : 'update', selection, cursor: selection,
        page: { items, total: items.length, order: ids, nextCursor: '' } }))
    })
  })
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { key: 'ship', label: 'Ship orders', object, scope: ids.length ? 'selection' : 'object', placements: ['button'], version: 1,
      parameters: { comment: { kind: 'text', label: 'Message', required: true } }, button: { label: 'Prepare shipment' } },
  ] } }))
}

test('an object action from the list checks its input before starting the process', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await configureOrders(page)
  const called: string[] = []
  await page.route('**/api/web/actions/ship/*', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    called.push(path)
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toEqual({ values: { comment: 'Call first' } })
    if (path.endsWith('/preview')) return route.fulfill({ json: { version: 1 } })
    expect(request.headers()['idempotency-key']).toBeTruthy()
    return route.fulfill({ status: 202, json: { version: 1, id: run } })
  })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Prepare shipment' }).click()
  const dialog = page.getByRole('dialog', { name: 'Prepare shipment' })
  await dialog.getByRole('textbox', { name: 'Message' }).fill('Call first')
  await dialog.getByRole('button', { name: 'Check inputs' }).click()
  await dialog.getByRole('button', { name: 'Run process' }).click()
  await expect(dialog).toContainText('Process started')
  expect(called).toEqual(['/api/web/actions/ship/preview', '/api/web/actions/ship/run'])
})

test('previews exactly the checked records, invalidates a changed input and launches the reviewed selection', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const ids = ['f289157c-7c50-4aeb-8e61-d1894a33a676', 'f289157c-7c50-4aeb-8e61-d1894a33a677',
    'f289157c-7c50-4aeb-8e61-d1894a33a678']
  await configureOrders(page, ids)
  const submitted: object[] = []
  await page.route('**/api/web/actions/ship/*', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = request.postDataJSON()
    submitted.push(body)
    expect(body.ids).toEqual([ids[0], ids[2]])
    if (new URL(request.url()).pathname.endsWith('/preview')) {
      expect(request.headers()['idempotency-key']).toBeUndefined()
      return route.fulfill({ json: { version: 1 } })
    }
    expect(request.headers()['idempotency-key']).toBeTruthy()
    return route.fulfill({ status: 202, json: { version: 1, id: run } })
  })
  await page.goto('/crm/Order')
  await expect(page.getByRole('row', { name: /Order 3/ })).toBeVisible()
  const views = page.getByRole('tablist', { name: 'Views' })
  await views.getByRole('tab', { name: 'Table' }).hover()
  await views.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Select records' }).click()
  const ship = page.getByRole('button', { name: 'Prepare shipment' })
  await expect(ship).toBeDisabled()
  await page.getByRole('row', { name: /Order 1/ }).getByRole('checkbox').check()
  await page.getByRole('row', { name: /Order 3/ }).getByRole('checkbox').check()
  await ship.click()
  const dialog = page.getByRole('dialog', { name: 'Prepare shipment' })
  await expect(dialog).toContainText('Selected records · 2')
  const check = dialog.getByRole('button', { name: 'Check inputs' })
  const start = dialog.getByRole('button', { name: 'Run process' })
  const note = dialog.getByRole('textbox', { name: 'Message' })
  await check.click()
  expect(submitted).toHaveLength(0)
  await note.fill('Morning')
  await check.click()
  await expect(start).toBeVisible()
  await note.fill('Evening')
  await expect(start).toHaveCount(0)
  await check.click()
  await start.click()
  await expect(dialog).toContainText('Process started')
  expect(submitted).toEqual(['Morning', 'Evening', 'Evening'].map(comment => ({ ids: [ids[0], ids[2]], values: { comment } })))
})
