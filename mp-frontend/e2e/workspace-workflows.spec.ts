import type { Page } from '@playwright/test'
import { expect, test } from './iam'

test.use({ locale: 'en-US' })

function firstFieldOffsets(element: Element) {
  const panel = element.getBoundingClientRect()
  const field = element.querySelector('[data-field-type]')!
  const label = field.querySelector('label')!.getBoundingClientRect()
  const control = field.querySelector('.control-frame')!.getBoundingClientRect()
  return { labelTop: label.top - panel.top, labelLeft: label.left - panel.left,
    top: control.top - panel.top, left: control.left - panel.left, right: panel.right - control.right, height: control.height }
}

const run = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const object = 'Order'

test('module permissions select the landing page and independent action settings', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let modules = ['tasks']
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { actions: ['read'], apiKeys: ['create'],
      ...Object.fromEntries(modules.map(key => [key, ['read']])) },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: ['Task', 'Order'].map(object => ({ object, navigation: true, actions: ['read'] })) } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    revision: 'r', maxHops: 2, object: 'Task', titleField: 'name', fields: { name: {
      type: 'short_text', multiple: false, create: false, update: false,
      attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }],
    } },
  } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [{
    key: 'review', label: 'Review task', scope: 'object', object: 'Task', revision: 1, published: 1, placements: ['button'],
  }] } }))
  const rail = page.locator('[data-shell=rail]')
  const menu = page.locator('[data-shell=menu]')
  const crm = rail.getByRole('button', { name: 'CRM', exact: true })
  const tasks = rail.getByRole('button', { name: 'Tasks', exact: true })
  async function loadWorkspace(path?: string) {
    // Module visibility comes from the authenticated workspace snapshot. The
    // document load event can precede both that request and the lazy route.
    const snapshot = page.waitForResponse('**/api/web/workspace')
    if (path) await page.goto(path)
    else await page.reload()
    expect((await snapshot).ok()).toBe(true)
  }
  await loadWorkspace('/crm')
  await expect(page).toHaveURL(/\/crm\/tasks$/)
  await expect(tasks).toBeVisible()
  await expect(crm).toHaveCount(0)
  await rail.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page).toHaveURL(/\/crm\/general$/)
  await expect(menu.getByRole('button', { name: 'Integrations' })).toBeVisible()
  await menu.getByRole('button', { name: 'Workflow actions' }).click()
  await expect(page.getByRole('link', { name: 'Review task' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Deactivate' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add action' })).toHaveCount(0)
  modules = ['crm']
  await loadWorkspace('/crm/general')
  await expect(crm).toBeVisible()
  await expect(tasks).toHaveCount(0)
  modules = ['crm', 'tasks']
  await loadWorkspace()
  await expect(tasks).toBeVisible()
  await expect(crm).toBeVisible()
})

test('CRM stays accessible alongside Tasks before import and with all objects hidden', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let clean = true
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: clean ? {} : { navigation: [
      { id: 'object-Order', kind: 'object', objectKey: 'Order', parentId: null, hidden: true },
    ] } },
    personal: { revision: 0, values: {} }, canManage: clean,
    adminActions: clean ? undefined : { crm: ['read'], tasks: ['read'] },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r',
    items: (clean ? ['Task'] : ['Task', 'Order']).map(object => ({ object, navigation: true, actions: ['read'] })) } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    revision: 'r', maxHops: 2, object: 'Task', titleField: 'name', fields: { name: {
      type: 'short_text', multiple: false, create: false, update: false,
      attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }],
    } },
  } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [] } }))
  const rail = page.locator('[data-shell=rail]')
  const crm = rail.getByRole('button', { name: 'CRM', exact: true })
  await page.goto('/crm?view=mine#today')
  const home = page.getByRole('tab', { name: 'Overview' })
  await expect(home).toBeVisible()
  await expect(page).toHaveURL('/crm/dashboard?view=mine#today')
  const archive = page.getByRole('button', { name: 'Archive import', exact: true })
  await expect(archive).toBeVisible()
  await rail.getByRole('button', { name: 'Tasks', exact: true }).click()
  await expect(page).toHaveURL('/crm/tasks')
  await crm.click()
  await expect(home).toBeVisible()
  await expect(archive).toBeVisible()
  await archive.click()
  await expect(page).toHaveURL('/crm/backup')
  clean = false
  await page.goto('/crm/tasks')
  await crm.click()
  await expect(home).toBeVisible()
  await expect(page).toHaveURL('/crm/dashboard')
  await expect(archive).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Object settings', exact: true })).toHaveCount(0)
})

test('a delegated reader sees audit and automation drafts without publishing or editing them', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { audit: ['read'], automations: ['read'] },
  } }))
  await page.route('**/api/web/admin/audit?*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [
    { key: 'review', label: 'Review order', object: 'Order', revision: 1, published: 1 },
  ] } }))
  await page.route('**/api/web/admin/workflows/review', route => route.fulfill({ json: {
    revision: 1, published: 1, definition: { label: 'Review order', scope: 'object', object: 'Order',
      start: 'later', nodes: { end: { kind: 'end' }, later: { kind: 'wait', seconds: 60, next: 'end' } } },
  } }))
  await page.goto('/crm/general')
  const menu = page.locator('[data-shell=menu]')
  await menu.getByRole('button', { name: 'Audit log', exact: true }).click()
  await expect(page.getByRole('table', { name: 'Audit log' })).toBeVisible()
  await expect(menu.getByRole('button', { name: 'Background jobs', exact: true })).toHaveCount(0)
  await menu.getByRole('button', { name: 'Automations', exact: true }).click()
  await page.getByRole('link', { name: 'Review order' }).click()
  await expect(page.getByLabel('Seconds', { exact: true })).toBeDisabled()
  for (const name of ['Deactivate', 'Save draft', 'Publish and activate']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  }
})

test('adds capacity to a chosen group and loads a one-off change by record name', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const first = '2dc3a30e-5918-4fe9-9b96-f6dfc7baa3ca'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { jobs: ['read', 'create', 'update'] },
  } }))
  const additions: string[] = []
  const group = { enabled: true, cron: '', timezone: 'UTC', nextRun: null }
  await page.route('**/api/web/admin/jobs/groups', route => route.fulfill({ json: [
    { ...group, id: 'bulk', queues: 1 }, { ...group, id: 'workflows', queues: 2 + additions.length },
  ] }))
  for (const path of ['runs?*', 'queues', 'statistics']) {
    await page.route('**/api/web/admin/jobs/' + path, route => route.fulfill({ json: [] }))
  }
  await page.route('**/api/web/admin/jobs/groups/*/queues', route => {
    const req = route.request()
    expect(req.method()).toBe('POST')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    additions.push(new URL(req.url()).pathname)
    return route.fulfill({ status: 201, json: { id: run, group: 'workflows' } })
  })
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r1',
    items: [{ object, navigation: true, actions: ['read', 'update'] }] } }))
  const row = { id: first, version: 3, values: { name: 'Spring' } }
  await page.route('**/api/web/records/Order/query', route => route.fulfill({ json: { items: [row] } }))
  await page.route('**/api/web/records/Order/' + first, route => route.fulfill({ json: row }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    revision: 'r1', maxHops: 1, object, titleField: 'name', fields: {
      name: { type: 'short_text', create: true, update: true, multiple: false,
        attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true }] },
    },
  } }))
  await page.goto('/crm/jobs')
  await page.getByRole('tab', { name: 'Queues' }).click()
  await page.getByRole('button', { name: 'Add queue' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add queue' })
  await dialog.getByRole('combobox', { name: 'Group' }).click()
  await page.getByRole('option', { name: 'Workflows (workflows)' }).click()
  await expect(dialog.getByText('2 → 3')).toBeVisible()
  expect(additions).toEqual([])
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('Queue added')).toBeVisible()
  await expect(page.getByRole('article', { name: 'Workflows (workflows)' }).getByText('3', { exact: true })).toBeVisible()
  expect(additions).toEqual(['/api/web/admin/jobs/groups/workflows/queues'])
  await page.getByRole('button', { name: 'Update one record' }).click()
  const edit = page.getByRole('dialog', { name: 'Update one record' })
  await edit.getByRole('combobox', { name: 'Record' }).click()
  await page.getByRole('option', { name: 'Spring' }).click()
  await expect(edit.getByLabel('Name', { exact: true })).toHaveValue('Spring')
  await expect(edit.getByRole('button', { name: 'Load record' })).toHaveCount(0)
})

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

test('a task move asks for a compatible type and then the missing outcome', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: false,
  } }))
  const boardId = 'cfc61e51-75c5-45a1-9ae3-e87d793cd3f9'
  const type = { id: '36a79714-db3e-454d-bbee-f10713421297', version: 1, values: { name: 'Delivery' } }
  const answers: unknown[] = []
  await page.route('**/api/web/workflow-inbox', route => route.fulfill({ json: { items: answers.length === 2 ? [] : [{
    id: run, object: 'Task', node: 'move', process: 'dispatch', status: 'waiting',
    ...(answers.length === 0 ? {
      taskMove: { field: 'taskTypeId', boardId }, form: { taskTypeId: { kind: 'uuid', target: 'TaskType', required: true } },
    } : {
      taskMove: { field: 'outcome' }, form: { outcome: { kind: 'text', component: 'long_text', required: true } },
    }),
  }] } }))
  await page.route('**/api/web/records/TaskType/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ op: 'or', args: [
      { field: 'board.name', op: 'isNull' }, { field: 'board', op: 'has', value: boardId },
    ] })
    return route.fulfill({ json: { items: [type] } })
  })
  await page.route('**/api/web/workflow-runs/' + run + '/answer', route => {
    answers.push(route.request().postDataJSON())
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/workflows')
  await page.getByRole('tab', { name: 'Inbox' }).click()
  const open = page.getByRole('button', { name: 'Open task' })
  await open.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('combobox', { name: 'Task type' }).click()
  await page.getByRole('option', { name: 'Delivery' }).click()
  await dialog.getByRole('button', { name: 'Send answer' }).click()
  await expect(dialog).toContainText('Answer sent')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByText('Enter the task outcome')).toBeVisible()
  await open.click()
  await dialog.getByRole('textbox', { name: 'Outcome' }).fill('Done')
  await dialog.getByRole('button', { name: 'Send answer' }).click()
  await expect(dialog).toContainText('Answer sent')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByText('No assigned tasks.')).toBeVisible()
  expect(answers).toEqual([{ node: 'move', values: { taskTypeId: type.id } }, { node: 'move', values: { outcome: 'Done' } }])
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

test('a manual editor launch previews and executes only the selected input expression', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const definition = { label: 'Ship orders', scope: 'object', object, placements: ['button'],
    parameters: { comment: { kind: 'text', label: 'Message', required: true } }, start: 'end', nodes: { end: { kind: 'end' } } }
  await page.route('**/api/web/admin/workflows/ship', route => route.fulfill({ json: { definition, revision: 1, published: 1 } }))
  await page.route('**/api/web/expressions/functions', route => route.fulfill({ json: { functions: [] } }))
  const sent: unknown[] = []
  await page.route('**/api/web/actions/ship/*', route => {
    sent.push(route.request().postDataJSON())
    return route.fulfill({ json: { id: run, version: 1 } })
  })
  await page.goto('/crm/workflows/ship')
  await page.getByRole('button', { name: 'Run active version' }).click()
  const dialog = page.getByRole('dialog', { name: 'Ship orders' })
  await dialog.getByRole('textbox', { name: 'Message' }).fill('Literal')
  const fx = dialog.getByRole('button', { name: 'Message · Expression mode' })
  await fx.click()
  const editor = dialog.locator('textarea.inputarea')
  await editor.focus()
  await page.keyboard.insertText('"Call first"')
  await dialog.getByRole('button', { name: 'Expression mode', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: 'Message' })).toHaveValue('Literal')
  await fx.click()
  await dialog.getByRole('button', { name: 'Check inputs' }).click()
  await dialog.getByRole('button', { name: 'Run process' }).click()
  await expect(dialog).toContainText('Process started')
  const payload = { inputBindings: { comment: { expression: '"Call first"' } } }
  expect(sent).toEqual([payload, payload])
})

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
  const views = page.locator('[data-shell=views]')
  await expect(views.getByRole('tab', { name: 'Table', selected: true })).toBeVisible()
  const ship = views.getByRole('button', { name: 'Prepare shipment' })
  const first = page.getByRole('row', { name: /Order 1/ }).getByRole('checkbox')
  await expect(ship).toHaveCount(0)
  await first.check()
  await expect(ship).toBeEnabled()
  await first.uncheck()
  await expect(ship).toHaveCount(0)
  await first.check()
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

test('the workflow palette drops a step at the cursor after zoom and pan and saves its position in graph coordinates', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  iam.preferences = { mode: 'light', locale: 'ru' }
  await page.setViewportSize({ width: 1760, height: 980 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await configureOrders(page)
  const definition = { label: 'Доставка', object, scope: 'object', start: 'end', nodes: { end: { kind: 'end' } } }
  let saved = false
  await page.route('**/api/web/admin/workflows/ship', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { definition, revision: 1, published: 0 } })
    expect(req.method()).toBe('PUT')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = req.postDataJSON()
    const position = { x: expect.any(Number), y: expect.any(Number) }
    expect(body).toEqual({ revision: 1, definition: { ...definition, triggerPosition: position, start: 'approval', nodes: {
      end: { ...definition.nodes.end, position },
      approval: { position, kind: 'approval', next: 'end', else: 'end', assignee: { ref: 'context.actor' }, task: { title: 'Проверить' } },
    } } })
    saved = true
    return route.fulfill({ json: { definition: body.definition, revision: 2, published: 0 } })
  })
  await page.goto('/crm/workflows/ship')
  const palette = page.getByRole('region', { name: 'Добавить шаг' })
  const diagram = page.getByRole('application', { name: 'Схема процесса' })
  const end = diagram.locator('[data-id="end"]')
  await expect(end).toBeVisible()
  await expect(diagram).toHaveCSS('color-scheme', 'light')
  const background = diagram.locator('.react-flow__background')
  const light = await background.evaluate(element => getComputedStyle(element).backgroundColor)
  const original = (await end.boundingBox())!
  await diagram.getByRole('button', { name: 'Отдалить' }).click()
  await expect.poll(async () => (await end.boundingBox())!.width).toBeLessThan(original.width)
  const bounds = (await diagram.boundingBox())!
  const before = (await end.boundingBox())!
  await page.mouse.move(bounds.x + 30, bounds.y + 105)
  await page.mouse.down()
  await page.mouse.move(bounds.x + 70, bounds.y + 165, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => (await end.boundingBox())!.y).toBeGreaterThan(before.y)
  const target = { x: Math.round(bounds.width / 2), y: 170 }
  const pos = (await end.boundingBox())!
  await palette.getByRole('button', { name: 'Согласование' }).dragTo(diagram, { targetPosition: target })
  const step = diagram.locator('[data-id="approval"]')
  await expect(step).toBeVisible()
  const inserted = (await step.boundingBox())!
  expect(Math.abs(inserted.x + inserted.width / 2 - bounds.x - target.x)).toBeLessThan(2)
  expect(Math.abs(inserted.y + inserted.height / 2 - bounds.y - target.y)).toBeLessThan(2)
  expect(await end.boundingBox()).toEqual(pos)
  const panel = page.getByRole('tabpanel', { name: 'Настройки шага' })
  await expect(panel).toHaveCSS('width', '640px')
  expect((await panel.boundingBox())!.x).toBeGreaterThan(bounds.x + bounds.width)
  const grid = panel.locator('section').first()
  await expect(grid).toHaveCSS('grid-template-columns', '160px 160px 160px 160px')
  const title = page.getByRole('textbox', { name: 'Заголовок задания' })
  await expect(title).toBeVisible()
  await expect(panel.locator('[data-field-type=long_text]')).toHaveCSS('width', '630px')
  await expect(panel.locator('[data-field-type]').filter({ has: title })).toHaveCSS('width', '470px')
  const approve = page.getByRole('textbox', { name: 'Текст согласования' })
  await expect(panel.locator('[data-field-type]').filter({ has: approve })).toHaveCSS('width', '320px')
  const another = palette.getByRole('button', { name: 'Чтение записи' })
  await expect(another).not.toHaveAttribute('draggable', 'true')
  await another.dragTo(panel)
  await expect(diagram.locator('[data-id="read"]')).toHaveCount(0)
  await title.fill('Проверить')
  await page.getByRole('button', { name: 'Сохранить черновик' }).click()
  await expect(page.getByText('Черновик сохранён')).toBeVisible()
  expect(saved).toBe(true)
  expect(await step.boundingBox()).toEqual(inserted)
  iam.preferences = { mode: 'dark', locale: 'ru' }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.reload()
  await expect(diagram).toHaveCSS('color-scheme', 'dark')
  await expect(background).not.toHaveCSS('background-color', light)
})

test('the workflow editor keeps translated fields and keyboard insertion reachable in a narrow workspace', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  iam.preferences = { mode: 'light', locale: 'ru' }
  await page.setViewportSize({ width: 1160, height: 740 })
  await configureOrders(page)
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    revision: 'a'.repeat(64), object, maxHops: 1, titleField: 'name', fields: {
      name: { type: 'short_text', create: true, update: true, multiple: false,
        attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true }],
        settings: { label: 'Order name', translations: { ru: 'Название заказа' } } },
    },
  } }))
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/workflows?new=1')
  const diagram = page.getByRole('application', { name: 'Схема процесса' })
  const trigger = diagram.locator('.react-flow__node').filter({ hasText: 'Триггер' })
  await expect(trigger).toBeVisible()
  await expect(diagram.locator('.react-flow__node')).toHaveCount(1)
  await expect(diagram.locator('[data-id="end"]')).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: 'Тип триггера' })).toContainText('Действие')
  const settings = page.getByRole('tabpanel', { name: 'Настройки триггера' })
  await expect(settings).toBeVisible()
  const offsets = await settings.evaluate(firstFieldOffsets)
  expect(offsets).toMatchObject({ labelTop: 5, left: 5, right: 5, height: 32 })
  const appearance = settings.getByRole('button', { name: 'Кнопка действия', exact: true })
  await expect(appearance).toHaveAttribute('aria-expanded', 'false')
  await appearance.click()
  const caption = settings.getByRole('textbox', { name: 'Текст кнопки' })
  await caption.fill('Проверить')
  await appearance.click()
  await expect(caption).toBeHidden()
  await page.getByRole('button', { name: 'Чтение записи' }).press('Enter')
  const step = diagram.locator('[data-id="read"]')
  await expect(step).toBeInViewport()
  const panel = page.getByRole('tabpanel', { name: 'Настройки шага' })
  await expect(panel).toBeVisible()
  await expect(page.getByRole('tab', { name: /Настройки (процесса|триггера)/ })).toHaveCount(0)
  expect(await panel.evaluate(firstFieldOffsets)).toEqual(offsets)
  await panel.getByRole('combobox', { name: 'Поля для чтения' }).click()
  await page.getByRole('option', { name: 'Название заказа' }).click()
  await page.keyboard.press('Escape')
  await expect(panel).toContainText('Название заказа')
  await expect(panel).not.toContainText('workflows.')
  await trigger.click()
  await expect(settings.getByRole('textbox', { name: 'Ключ процесса' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Настройки шага' })).toHaveCount(0)
  expect(await settings.evaluate(firstFieldOffsets)).toEqual(offsets)
  await appearance.click()
  await expect(caption).toHaveValue('Проверить')
  await step.press('Enter')
  await expect(panel).toContainText('Название заказа')
  await trigger.press('Enter')
  await expect(settings).toBeVisible()
})

test('a process started from a pipeline saves its selected trigger without a synthetic step', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const definition = { label: 'Untitled-01', object, scope: 'record', trigger: { events: ['create'] }, start: '', nodes: {} }
  let saved: unknown
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflows/notify', route => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON()
    return route.fulfill({ json: { definition, revision: 1, published: 0 } })
  })
  await page.goto('/crm/workflows?new=1&pipelineObject=Order')
  const trigger = page.getByRole('combobox', { name: 'Trigger type' })
  const start = page.locator('.react-flow__node')
  await expect(trigger).toContainText('Start on a pipeline transition')
  await expect(start).toHaveCount(1)
  await page.getByRole('textbox', { name: 'Process key', exact: true }).fill('notify')
  await trigger.click()
  await page.getByRole('option', { name: 'Webhook', exact: true }).click()
  await expect(start).toContainText('Webhook')
  const save = page.getByRole('button', { name: 'Save draft' })
  await expect(save).toBeDisabled()
  await trigger.click()
  await page.getByRole('option', { name: 'Create record', exact: true }).click()
  await expect(start).toContainText('Create record')
  await save.click()
  await expect(page).toHaveURL(/workflows[/]notify$/)
  expect(saved).toEqual({ revision: 0, definition })
  await expect(start).toHaveCount(1)
})

test('workflow bindings keep separate literal, substitution and expression drafts and save only the active one', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 1760, height: 980 })
  await configureOrders(page)
  await page.route('**/api/web/records/Order/' + run, route =>
    route.fulfill({ json: { id: run, version: 3, values: { name: 'Selected order' } } }))
  const read = { kind: 'read', object, next: 'end', fields: ['name'], id: { literal: run } }
  const definition = { label: 'Read order', object, scope: 'record', start: 'read', nodes: { read, end: { kind: 'end' } } }
  const saved: object[] = []
  let catalogs = 0
  await page.route('**/api/web/expressions/functions', route => {
    catalogs++
    return route.fulfill({ json: { functions: [
      { name: 'ABS', arguments: [{ required: true, kinds: ['decimal'] }], result: 'decimal', executors: ['go'] },
    ] } })
  })
  await page.route('**/api/web/admin/workflows/ship', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { definition, revision: 1, published: 0 } })
    expect(req.method()).toBe('PUT')
    const body = req.postDataJSON()
    saved.push(body)
    return route.fulfill({ json: { definition: body.definition, revision: 2, published: 0 } })
  })
  await page.goto('/crm/workflows/ship')
  const field = page.getByRole('tabpanel', { name: 'Step settings' }).locator('[data-field-type=dynamicFilter]')
  const literal = field.getByText('Selected order', { exact: true })
  await expect(literal).toContainText('Selected order')
  await field.getByRole('button', { name: 'Insert field' }).click()
  await page.getByRole('menuitem', { name: 'Record ID' }).click()
  const ref = field.getByRole('combobox', { name: 'Record ID' })
  await expect(ref).toHaveValue('Record ID')
  expect(catalogs).toBe(0)
  const fx = field.getByRole('button', { name: 'Expression mode' })
  await fx.click()
  await expect(field.locator('textarea.inputarea')).toBeFocused()
  await page.keyboard.insertText('{context.id}')
  await fx.click()
  await expect(ref).toHaveValue('Record ID')
  await field.getByRole('button', { name: 'Clear' }).click()
  await expect(literal).toContainText('Selected order')
  await fx.click()
  await expect(field.locator('textarea.inputarea')).toHaveValue('{context.id}')
  expect(catalogs).toBe(1)
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect.poll(() => saved).toEqual([{ revision: 1, definition: { ...definition,
    nodes: { ...definition.nodes, read: { ...read, id: { expression: '{context.id}' } } },
  } }])
})

test('opening a child process in a new tab keeps unsaved input bindings in the parent', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 1760, height: 980 })
  await configureOrders(page)
  const child = { label: 'Pack order', object, scope: 'object', start: 'end', nodes: { end: { kind: 'end' } },
    parameters: { count: { kind: 'integer', label: 'Packages' } } }
  const call = { kind: 'call', next: 'end' }
  const parent = { label: 'Ship order', object, scope: 'object', start: 'call', nodes: { ...child.nodes, call } }
  const saved: object[] = []
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [
    { key: 'pack', label: child.label, object, revision: 3, published: 3, publishedLabel: child.label, publishedScope: child.scope },
  ] } }))
  await page.route('**/api/web/admin/workflows/pack', route =>
    route.fulfill({ json: { definition: child, revision: 3, published: 3 } }))
  await page.route('**/api/web/admin/workflows/ship', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: { definition: parent, revision: 1, published: 0 } })
    expect(request.method()).toBe('PUT')
    const body = request.postDataJSON()
    saved.push(body)
    return route.fulfill({ json: { definition: body.definition, revision: 2, published: 0 } })
  })
  // The IAM fixture belongs to the original page. Only the destination URL
  // and isolation of the new browsing context are part of this test.
  await page.context().route('**/crm/workflows/pack', route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await page.goto('/crm/workflows/ship')
  await page.getByRole('combobox', { name: 'Subprocess key' }).click()
  await page.getByRole('option', { name: 'Pack order · pack' }).click()
  const count = page.getByRole('textbox', { name: 'Packages' })
  await count.fill('5')
  const popup = page.context().waitForEvent('page')
  await page.getByRole('button', { name: 'Open child process' }).click()
  const tab = await popup
  await expect(tab).toHaveURL('/crm/workflows/pack')
  expect(await tab.evaluate(() => window.opener === null)).toBe(true)
  await tab.close()
  await expect(page).toHaveURL('/crm/workflows/ship')
  await expect(count).toHaveValue('5')
  expect(saved).toHaveLength(0)
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect.poll(() => saved).toEqual([{ revision: 1, definition: { ...parent, nodes: {
    ...parent.nodes, call: { ...call, process: 'pack', with: { count: { literal: 5 } } },
  } } }])
})

test('workflow blocks build a named task loop on one canvas and reconnect after a reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  iam.preferences = { mode: 'light', locale: 'ru' }
  await page.setViewportSize({ width: 1840, height: 980 })
  await configureOrders(page)
  const base = { label: 'Доставка', object, scope: 'object', start: 'end', nodes: { end: { kind: 'end' } } }
  let saved: typeof base | undefined
  await page.route('**/api/web/admin/workflows/ship', route => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON().definition
    return route.fulfill({ json: { definition: saved ?? base, revision: saved ? 2 : 1, published: 0 } })
  })
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    object: 'Task', revision: 'r', maxHops: 1, fields: {},
  } }))
  await page.goto('/crm/workflows/ship')
  const palette = page.getByRole('region', { name: 'Добавить шаг' })
  const diagram = page.getByRole('application', { name: 'Схема процесса' })
  const block = (name: string) => palette.getByRole('button', { name, exact: true })
  for (const name of ['Создание записи', 'Изменение записи', 'Восстановление записи', 'Создание задачи',
    'Чтение задач', 'Изменение задачи', 'Создание связи', 'Удаление связи', 'Подпроцесс', 'Цикл']) {
    await expect(block(name)).toHaveCount(1)
  }
  await expect(diagram.locator('[data-id="end"]')).toBeVisible()
  await block('Чтение задач').click()
  await expect(page.getByRole('textbox', { name: 'Сколько записей получить' })).toHaveValue('50')
  await block('Цикл').click()
  await expect(page.getByRole('combobox', { name: 'Ключ подпроцесса' })).toHaveCount(0)
  await expect(diagram.locator('[data-id="foreach:body"]')).toHaveCount(1)
  await page.getByRole('button', { name: 'Добавить шаг в цикл' }).click()
  await block('Изменение задачи').click()
  const name = page.getByRole('textbox', { name: 'Название шага' })
  await name.fill('Уточнить срок')
  const step = diagram.locator('[data-id="updateTask"]')
  await expect(step).toContainText('Уточнить срок')
  await expect(diagram.locator('[data-id="updateTask:next"]')).toHaveAttribute('aria-label', /foreach/)
  await expect(diagram).toHaveCount(1)
  await page.getByRole('button', { name: 'Сохранить черновик' }).click()
  await expect(page.getByText('Черновик сохранён')).toBeVisible()
  expect(saved).toMatchObject({ start: 'readTask', nodes: {
    readTask: { kind: 'read', object: 'Task', query: { limit: 50 }, next: 'foreach' },
    foreach: { kind: 'foreach', next: 'end', items: { ref: 'readTask.items' },
      body: { start: 'updateTask', nodes: { updateTask: { label: 'Уточнить срок', kind: 'command',
        commands: [{ object: 'Task', op: 'update', id: { ref: 'loop.item.id' }, version: { ref: 'loop.item.version' } }] } } } },
  } })
  await page.reload()
  await expect(step).toBeInViewport()
  await step.click()
  await expect(name).toHaveValue('Уточнить срок')
  await expect(page.getByRole('tabpanel', { name: 'Настройки шага' })).not.toContainText('workflows.')
  const returning = diagram.getByText('Следующая итерация', { exact: true }).locator('..')
  await returning.hover()
  await returning.getByRole('button', { name: 'Вставить шаг' }).click()
  await page.getByRole('menuitem', { name: 'Ожидание', exact: true }).click()
  await expect(diagram.locator('[data-id="updateTask:next"]')).toHaveAttribute('aria-label', /wait/)
  await expect(diagram.locator('[data-id="wait:next"]')).toHaveAttribute('aria-label', /foreach/)
  await expect(name).toHaveValue('')
  await page.getByRole('button', { name: 'Удалить шаг', exact: true }).click()
  await expect(diagram.locator('[data-id="updateTask:next"]')).toHaveAttribute('aria-label', /foreach/)
  await step.click()
  await page.getByRole('button', { name: 'Удалить шаг', exact: true }).click()
  await expect(step).toHaveCount(0)
  await expect(diagram.locator('[data-id="foreach"]')).toBeVisible()
})
