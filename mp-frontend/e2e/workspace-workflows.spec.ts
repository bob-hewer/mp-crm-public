import { routeLive } from './live-route'
import type { Page } from '@playwright/test'
import type { Definition, Step } from '../src/workspace/workflow-model'
import { expect, test } from './iam'
import { expectDanger } from './danger'
import { id as orderId, workspaceRoutes } from './workspace-fixture'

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

async function targetSchema(page: Page, object: string) {
  await page.route('**/api/web/records/' + object + '/schema', route => route.fulfill({ json: {
    object, revision: 'r1', maxHops: 1, titleField: 'name', fields: {
      name: { type: 'short_text', create: true, update: true, multiple: false,
        attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true }] },
    },
  } }))
}

test('module permissions select the landing page and independent action settings', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let modules = ['tasks']
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { actions: ['read'], apiKeys: ['read', 'create', 'update'],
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
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: [{
    key: 'review', process: 'check', revision: 1, published: 1,
    settings: { label: 'Review task', scope: 'object', object: 'Task', placements: ['button'] },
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
  await expect(page).toHaveURL(/\/crm\/profile$/)
  await expect(menu.getByRole('button', { name: 'Integrations' })).toBeVisible()
  await menu.getByRole('button', { name: 'Automation', exact: true }).click()
  await expect(page).toHaveURL('/crm/workflow-actions')
  await expect(page.getByRole('tab', { name: 'Workflow actions' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', { name: 'Automations', exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Review task' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unpublish', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add action' })).toHaveCount(0)
  await loadWorkspace('/crm/workflows')
  await expect(page).toHaveURL('/crm/workflow-actions')
  await expect(page.getByRole('link', { name: 'Review task' })).toBeVisible()
  modules = ['crm']
  await loadWorkspace('/crm/general')
  await expect(crm).toBeVisible()
  await expect(tasks).toHaveCount(0)
  modules = ['crm', 'tasks']
  await loadWorkspace()
  await expect(tasks).toBeVisible()
  await expect(crm).toBeVisible()
  modules = []
  await loadWorkspace('/crm')
  await expect(page).toHaveURL('/crm/profile')
  await expect(menu.getByRole('button', { name: 'Profile', exact: true })).toBeVisible()
  await expect(menu.getByRole('button', { name: 'Integrations' })).toBeVisible()
  await expect(tasks).toHaveCount(0)
  await expect(crm).toHaveCount(0)
})

test('an action editor can save from the creation link without reading automation graphs', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { crm: ['read'], actions: ['read', 'create', 'update'] },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object, navigation: true, actions: ['read'] }],
  } }))
  const writes: unknown[] = []
  const actions: unknown[] = []
  const graphReads: string[] = []
  await page.route('**/api/web/admin/workflows**', route => {
    graphReads.push(route.request().url())
    return route.fulfill({ status: 403 })
  })
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: actions } }))
  await page.route('**/api/web/admin/workflow-actions/review', route => {
    expect(route.request().method()).toBe('PUT')
    const body = route.request().postDataJSON()
    writes.push(body)
    const action = { key: 'review', revision: 1, published: 0, settings: body.settings }
    actions.push(action)
    return route.fulfill({ json: action })
  })
  await page.goto('/crm/workflow-actions?new=1')
  const dialog = page.getByRole('dialog', { name: 'Add action' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Publish' })).toHaveCount(0)
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Review order')
  await expect(dialog.getByRole('combobox', { name: 'Object', exact: true })).toHaveText(object)
  await expect(dialog.getByLabel('Process key')).toHaveCount(0)
  await dialog.getByRole('textbox', { name: 'Key', exact: true }).fill('review')
  await dialog.getByRole('button', { name: 'Close' }).click()
  const prompt = page.getByRole('alertdialog', { name: 'Save changes?' })
  await expect(prompt.getByRole('button')).toHaveText(['No', 'Yes'])
  await prompt.getByRole('button', { name: 'Yes' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL('/crm/workflow-actions')
  await expect(page.getByRole('link', { name: 'Review order' })).toBeVisible()
  expect(graphReads).toEqual([])
  expect(writes).toEqual([{ revision: 0, settings: {
    object, label: 'Review order', scope: 'record', placements: ['button'],
  } }])
  const add = page.getByRole('button', { name: 'Add action' })
  await add.click()
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(add).toBeFocused()
  await add.click()
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Keep this draft')
  await page.goBack()
  await expect(page).toHaveURL('/crm/workflow-actions?new=1')
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Keep this draft')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'No', exact: true }).click()
  await expect(add).toBeFocused()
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
  const archive = page.getByRole('button', { name: 'Data transfer', exact: true })
  await expect(archive).toBeVisible()
  await rail.getByRole('button', { name: 'Tasks', exact: true }).click()
  await expect(page).toHaveURL('/crm/tasks')
  await crm.click()
  await expect(home).toBeVisible()
  await expect(archive).toBeVisible()
  await archive.click()
  await expect(page).toHaveURL('/crm/settings/transfer')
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
  await menu.getByRole('button', { name: 'System', exact: true }).click()
  await expect(page.getByRole('table', { name: 'Audit log' })).toBeVisible()
  await expect(menu.getByRole('button', { name: 'Background jobs', exact: true })).toHaveCount(0)
  await expect(page.getByRole('tablist', { name: 'System' }).getByRole('tab')).toHaveText(['Audit log'])
  await menu.getByRole('button', { name: 'Automation', exact: true }).click()
  await page.getByRole('link', { name: 'Review order' }).click()
  await expect(page.getByLabel('Seconds', { exact: true })).toBeDisabled()
  for (const name of ['Unpublish', 'Save', 'Publish']) {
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

test('a delegated monitor finds jobs and follows the old automation inbox link to Tasks', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { jobs: ['read'], crm: ['read'] },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object, navigation: true, actions: ['read'] }],
  } }))
  await page.route('**/api/web/workflow-runs', route => route.fulfill({ json: { items: [] } }))
  for (const path of ['groups', 'runs?*', 'schedules']) {
    await page.route('**/api/web/admin/jobs/' + path, route => {
      expect(route.request().method()).toBe('GET')
      return route.fulfill({ json: [] })
    })
  }
  let answered = false
  await page.route('**/api/web/workflow-inbox?*', route => route.fulfill({ json: { items: answered ? [] : [{
    id: run, object, node: 'accept', waitRevision: 1, process: 'review', status: 'waiting',
    approval: true, form: { approved: { kind: 'boolean', required: true } },
    task: { title: 'Review price', approve: 'Accept', reject: 'Return' },
  }] } }))
  await page.route('**/api/web/workflow-runs/' + run + '/answer', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toEqual({ node: 'accept', waitRevision: 1, values: { approved: true } })
    answered = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/general')
  const menu = page.locator('[data-shell=menu]')
  await menu.getByRole('button', { name: 'System', exact: true }).click()
  await expect(page.getByText('No jobs.', { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'Schedules' }).click()
  await expect(page.getByText('No schedules.', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Schedule export' })).toHaveCount(0)
  await menu.getByRole('button', { name: 'Automation', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Workflow actions' })).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Automations', exact: true })).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Run history' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Inbox' })).toHaveCount(0)
  await page.goto('/crm/workflows?tab=inbox')
  await expect(page).toHaveURL('/crm/tasks/inbox')
  await page.getByRole('listitem').filter({ hasText: 'Review price' }).click()
  await page.getByRole('button', { name: 'Review decision' }).click()
  const dialog = page.getByRole('dialog', { name: 'Review price' })
  await expect(dialog.getByRole('button', { name: 'Return' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Cancel process' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Accept' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('Answer sent', { exact: true })).toBeVisible()
  await expect(page.getByText('No assigned tasks.')).toBeVisible()
  expect(answered).toBe(true)
})

test('invalid assignment cells keep every reason and follow rows after deletion', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/workflow-inbox?*', route => route.fulfill({ json: { items: [{
    id: run, object, node: 'enter', waitRevision: 1, process: 'review', status: 'waiting',
    form: { lines: { kind: 'json[]', label: 'Lines', columns: {
      count: { label: 'Count', kind: 'integer', required: true }, contact: { label: 'Contact', kind: 'text', component: 'email', required: true },
    } } },
  }] } }))
  const writes: unknown[] = []
  await page.route('**/api/web/workflow-runs/' + run + '/answer', route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/tasks/inbox/' + run)
  await page.getByRole('button', { name: 'Fill in form' }).click()
  const dialog = page.getByRole('dialog')
  const counts = dialog.getByRole('textbox', { name: 'Count' })
  const contacts = dialog.getByRole('textbox', { name: 'Contact' })
  await counts.first().fill('wrong')
  await contacts.first().fill('bad')
  await dialog.getByRole('button', { name: 'Add · Lines' }).click()
  await counts.last().fill('other')
  await dialog.getByRole('button', { name: 'Send answer' }).click()
  const errors = dialog.locator('[data-field-help=issue]')
  await expect(errors).toHaveCount(4)
  await expect(counts.first()).toHaveAccessibleDescription(/Row 1.*whole number/)
  await expect(contacts.first()).toHaveAccessibleDescription(/Row 1.*email/)
  await expect(counts.nth(1)).toHaveAccessibleDescription(/Row 2.*whole number/)
  await expect(contacts.nth(1)).toHaveAccessibleDescription(/Row 2.*Fill in this field/)
  await dialog.getByRole('button', { name: /Remove.*Lines 1/ }).click()
  await expect(counts.first()).toHaveValue('other')
  await expect(contacts.first()).toHaveAccessibleDescription(/Row 1.*Fill in this field/)
  await expect(errors).toHaveCount(2)
  expect(writes).toEqual([])
})

test('a task move asks for a compatible type, an outcome or a person to book', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} }, canManage: false,
  } }))
  const boardId = 'cfc61e51-75c5-45a1-9ae3-e87d793cd3f9'
  const type = { id: '36a79714-db3e-454d-bbee-f10713421297', version: 1, values: { name: 'Delivery' } }
  const person = { ...type, id: '7cd8a443-f597-458d-8af7-2e0499efb2e2', values: { name: 'Olga' } }
  const answers: unknown[] = []
  await page.route('**/api/web/workflow-inbox?*', route => route.fulfill({ json: { items: answers.length === 3 ? [] : [{
    id: run, object: 'Task', node: 'move', waitRevision: 1 + answers.length * 2, process: 'dispatch', status: 'waiting',
    ...(answers.length === 0 ? {
      taskMove: { field: 'taskTypeId', boardId }, form: { taskTypeId: { kind: 'uuid', target: 'TaskType', required: true } },
    } : answers.length === 1 ? {
      taskMove: { field: 'outcome' }, form: { outcome: { kind: 'text', component: 'long_text', required: true } },
    } : {
      taskMove: { field: 'resourceId', boardId }, form: { resourceId: { kind: 'uuid', target: 'PlanningResource', required: true } },
    }),
  }] } }))
  await targetSchema(page, 'TaskType')
  await targetSchema(page, 'PlanningResource')
  await page.route('**/api/web/records/TaskBoard/query', route => {
    expect(route.request().postDataJSON().id).toBe(boardId)
    return route.fulfill({ json: { items: [{ id: boardId, version: 1, values: {
      resources: [{ id: person.id, name: 'Olga', canOpen: true }],
    } }] } })
  })
  await page.route('**/api/web/records/TaskType/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ op: 'or', args: [
      { field: 'board.name', op: 'isNull' }, { field: 'board', op: 'has', value: boardId },
    ] })
    return route.fulfill({ json: { items: [type] } })
  })
  await page.route('**/api/web/records/PlanningResource/query', route => {
    expect(route.request().postDataJSON().filter).toEqual({ field: 'kind', op: 'eq', value: 'person' })
    return route.fulfill({ json: { items: [person, { ...type, values: { name: 'Unrelated' } }] } })
  })
  await page.route('**/api/web/workflow-runs/' + run + '/answer', route => {
    answers.push(route.request().postDataJSON())
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/tasks/inbox/' + run)
  const open = page.getByRole('button', { name: 'Fill in form' })
  await open.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('combobox', { name: 'Task type' }).click()
  await page.getByRole('option', { name: 'Delivery' }).click()
  await dialog.getByRole('button', { name: 'Send answer' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Enter the task outcome' })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: 'Enter the task outcome' })).toBeVisible()
  await open.click()
  await dialog.getByRole('textbox', { name: 'Outcome' }).fill('Done')
  await dialog.getByRole('button', { name: 'Send answer' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Reserve time for the task' })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: 'Reserve time for the task' })).toBeVisible()
  await open.click()
  await dialog.getByRole('combobox', { name: 'Person' }).click()
  await expect(page.getByRole('option', { name: 'Olga' })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Unrelated' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Olga' }).click()
  await dialog.getByRole('button', { name: 'Send answer' }).click()
  await expect(page.getByText('Answer sent')).toBeVisible()
  await expect(open).toHaveCount(0)
  await expect(page.getByText('No assigned tasks.')).toBeVisible()
  expect(answers).toEqual([{ node: 'move', waitRevision: 1, values: { taskTypeId: type.id } }, { node: 'move', waitRevision: 3, values: { outcome: 'Done' } },
    { node: 'move', waitRevision: 5, values: { resourceId: person.id } }])
})

async function configureOrders(page: Page, ids: string[] = []) {
  const revision = 'a'.repeat(64)
  await page.route('**/api/web/admin/workflow-fields?object=*', route => route.fulfill({ json: { revision: 'r', add: false, fields: {} } }))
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
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      const visible = query.search ? items.filter(row => row.values.name.includes(query.search)) : items
      selection++
      socket.send(JSON.stringify({ type: selection === 1 ? 'ready' : 'update', selection, cursor: selection,
        page: { items: visible, total: visible.length, order: visible.map(row => row.id), nextCursor: '' } }))
    })
  })
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { key: 'ship', label: 'Ship orders', object, scope: ids.length ? 'selection' : 'object', placements: ['button'], version: 1,
      parameters: { comment: { kind: 'text', label: 'Message', required: true } }, button: { label: 'Prepare shipment' } },
  ] } }))
}

test('manual phone input in a workflow limits the menu and accepts other international numbers', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await configureOrders(page)
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { availableCountries: ['DE'], defaultCountry: 'DE' } },
    personal: { revision: 0, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { key: 'call', label: 'Call customer', object, scope: 'object', placements: ['button'], version: 1,
      parameters: { number: { kind: 'text', component: 'phone', label: 'Mobile' } } },
  ] } }))
  let command: unknown
  await page.route('**/api/web/actions/call/run', route => {
    command = route.request().postDataJSON()
    return route.fulfill({ json: { id: run, version: 1 } })
  })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Call customer' }).click()
  const country = page.getByRole('combobox', { name: 'Country' })
  await expect(country).toHaveText('+49')
  await country.click()
  await expect(page.getByRole('option')).toHaveText(['Germany +49'])
  await page.keyboard.press('Escape')
  await page.getByRole('textbox', { name: 'Mobile' }).fill('+33123456789')
  await expect(country).toHaveAccessibleDescription('France +33')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect.poll(() => command).toEqual({ values: { number: '+33123456789' } })
})

test('manual currency input in a workflow uses the shared list and can clear an optional amount', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await configureOrders(page)
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { availableCurrencies: ['USD', 'EUR'], defaultCurrency: 'EUR' } },
    personal: { revision: 0, values: {} }, canManage: false,
  } }))
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { key: 'charge', label: 'Charge order', object, scope: 'object', placements: ['button'], version: 1,
      parameters: { price: { kind: 'json', component: 'currency', label: 'Price' } } },
  ] } }))
  const commands: unknown[] = []
  await page.route('**/api/web/actions/charge/run', route => {
    commands.push(route.request().postDataJSON())
    return route.fulfill({ json: { id: run, version: 1 } })
  })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Charge order' }).click()
  const unit = page.getByRole('combobox', { name: 'Currency' })
  const amount = page.getByRole('textbox', { name: 'Price' })
  await expect(unit).toHaveText('€')
  await unit.click()
  await expect(page.getByRole('option')).toHaveCount(2)
  await page.getByRole('option', { name: /USD/ }).click()
  await amount.fill('6.50')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect.poll(() => commands).toEqual([{ values: { price: { value: '6.50', currency: 'USD' } } }])
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('button', { name: 'Charge order' }).click()
  await amount.fill('6.50')
  await amount.clear()
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect.poll(() => commands.at(1)).toEqual({})
})

test('a task move prompts the initiator for the destination list and stage, then reports its pinned step name', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await configureOrders(page)
  const boardId = 'cfc61e51-75c5-45a1-9ae3-e87d793cd3f9'
  const steps = [
    { field: 'listId', object: 'TaskList', label: 'Destination list', name: 'Invoices', id: '36a79714-db3e-454d-bbee-f10713421297' },
    { field: 'stageId', object: 'TaskStage', label: 'Task stage', name: 'Paid', id: '7cd8a443-f597-458d-8af7-2e0499efb2e2' },
  ]
  const answers: unknown[] = []
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { key: 'move', label: 'Forward to finance', object, scope: 'object', placements: ['button'], inline: true, version: 3 },
  ] } }))
  await page.route('**/api/web/actions/move/*', route => route.fulfill({ json: { id: run, version: 3 } }))
  await page.route('**/api/web/workflow-runs/' + run, route => {
    const step = steps[answers.length]
    return route.fulfill({ json: {
      id: run, object, version: 3, node: 'step4', nodeLabel: 'Move to finance', process: 'move', processLabel: 'Forward to finance',
      status: step ? 'waiting' : 'completed',
      ...step && { delivery: 'inline', root: run, taskMove: { field: step.field, boardId },
        form: { [step.field]: { kind: 'uuid', target: step.object, required: true } } },
    } })
  })
  await page.route('**/api/web/workflow-runs/' + run + '/answer', route => {
    answers.push(route.request().postDataJSON())
    return route.fulfill({ status: 204 })
  })
  for (const step of steps) {
    await targetSchema(page, step.object)
    await page.route('**/api/web/records/' + step.object + '/query', route => {
      const board = { field: 'board', op: 'has', value: boardId }
      expect(route.request().postDataJSON().filter).toEqual(step.object === 'TaskStage' ? board : undefined)
      return route.fulfill({ json: { items: [{ id: step.id, version: 2, values: { name: step.name } }] } })
    })
  }
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Forward to finance' }).click()
  for (const step of steps) {
    const dialog = page.getByRole('dialog', { name: /Choose .+ for the move/ })
    await dialog.getByRole('combobox', { name: step.label }).click()
    await page.getByRole('option', { name: step.name }).click()
    await dialog.getByRole('button', { name: 'Send answer' }).click()
  }
  await page.getByRole('button', { name: 'Check status' }).click()
  await expect(page.getByText('Completed · Move to finance')).toBeVisible()
  expect(answers).toEqual(steps.map(step => ({ node: 'step4', values: { [step.field]: step.id } })))
})

test('a manual editor launch executes only the selected input expression', async ({ page, iam }) => {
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
  await dialog.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(dialog).toContainText('Process started')
  const payload = { inputBindings: { comment: { expression: '"Call first"' } } }
  expect(sent).toEqual([payload])
})

test('saved card orders record launches with system commands and blocks a repeat while running', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  const action = { object, scope: 'record', placements: ['button'], version: 2 }
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { ...action, key: 'first', label: 'Check', button: { label: 'Check order', position: -100, placement: 'toolbar' } },
    { ...action, key: 'extra', label: 'Send reminder', button: { placement: 'menu', position: 50 } },
    { ...action, key: 'inactive', label: 'Notify manager', disabled: true, button: { placement: 'menu', position: -100 } },
    { ...action, key: 'api', label: 'API only', placements: ['api'] },
    { ...action, key: 'other', label: 'Other object', object: 'Task' },
    { ...action, key: 'batch', label: 'Batch', scope: 'selection' },
    { ...action, key: 'object', label: 'All orders', scope: 'object' },
    { ...action, key: 'normal', label: 'Review', button: { icon: 'flag', iconOnly: true } },
    { ...action, key: 'last', label: 'Ship', button: { position: 100 } },
  ] } }))
  const requests: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/actions/first/*', async route => {
    const request = route.request()
    expect(request.postDataJSON()).toEqual({ id: orderId })
    requests.push(new URL(request.url()).pathname)
    if (request.url().endsWith('/preview')) return route.fulfill({ json: { version: 2 } })
    expect(request.headers()['idempotency-key']).toBeTruthy()
    await gate
    return route.fulfill({ status: 202, json: { id: run, version: 2 } })
  })
  await page.route('**/api/web/actions/inactive/*', route => {
    requests.push(new URL(route.request().url()).pathname)
    return route.abort()
  })
  await page.goto('/crm/Order/record/' + orderId)
  const card = page.getByRole('region', { name: 'Record' })
  const row = card.getByRole('group', { name: 'Record actions' })
  const check = row.getByRole('button', { name: 'Check order' })
  await expect(check).toBeEnabled()
  expect(await row.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))))
    .toEqual(['Check order', 'Favorite', 'Review', 'Ship', 'Record actions'])
  await expect(row.getByRole('button', { name: 'Review' })).toHaveText('')
  await expect(card.locator('[data-widget=recordActions]')).toHaveCount(0)
  await row.getByRole('button', { name: 'Record actions' }).click()
  const menu = page.getByRole('menu', { name: 'Record actions' })
  await expect(menu.getByRole('menuitem').filter({ hasText: /Notify manager|Send reminder/ })).toHaveText(['Notify manager', 'Send reminder'])
  const inactive = menu.getByRole('menuitem', { name: 'Notify manager' })
  await expect(inactive).toBeDisabled()
  await inactive.hover()
  await expect(page.getByRole('tooltip')).toContainText('No active automation or webhook uses this action.')
  await page.mouse.down()
  await page.mouse.up()
  await inactive.press('Enter')
  await expect(menu).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  expect(requests).toEqual([])
  await check.press('Enter')
  await expect(check).toBeDisabled()
  await expect(row.getByRole('button', { name: 'Ship' })).toBeDisabled()
  await expect(card.getByText('Pending', { exact: true })).toHaveCount(0)
  release()
  await expect(check).toBeEnabled()
  await expect(card.getByText('Process started')).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Close', exact: true })).toHaveCount(1)
  expect(requests).toEqual(['/api/web/actions/first/run'])
})

test('global actions run from settings and over an open card without inheriting its record', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  const global = { key: 'refresh', label: 'Refresh', object: '', scope: 'global', placements: ['button', 'api'], version: 1,
    parameters: { message: { kind: 'text', label: 'Message', required: true } }, button: { label: 'Refresh catalog', icon: 'bolt' } }
  const others = [
    { ...global, key: 'api', label: 'API only', placements: ['api'], button: undefined },
    { ...global, key: 'check', label: 'Check orders', scope: 'object', object, button: undefined },
  ]
  let allowed = true
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: allowed ? [global, ...others] : others } }))
  const requests: string[] = []
  await page.route('**/api/web/actions/refresh/*', route => {
    const request = route.request()
    expect(request.postDataJSON()).toEqual({ values: { message: 'Refresh now' } })
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.url()).toMatch(/\/run$/)
    requests.push(request.headers()['idempotency-key'])
    return route.fulfill({ status: 202, json: { version: 1, id: run } })
  })
  const bolt = page.locator('[data-shell=rail]').getByRole('button', { name: 'Global actions' })
  async function launch() {
    await bolt.press('Enter')
    const menu = page.getByRole('dialog', { name: 'Global actions' })
    await expect(menu.getByRole('button')).toHaveCount(1)
    await menu.getByRole('button', { name: 'Refresh catalog' }).click()
    const dialog = page.getByRole('dialog', { name: 'Refresh catalog' })
    await expect(dialog.getByRole('combobox')).toHaveCount(0)
    await dialog.getByRole('textbox', { name: 'Message' }).fill('Refresh now')
    await dialog.getByRole('button', { name: 'Run', exact: true }).click()
    await expect(dialog).toContainText('Process started')
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
  }
  await page.goto('/crm/profile')
  await expect(bolt.locator('svg.tabler-icon-bolt')).toBeVisible()
  await launch()
  await expect(page).toHaveURL('/crm/profile')
  const path = '/crm/Order/record/' + orderId
  await page.goto(path)
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card).toBeVisible()
  await expect(page.getByRole('button', { name: 'Refresh catalog' })).toHaveCount(0)
  await launch()
  await expect(page).toHaveURL(path)
  await expect(card).toBeVisible()
  expect(requests).toHaveLength(2)
  expect(requests.every(Boolean)).toBeTruthy()
  expect(requests[0]).not.toBe(requests[1])
  allowed = false
  await page.goto('/crm/Order')
  await expect(page.getByRole('button', { name: 'Check orders' })).toBeVisible()
  await expect(bolt).toHaveCount(0)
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
  await dialog.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(dialog).toContainText('Process started')
  expect(called).toEqual(['/api/web/actions/ship/run'])
})

test('launches exactly the checked records with the final input', async ({ page, iam }) => {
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
  await page.getByRole('group', { name: 'Filters and search' }).getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByRole('group', { name: 'Filters and search' }).getByRole('textbox', { name: 'Search', exact: true }).fill('Order 2')
  await expect(first).toHaveCount(0)
  const second = page.getByRole('row', { name: /Order 2/ }).getByRole('checkbox')
  await second.check()
  await expect(ship).toBeEnabled()
  await page.getByRole('group', { name: 'Filters and search' }).getByRole('button', { name: 'Clear search' }).click()
  await expect(first).toBeVisible()
  await expect(second).not.toBeChecked()
  await expect(ship).toHaveCount(0)
  await first.check()
  await page.getByRole('row', { name: /Order 3/ }).getByRole('checkbox').check()
  await ship.click()
  const dialog = page.getByRole('dialog', { name: 'Prepare shipment' })
  await expect(dialog).toContainText('Selected records · 2')
  const start = dialog.getByRole('button', { name: 'Run', exact: true })
  const note = dialog.getByRole('textbox', { name: 'Message' })
  await note.fill('Morning')
  await note.fill('Evening')
  await start.click()
  await expect(dialog).toContainText('Process started')
  expect(submitted).toEqual([{ ids: [ids[0], ids[2]], values: { comment: 'Evening' } }])
})

test('the workflow palette drops a step at the cursor after zoom and pan and saves its position in graph coordinates', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  iam.preferences = { mode: 'light', locale: 'ru' }
  await page.setViewportSize({ width: 1760, height: 980 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await configureOrders(page)
  await targetSchema(page, 'Task')
  await page.route('**/api/web/expressions/functions', route => route.fulfill({ json: { functions: [] } }))
  const definition = { label: 'Доставка', object, scope: 'object', start: 'end', nodes: { end: { kind: 'end' } } }
  let saved = false
  await page.route('**/api/web/admin/workflows/ship', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { definition, revision: 1, published: 0 } })
    expect(req.method()).toBe('PUT')
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = req.postDataJSON()
    const position = { x: expect.any(Number), y: expect.any(Number) }
    expect(body).toEqual({ revision: 1, published: 0, definition: { ...definition, triggerPosition: position, start: 'approval', nodes: {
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
  const zoomOut = diagram.getByRole('button', { name: 'Отдалить' })
  const controls = diagram.getByRole('group').filter({ has: page.getByRole('button', { name: 'Отдалить' }) }).getByRole('button')
  await expect(controls).toHaveCount(4)
  expect(await controls.evaluateAll(buttons => buttons.map(button => {
    const box = button.getBoundingClientRect()
    const icon = button.querySelector('svg')!.getBoundingClientRect()
    return [icon.left - box.left, box.right - icon.right]
  }))).toEqual([[11, 8], [7, 7], [7, 7], [8, 11]])
  await zoomOut.click()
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
  const pendingDrop = page.locator('[data-dnd-dropping], [data-dnd-placeholder]')
  await palette.getByRole('button', { name: 'Согласование' }).dragTo(diagram, { targetPosition: target })
  const step = diagram.locator('[data-id="approval"]')
  await expect(step).toBeVisible()
  await expect(pendingDrop).toHaveCount(0)
  const inserted = (await step.boundingBox())!
  expect(Math.abs(inserted.x + inserted.width / 2 - bounds.x - target.x)).toBeLessThan(2)
  expect(Math.abs(inserted.y + inserted.height / 2 - bounds.y - target.y)).toBeLessThan(2)
  expect(await end.boundingBox()).toEqual(pos)
  const panel = page.getByRole('tabpanel', { name: 'Настройки шага' })
  await expect(panel).toHaveCSS('width', '640px')
  expect((await panel.boundingBox())!.x).toBeGreaterThan(bounds.x + bounds.width)
  const grid = panel.locator('section').first()
  await expect(grid).toHaveCSS('grid-template-columns', '160px 160px 160px 160px')
  const another = palette.getByRole('button', { name: 'Чтение записи' })
  await expect(another).not.toHaveAttribute('draggable', 'true')
  await another.dragTo(panel)
  // dnd-kit still clears text selection while the rejected step returns to the palette.
  await expect(pendingDrop).toHaveCount(0)
  await expect(diagram.locator('[data-id="read"]')).toHaveCount(0)
  await panel.getByRole('button', { name: 'Шаблон задачи' }).click()
  const template = page.getByRole('dialog', { name: 'Шаблон задачи' })
  const title = template.getByRole('textbox', { name: 'Заголовок задания' })
  const action = template.getByRole('textbox', { name: 'Текст действия' })
  const approve = template.getByRole('textbox', { name: 'Текст согласования' })
  const reject = template.getByRole('textbox', { name: 'Текст отклонения' })
  await expect(title).toBeVisible()
  await expect(action).toBeVisible()
  await expect(approve).toBeVisible()
  await expect(reject).toBeVisible()
  // Measure all four fields in one frame while the dialog is animating.
  const [heading, message, decision, alternative] = await title.or(action).or(approve).or(reject)
    .evaluateAll(fields => fields.map(field => {
      const { x, y, width } = field.getBoundingClientRect()
      return { x, y, width }
    }))
  expect(decision.y).toBe(alternative.y)
  expect(decision.x + decision.width).toBeLessThan(alternative.x)
  expect(heading.width).toBeGreaterThan(decision.width * 2)
  expect(message.width).toBeGreaterThan(decision.width * 2)
  await title.fill('Проверить')
  await expect(title).toHaveValue('Проверить')
  await template.getByRole('button', { name: 'Применить', exact: true }).click()
  await page.getByRole('button', { name: 'Сохранить' }).click()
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
  const command = { key: 'check', revision: 1, published: 0, settings: {
    label: 'Проверить', object, scope: 'object', placements: ['button'], button: { label: 'Проверить', placement: 'menu' },
  } }
  let saved = false
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: saved ? [command] : [] } }))
  await page.route('**/api/web/admin/workflow-actions/check', route => {
    expect(route.request().postDataJSON()).toEqual({ revision: 0, settings: command.settings })
    saved = true
    return route.fulfill({ json: command })
  })
  await page.goto('/crm/workflows?new=1')
  const diagram = page.getByRole('application', { name: 'Схема процесса' })
  const trigger = diagram.locator('.react-flow__node').filter({ hasText: 'Триггер' })
  await expect(trigger).toBeVisible()
  const area = page.getByTestId('work-area')
  const origin = (await area.boundingBox())!
  expect(await area.locator('header').filter({ has: page.getByRole('heading', { level: 1 }) }).boundingBox())
    .toMatchObject({ x: origin.x + 10, y: origin.y + 5 })
  await expect(diagram.locator('.react-flow__node')).toHaveCount(1)
  await expect(diagram.locator('[data-id="end"]')).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: 'Тип триггера' })).toContainText('Экшен')
  const settings = page.getByRole('tabpanel', { name: 'Настройки триггера' })
  await expect(settings).toBeVisible()
  const offsets = await settings.evaluate(firstFieldOffsets)
  expect(offsets).toMatchObject({ labelTop: 5, left: 5, right: 5, height: 32 })
  await settings.getByRole('button', { name: 'Добавить экшен' }).click()
  const modal = page.getByRole('dialog', { name: 'Добавить экшен' })
  await modal.getByRole('textbox', { name: 'Название', exact: true }).fill('Проверить')
  await modal.getByRole('textbox', { name: 'Ключ', exact: true }).fill(command.key)
  await modal.getByRole('textbox', { name: 'Текст кнопки' }).fill('Проверить')
  await modal.getByRole('combobox', { name: 'Расположение' }).click()
  await page.getByRole('option', { name: 'Меню под стрелкой' }).click()
  await modal.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await expect(modal).toHaveCount(0)
  const selectedAction = settings.getByRole('combobox', { name: 'Экшен', exact: true })
  await expect(selectedAction).toContainText('Проверить · check')
  const objectField = settings.getByRole('combobox', { name: 'Объект', exact: true })
  const scopeField = settings.getByRole('combobox', { name: 'Область запуска' })
  const panelLeft = (await settings.boundingBox())!.x
  const objectBox = (await objectField.boundingBox())!
  expect(objectBox).toMatchObject({ x: panelLeft + 5, width: 310 })
  expect(await scopeField.boundingBox()).toMatchObject({ x: panelLeft + 325, y: objectBox.y, width: 310 })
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
  await expect(settings.getByRole('textbox', { name: 'Ключ процесса' })).toBeHidden()
  await expect(settings.getByRole('textbox', { name: 'Название процесса' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Настройки шага' })).toHaveCount(0)
  expect(await settings.evaluate(firstFieldOffsets)).toEqual(offsets)
  await expect(selectedAction).toContainText('Проверить · check')
  await step.press('Enter')
  await expect(panel).toContainText('Название заказа')
  await trigger.press('Enter')
  await expect(settings).toBeVisible()
  await page.setViewportSize({ width: 690, height: 980 })
  const narrow = (await settings.boundingBox())!
  for (const field of [objectField, scopeField]) {
    expect(await field.boundingBox()).toMatchObject({ x: narrow.x + 5, width: narrow.width - 10 })
  }
})

test('human task templates display captions while retaining exact references after insertion', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    object: 'Task', revision: 'r1', maxHops: 1, titleField: 'name', fields: {
      name: { type: 'short_text', create: true, update: true, multiple: false,
        attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true }] },
      description: { type: 'rich_text', create: true, update: true, multiple: false, settings: { label: 'Description' },
        attributes: [{ key: 'description', kind: 'json', role: 'value', sortable: false }] },
    },
  } }))
  await page.route('**/api/web/expressions/functions', route => route.fulfill({ json: { functions: [] } }))
  const definition = { label: 'Ask for review', scope: 'object', object, start: 'form1',
    parameters: { comment: { kind: 'text', label: 'Review note' } },
    nodes: { form1: { kind: 'approval', delivery: 'inline', task: { template: true, title: 'Review {{input.comment}}' } } } }
  let saved: unknown
  await page.route('**/api/web/admin/workflows/ask', route => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON().definition
    return route.fulfill({ json: { definition: saved ?? definition, revision: saved ? 2 : 1, published: 0 } })
  })
  await page.goto('/crm/workflows/ask')
  const inspector = page.getByRole('tabpanel', { name: 'Step settings' })
  await inspector.getByRole('button', { name: 'Task template' }).click()
  const dialog = page.getByRole('dialog', { name: 'Task template' })
  await expect(dialog.locator('.monaco-editor')).toHaveCount(0)
  await expect(dialog.getByLabel('Task title', { exact: true })).toHaveValue('Review {{input.comment}}')
  const action = dialog.getByLabel('Action text', { exact: true })
  await action.fill('Before  after')
  await action.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(7, 7))
  await dialog.getByRole('button', { name: / · Action text$/ }).click()
  await page.getByRole('menuitem', { name: 'Input parameters' }).hover()
  await page.getByRole('menuitem', { name: 'Review note', exact: true }).click()
  await expect(action).toHaveValue('Before {input.comment} after')
  const description = dialog.getByRole('textbox', { name: 'Description', exact: true })
  await description.click()
  await dialog.getByRole('button', { name: 'Bold', exact: true }).click()
  await page.keyboard.insertText('Details')
  await expect(description.locator('strong')).toHaveText('Details')
  await description.press('Enter')
  await page.keyboard.insertText('/table')
  await page.getByRole('option', { name: 'Table', exact: true }).click()
  await description.locator('th').first().click()
  await dialog.getByRole('button', { name: 'Add row' }).click()
  await expect(description.locator('tr')).toHaveCount(4)
  await dialog.getByRole('button', { name: 'Apply', exact: true }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => saved).toMatchObject({ nodes: { form1: { task: {
    title: 'Review {{input.comment}}', description: 'Before {input.comment} after', template: true,
  } } } })
  await page.reload()
  await inspector.getByRole('button', { name: 'Task template' }).click()
  await expect(description.locator('strong')).toHaveText('Details')
  await expect(description.locator('tr')).toHaveCount(4)
})

test('editing withdraws once, publishing saves current changes and incomplete triggers remain editable', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  let definition = { label: 'Review order', scope: 'object', object, start: 'later',
    nodes: { end: { kind: 'end' }, later: { kind: 'wait', seconds: 60, next: 'end' } } }
  let revision = 1, published = 1
  const changes: unknown[] = []
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflows/review', route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON()
      changes.push(body)
      definition = body.definition
      revision++
    }
    return route.fulfill({ json: { definition, revision, published } })
  })
  await page.route('**/api/web/admin/workflows/review/publish', async route => {
    const body = route.request().postDataJSON()
    changes.push(body)
    published = body.active ? revision : 0
    if (!body.active) revision++
    await route.fulfill({ json: { definition, revision, published } })
  })
  await page.goto('/crm/workflows/review')
  const publish = page.getByRole('button', { name: 'Publish', exact: true })
  const unpublish = page.getByRole('button', { name: 'Unpublish', exact: true })
  const save = page.getByRole('button', { name: 'Save', exact: true })
  const header = page.locator('header').filter({ has: publish })
  const dot = publish.locator('.rounded-full')
  await expect(unpublish).toBeVisible()
  await expect(publish).toHaveAccessibleDescription('Published version is current')
  await expect(header).not.toContainText(/Draft revision|Active version|Published version is current/)
  await expect(dot).toHaveClass(/bg-green-500/)
  await expect(publish).toBeDisabled()
  await page.locator('[data-slot=tooltip-trigger]').filter({ has: publish }).hover()
  await expect(page.getByRole('tooltip')).toHaveText('Published version is current')
  await expect(save).toBeDisabled()
  const seconds = page.getByLabel('Seconds', { exact: true })
  await seconds.fill('61')
  await expect(publish).toHaveAccessibleDescription('Changes awaiting publication')
  await seconds.fill('62')
  await expect(publish).toBeEnabled()
  await expect(header).not.toContainText(/Draft revision|Inactive|Changes awaiting publication/)
  await expect(dot).toHaveClass(/bg-yellow-400/)
  expect(changes).toEqual([{ revision: 1, published: 1, active: false }])
  await publish.click()
  await expect(unpublish).toBeVisible()
  await expect(publish).toHaveAccessibleDescription('Published version is current')
  expect(changes.slice(1)).toEqual([
    { revision: 2, published: 0, definition: expect.objectContaining({ nodes: expect.objectContaining({ later: expect.objectContaining({ seconds: 62 }) }) }) },
    { revision: 3, published: 0, active: true },
  ])
  await page.locator('.react-flow__node').filter({ hasText: 'Trigger' }).click()
  const trigger = page.getByRole('combobox', { name: 'Trigger type' })
  await trigger.click()
  await page.getByRole('option', { name: 'Webhook', exact: true }).click()
  await expect(publish).toBeDisabled()
  await save.click()
  await expect(save).toBeDisabled()
  expect(changes.slice(3)).toEqual([
    { revision: 3, published: 3, active: false }, { revision: 4, published: 0, definition: expect.objectContaining({ draftTrigger: 'webhook' }) },
  ])
  await page.reload()
  await page.locator('.react-flow__node').filter({ hasText: 'Trigger' }).click()
  await expect(trigger).toContainText('Webhook')
  await expect(publish).toBeDisabled()
})

for (const previous of [0, 1]) test('publishing an unchanged draft conflicts with ' +
  (previous ? 'a stale withdrawal' : 'a stale save') + ' in another tab', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const second = await page.context().newPage()
  await iam.attach(second)
  let revision = previous + 1, published = previous
  let definition = { label: 'Review order', scope: 'object', object, start: 'later',
    nodes: { end: { kind: 'end' }, later: { kind: 'wait', seconds: 60, next: 'end' } } }
  const input = (tab: Page) => tab.getByLabel('Seconds', { exact: true })
  for (const tab of [page, second]) {
    await configureOrders(tab)
    await tab.route('**/api/web/actions', route => route.fulfill({ json: { items: [] } }))
    await tab.route('**/api/web/admin/workflows/review/publish', route => {
      const body = route.request().postDataJSON()
      if (body.revision !== revision || body.published !== undefined && body.published !== published) {
        return route.fulfill({ status: 409, json: { error: 'conflict' } })
      }
      published = body.active ? revision : 0
      if (!body.active) revision++
      return route.fulfill({ json: { definition, revision, published } })
    })
    await tab.route('**/api/web/admin/workflows/review', route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON()
        if (body.revision !== revision || body.published !== undefined && body.published !== published) {
          return route.fulfill({ status: 409, json: { error: 'conflict' } })
        }
        definition = body.definition
        revision++
      }
      return route.fulfill({ json: { definition, revision, published } })
    })
    await tab.goto('/crm/workflows/review')
    await expect(input(tab)).toHaveValue('60')
  }
  const publish = page.getByRole('button', { name: 'Publish', exact: true })
  await publish.click()
  await expect(publish).toHaveAccessibleDescription('Published version is current')
  await input(second).fill('78')
  const save = second.getByRole('button', { name: 'Save', exact: true })
  if (!previous) await save.click()
  await expect(second.getByRole('alert')).toContainText(/data has changed/i)
  if (previous) await expect(save).toBeDisabled()
  await expect(input(second)).toHaveValue('78')
  await second.reload()
  await expect(input(second)).toHaveValue('60')
  await expect(second.getByRole('button', { name: 'Unpublish', exact: true })).toBeVisible()
  await second.close()
})

test('a second editor keeps local changes on conflict and reloads the saved unfinished step', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  const second = await page.context().newPage()
  await iam.attach(second)
  let revision = 1
  let definition = { label: 'Review order', scope: 'object', object, start: 'later',
    nodes: { later: { kind: 'wait', label: 'Follow up', seconds: 60 } } }
  const input = (tab: Page) => tab.getByLabel('Seconds', { exact: true })
  for (const tab of [page, second]) {
    await configureOrders(tab)
    await tab.route('**/api/web/admin/workflows/review', route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON()
        if (body.revision !== revision) return route.fulfill({ status: 409, json: { error: 'conflict' } })
        definition = body.definition
        revision++
      }
      return route.fulfill({ json: { definition, revision, published: 0 } })
    })
    await tab.goto('/crm/workflows/review')
    await expect(input(tab)).toHaveValue('60')
  }
  const publish = page.getByRole('button', { name: 'Publish', exact: true })
  await input(page).fill('94')
  await publish.press('Enter')
  await expect(publish).toHaveAccessibleDescription(/Validation failed.*Follow up.*next step/)
  await expect(publish.locator('.rounded-full')).toHaveClass(/bg-red-500/)
  await input(second).fill('78')
  await second.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(second.getByRole('alert')).toContainText(/data has changed/i)
  await expect(input(second)).toHaveValue('78')
  await second.reload()
  await expect(input(second)).toHaveValue('94')
  await second.close()
})

test('workflow graph edits survive search and Back until saved or explicitly discarded', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [] } }))
  let definition = { label: 'Reminder', object, scope: 'record', trigger: { events: ['create'] },
    start: 'later', nodes: { later: { kind: 'wait', seconds: 60 } } }
  let revision = 1
  await page.route('**/api/web/admin/workflows/reminder', route => {
    if (route.request().method() === 'PUT') {
      definition = route.request().postDataJSON().definition
      revision++
    }
    return route.fulfill({ json: { definition, revision, published: 0 } })
  })
  await page.goto('/crm/workflows/reminder')
  const seconds = page.getByLabel('Seconds', { exact: true })
  await seconds.fill('77')
  await page.getByRole('combobox', { name: 'Global search' }).fill('Profile')
  await page.getByRole('option', { name: /^Profile.*Personal settings/ }).click()
  const leave = page.getByRole('alertdialog', { name: 'Leave without saving changes?' })
  await expect(leave).toBeVisible()
  await leave.getByRole('button', { name: 'Cancel' }).click()
  await expect(seconds).toHaveValue('77')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Draft saved')).toBeVisible()
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Profile', exact: true }).click()
  await expect(page).toHaveURL('/crm/profile')
  await page.goBack()
  await expect(seconds).toHaveValue('77')
  await seconds.fill('88')
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await leave.getByRole('button', { name: 'Leave without saving' }).click()
  await expect(page).toHaveURL('/crm/workflows')
  expect(definition.nodes.later.seconds).toBe(77)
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
  await expect(trigger).toContainText('Start on a column or stage change')
  await expect(start).toHaveCount(1)
  await page.getByText('For integrations', { exact: true }).click()
  await page.getByRole('textbox', { name: 'Process key', exact: true }).fill('notify')
  await trigger.click()
  await page.getByRole('option', { name: 'Webhook', exact: true }).click()
  await expect(start).toContainText('Webhook')
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled()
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
  await page.route('**/api/web/records/Order/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({ id: run, fields: ['name'] })
    return route.fulfill({ json: { items: [{ id: run, version: 3, values: { name: 'Selected order' } }] } })
  })
  const read = { kind: 'read', object, next: 'end', fields: ['name'], id: { literal: run } }
  const definition = { label: 'Read order', object, scope: 'record', start: 'read', nodes: { read, end: { kind: 'end' } } }
  const saved: object[] = []
  let catalogs = 0
  await page.route('**/api/web/expressions/functions', route => {
    catalogs++
    return route.fulfill({ json: { functions: [
      { name: 'ABS', arguments: [{ name: 'value', required: true, variadic: false, kinds: ['decimal'] }], result: 'decimal', executors: ['go'] },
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
  const ref = field.getByRole('combobox', { name: 'Record', exact: true })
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
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => saved).toEqual([{ revision: 1, published: 0, definition: { ...definition,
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
  await page.getByRole('combobox', { name: 'Subprocess' }).click()
  await page.getByRole('option', { name: 'Pack order' }).click()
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
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => saved).toEqual([{ revision: 1, published: 0, definition: { ...parent, nodes: {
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
  await expect(page.getByRole('combobox', { name: 'Подпроцесс' })).toHaveCount(0)
  await expect(diagram.locator('[data-id="foreach:body"]')).toHaveCount(1)
  await page.getByRole('button', { name: 'Добавить шаг в цикл' }).click()
  await block('Изменение задачи').click()
  const name = page.getByRole('textbox', { name: 'Название шага' })
  await name.fill('Уточнить срок')
  const step = diagram.locator('[data-id="updateTask"]')
  await expect(step).toContainText('Уточнить срок')
  await expect(diagram.locator('[data-id="updateTask:next"]')).toHaveAttribute('aria-label', /Цикл/)
  await expect(diagram).toHaveCount(1)
  await page.getByRole('button', { name: 'Сохранить' }).click()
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
  await expect(diagram.locator('[data-id="updateTask:next"]')).toHaveAttribute('aria-label', /Ожидание/)
  await expect(diagram.locator('[data-id="wait:next"]')).toHaveAttribute('aria-label', /Цикл/)
  await expect(name).toHaveValue('')
  await page.getByRole('button', { name: 'Удалить шаг', exact: true }).click()
  await expect(diagram.locator('[data-id="updateTask:next"]')).toHaveAttribute('aria-label', /Цикл/)
  await step.click()
  await page.getByRole('button', { name: 'Удалить шаг', exact: true }).click()
  await expect(step).toHaveCount(0)
  await expect(diagram.locator('[data-id="foreach"]')).toBeVisible()
})

test('dropping on arrows splices a new task into a loop and moves a block after the trigger', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 1840, height: 980 })
  await configureOrders(page)
  const base = { label: 'Prepare', object, scope: 'object', start: 'readTask', nodes: {
    readTask: { kind: 'read', object: 'Task', query: { limit: 50 }, next: 'foreach' },
    foreach: { kind: 'foreach', items: { ref: 'readTask.items' }, next: 'pause', body: {
      start: 'inside', nodes: { inside: { kind: 'wait', seconds: 3 } },
    } },
    pause: { kind: 'wait', seconds: 2, next: 'end', label: 'Before sending' },
    end: { kind: 'end' },
  } }
  let saved: typeof base | undefined
  await page.route('**/api/web/admin/workflows/ship', route => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON().definition
    return route.fulfill({ json: { definition: saved ?? base, revision: saved ? 2 : 1, published: 0 } })
  })
  const field = { create: true, update: true, multiple: false }
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    object: 'Task', revision: 'r', maxHops: 1, fields: {
      status: { ...field, type: 'enum', settings: { options: ['open', 'in_progress', 'completed', 'cancelled'] },
        attributes: [{ key: 'status', role: 'value', kind: 'text', sortable: true }] },
      board: { ...field, type: 'relation', relation: 'one', targets: ['TaskBoard'],
        attributes: [{ key: 'boardId', role: 'id', kind: 'uuid', sortable: false }] },
      list: { ...field, type: 'relation', relation: 'one', targets: ['TaskList'],
        attributes: [{ key: 'listId', role: 'id', kind: 'uuid', sortable: false }] },
      taskType: { ...field, type: 'relation', relation: 'one', targets: ['TaskType'],
        attributes: [{ key: 'taskTypeId', role: 'id', kind: 'uuid', sortable: false }] },
    },
  } }))
  const boardId = 'cfc61e51-75c5-45a1-9ae3-e87d793cd3f9'
  const typeId = '36a79714-db3e-454d-bbee-f10713421297'
  const listId = '7cd8a443-f597-458d-8af7-2e0499efb2e2'
  await targetSchema(page, 'User')
  await page.route('**/api/web/expressions/functions', route => route.fulfill({ json: { functions: [] } }))
  await page.route('**/api/web/records/User/query', route => route.fulfill({ json: {
    items: [{ id: orderId, version: 1, values: { name: 'Alex' } }],
  } }))
  await targetSchema(page, 'TaskBoard')
  await targetSchema(page, 'TaskList')
  await targetSchema(page, 'TaskType')
  await page.route('**/api/web/records/TaskBoard/query', route => route.fulfill({ json: {
    items: [{ id: boardId, version: 1, values: { name: 'Dispatch' } }],
  } }))
  await page.route('**/api/web/records/TaskList/query', route => {
    expect(route.request().postDataJSON().filter).toBeUndefined()
    return route.fulfill({ json: { items: [{ id: listId, version: 1, values: { name: 'Invoices' } }] } })
  })
  await page.route('**/api/web/records/TaskType/query', route => {
    expect(route.request().postDataJSON().filter.args).toContainEqual({ field: 'board', op: 'has', value: boardId })
    return route.fulfill({ json: { items: [{ id: typeId, version: 1, values: { name: 'Delivery' } }] } })
  })
  await page.goto('/crm/workflows/ship')
  const diagram = page.getByRole('application')
  const edge = (name: string) => diagram.locator('div[data-workflow-edge="' + name + '"]')
  const block = page.getByRole('region', { name: 'Add step' }).getByRole('button', { name: 'Update task', exact: true })
  await expect(edge('inside:next')).toBeInViewport()
  await block.dragTo(edge('inside:next'))
  await expect(diagram.locator('[data-id="inside:next"]')).toHaveAttribute('aria-label', /Update task/)
  await expect(diagram.locator('[data-id="updateTask:next"]')).toHaveAttribute('aria-label', /Loop/)
  for (const [label, option] of [['Destination list', 'Invoices'], ['Destination board', 'Task board'], ['Task board', 'Dispatch'],
    ['Task type', 'Delivery'], ['Task stage', 'In progress']]) {
    await page.getByRole('combobox', { name: label, exact: true }).click()
    await page.getByRole('option', { name: option, exact: true }).click()
  }
  const conflict = page.getByRole('combobox', { name: 'Who resolves move conflicts' })
  await expect(conflict).toHaveCount(0)
  await page.getByRole('button', { name: 'Task template' }).click()
  await conflict.click()
  await page.getByRole('option', { name: 'Choose a user' }).click()
  await page.getByRole('combobox', { name: 'Request recipient' }).click()
  await page.getByRole('option', { name: 'Alex' }).click()
  await page.getByRole('dialog', { name: 'Task template' }).getByRole('button', { name: 'Apply', exact: true }).click()
  const pause = diagram.locator('[data-id="pause"]')
  await pause.hover()
  await page.mouse.down()
  const point = await diagram.locator('[data-id="$trigger:next"] .react-flow__edge-path').evaluate(path => {
    const line = path as SVGPathElement
    const point = line.getPointAtLength(line.getTotalLength() * .24).matrixTransform(line.getScreenCTM()!)
    return { x: point.x, y: point.y }
  })
  await page.mouse.move(point.x, point.y, { steps: 10 })
  await expect(diagram.locator('g[data-workflow-edge="$trigger:next"]')).toHaveAttribute('data-drop-target', 'true')
  await page.mouse.up()
  await expect(diagram.locator('[data-id="$trigger:next"]')).toHaveAttribute('aria-label', /Before sending/)
  await expect(diagram.locator('[data-id="foreach:next"]')).toHaveAttribute('aria-label', /Finish/)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => saved).toMatchObject({ start: 'pause', nodes: {
    pause: { next: 'readTask', seconds: 2, label: 'Before sending' },
    foreach: { next: 'end', body: { start: 'inside', nodes: {
      inside: { next: 'updateTask' },
      updateTask: { commands: [{ op: 'update', object: 'Task', id: { ref: 'loop.item.id' }, version: { ref: 'loop.item.version' }, moveResponsible: { literal: orderId },
        values: { listId: { literal: listId }, boardId: { literal: boardId }, taskTypeId: { literal: typeId }, status: { literal: 'in_progress' } } }] },
    } } },
  } })
})

test('creates a hidden workflow field from an update, opts into API publication and saves its value', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 1760, height: 980 })
  await configureOrders(page)
  const command = { op: 'update', object, id: { ref: 'context.id' }, version: { ref: 'context.version' } }
  const definition = { label: 'Store order status', object, scope: 'record', start: 'save',
    nodes: { save: { kind: 'command', commands: [command] } } }
  const revision = 'a'.repeat(64)
  const created: object[] = []
  const saved: object[] = []
  await page.route('**/api/web/admin/workflow-fields?object=Order', route => route.fulfill({ json: {
    revision: created.length ? 'b'.repeat(64) : revision, add: true, fields: created.length ? {
      syncMarker: { type: 'short_text', create: true, update: true, multiple: false,
        attributes: [{ key: 'syncMarker', role: 'value', kind: 'text', sortable: false }] },
    } : {},
  } }))
  await page.route('**/api/web/admin/workflow-fields', route => {
    expect(route.request().method()).toBe('POST')
    created.push(route.request().postDataJSON())
    return route.fulfill({ json: { revision: 'b'.repeat(64) } })
  })
  await page.route('**/api/web/admin/workflows/ship', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { revision: 1, definition, published: 0 } })
    expect(req.method()).toBe('PUT')
    const body = req.postDataJSON()
    saved.push(body.definition.nodes.save.commands[0])
    return route.fulfill({ json: { revision: 2, definition: body.definition, published: 0 } })
  })
  await page.goto('/crm/workflows/ship')
  await page.getByRole('button', { name: 'New service field' }).click()
  await page.getByText('For integrations', { exact: true }).click()
  await page.getByRole('textbox', { name: 'Service field key' }).fill('syncMarker')
  const publish = page.getByRole('switch', { name: 'Publish in the external API' })
  await expect(publish).not.toBeChecked()
  await publish.click()
  await page.getByRole('button', { name: 'Create service field' }).click()
  await page.getByRole('textbox', { name: 'syncMarker' }).fill('Sent')
  expect(created).toEqual([{ object, revision, key: 'syncMarker', type: 'short_text', publishExternal: true }])
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => saved).toEqual([{ ...command, values: { syncMarker: { literal: 'Sent' } } }])
})

test('parallel branches keep their own steps, join on the canvas and survive reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 1840, height: 980 })
  await configureOrders(page)
  const base = { label: 'Prepare', object, scope: 'object', start: 'end', nodes: { end: { kind: 'end' } } }
  let saved: typeof base | undefined
  await page.route('**/api/web/admin/workflows/ship', route => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON().definition
    return route.fulfill({ json: { definition: saved ?? base, revision: saved ? 2 : 1, published: 0 } })
  })
  await page.goto('/crm/workflows/ship')
  const diagram = page.getByRole('application')
  const palette = page.getByRole('region', { name: 'Add step' })
  await expect(diagram.locator('[data-id="end"]')).toBeVisible()
  await expect(page.getByLabel('Step key')).toHaveCount(0)
  await palette.getByRole('button', { name: 'Parallel branches', exact: true }).click()
  for (const index of [0, 1]) {
    const slot = diagram.locator('[data-id="$slot:parallel:' + index + '"]')
    if (index === 0) {
      await slot.getByRole('button').click()
      await page.getByRole('menuitem', { name: 'Wait', exact: true }).click()
    } else await palette.getByRole('button', { name: 'Wait', exact: true }).dragTo(slot)
    await expect(slot).toHaveCount(0)
  }
  for (const id of ['wait', 'wait2']) {
    await expect(diagram.locator('[data-id="' + id + ':next"]')).toHaveAttribute('aria-label', /Finish/)
  }
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Draft saved')).toBeVisible()
  expect(saved).toMatchObject({ start: 'parallel', nodes: { parallel: { kind: 'parallel', next: 'end',
    branches: [{ start: 'wait', nodes: { wait: { kind: 'wait' } } }, { start: 'wait2', nodes: { wait2: { kind: 'wait' } } }] } } })
  await expect(diagram.locator('[data-id="parallel"]')).toBeInViewport()
  await diagram.locator('[data-id="parallel"]').click()
  await expect(page.getByRole('combobox', { name: 'Join at step' })).toBeVisible()
  await page.reload()
  await expect(diagram.locator('[data-id="parallel:branch1"]')).toHaveAttribute('aria-label', /Wait 2/)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('an automation template creates a separate inactive draft only on save', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const definition = { label: 'Review order', object, scope: 'object', start: 'check',
    parameters: { urgent: { kind: 'boolean' } },
    nodes: {
      check: { kind: 'condition', condition: { left: { ref: 'input.urgent' }, operator: 'eq', right: { literal: true } },
        next: 'end', else: 'later' },
      later: { kind: 'wait', label: 'Defer', seconds: 60, next: 'end' }, end: { kind: 'end' },
    } }
  const original = { key: 'review', object, label: definition.label, revision: 6, published: 4 }
  let copy: { key: string; definition: typeof definition } | undefined
  const writes: unknown[] = []
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: {
    items: [original, ...copy ? [{ key: copy.key, object, label: copy.definition.label, revision: 1, published: 0 }] : []],
  } }))
  await page.route('**/api/web/admin/workflows/**', route => {
    const request = route.request()
    const key = request.url().split('/').at(-1)!
    if (request.method() !== 'GET') {
      writes.push({ method: request.method(), key, body: request.postDataJSON() })
      copy = { key, definition: request.postDataJSON().definition }
    }
    if (key === 'review') return route.fulfill({ json: { definition, revision: 6, published: 4 } })
    if (key === copy?.key) return route.fulfill({ json: { definition: copy.definition, revision: 1, published: 0 } })
    return route.fulfill({ status: 404 })
  })
  await page.goto('/crm/workflows')
  const row = page.getByRole('row', { name: /Review order/ })
  const menu = row.getByRole('button', { name: 'Actions · Review order' })
  const create = page.getByRole('menuitem', { name: 'Create from template' })
  const back = page.getByRole('button', { name: 'Back', exact: true })
  const name = page.getByLabel('Process name')
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(menu).toBeInViewport()
  await menu.click()
  await expect(create).toBeInViewport()
  await create.click()
  await expect(name).toHaveValue('Copy of Review order')
  await expect(page.getByRole('button', { name: 'Run history' })).toHaveCount(0)
  await expect(save).toBeEnabled()
  await name.fill('Discard this change')
  await back.click()
  await page.getByRole('button', { name: 'Leave without saving' }).click()
  await expect(row.getByRole('switch')).toBeChecked()
  expect(writes).toEqual([])
  await page.setViewportSize({ width: 1680, height: 960 })
  await menu.press('Enter')
  await create.click()
  await expect(name).toHaveValue('Copy of Review order')
  await name.fill('Delayed review')
  await page.locator('.react-flow__node').filter({ hasText: 'Defer' }).click()
  await page.getByLabel('Seconds', { exact: true }).fill('80')
  await save.click()
  await expect(page).toHaveURL(/\/crm\/workflows\/wf[a-z0-9]+$/)
  expect(writes).toEqual([{ method: 'PUT', key: expect.stringMatching(/^wf[a-z0-9]+$/), body: {
    revision: 0, definition: { ...definition, label: 'Delayed review', nodes: {
      ...definition.nodes, later: { ...definition.nodes.later, seconds: 80 },
    } },
  } }])
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Delayed review' })).toBeVisible()
  await back.click()
  await expect(page.getByRole('row', { name: /Delayed review/ }).getByRole('switch')).not.toBeChecked()
  await expect(row.getByRole('switch')).toBeChecked()
  await row.getByRole('link').click()
  await page.locator('.react-flow__node').filter({ hasText: 'Defer' }).click()
  await expect(page.getByLabel('Seconds', { exact: true })).toHaveValue('60')
})

test('a template identifies missing integration settings before publication and after reopening', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const origin = 'https://receiver.example.org'
  const source = { label: 'Send order', object, scope: 'object', placements: ['button'], trigger: { webhookKey: run },
    start: 'send', nodes: {
      send: { kind: 'http', label: 'Dispatch', next: 'end', http: {
        method: 'POST', origin, url: { literal: '/private' }, body: { literal: { note: 'private' } },
      } },
      end: { kind: 'end' },
    } }
  let draft: unknown
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflows/http-origins', route => route.fulfill({ json: { origins: [origin] } }))
  await page.route('**/api/web/admin/workflows/ship', route => route.fulfill({ json: {
    definition: source, revision: 1, published: 1, publishedWebhook: true,
  } }))
  await page.route('**/api/web/admin/workflows/dispatch', route => {
    if (route.request().method() === 'PUT') draft = route.request().postDataJSON().definition
    return route.fulfill({ json: { definition: draft, revision: 1, published: 0 } })
  })
  await page.goto('/crm/workflows?new=1&template=ship')
  const trigger = page.getByRole('combobox', { name: 'Trigger type' })
  const webhook = page.getByRole('button', { name: 'Trigger · Choose incoming webhook' })
  const request = page.getByRole('button', { name: /Dispatch · Approved origin.*URL.*Request body/ })
  await expect(webhook).toBeVisible()
  await expect(request).toBeVisible()
  await expect(trigger).toContainText('Multiple launch methods')
  await page.getByText('For integrations').click()
  await page.getByLabel('Process key').fill('dispatch')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page).toHaveURL('/crm/workflows/dispatch')
  expect(draft).toMatchObject({ placements: ['button'], draftTrigger: 'webhook' })
  expect(JSON.stringify(draft)).not.toMatch(/private|receiver|webhookKey/)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeDisabled()
  await webhook.click()
  await expect(trigger).toContainText('Multiple launch methods')
  await trigger.click()
  await page.getByRole('option', { name: 'Action', exact: true }).click()
  await expect(webhook).toHaveCount(0)
  await request.click()
  await expect(page.getByRole('combobox', { name: 'HTTP method' })).toContainText('POST')
  await expect(page.getByRole('textbox', { name: 'Path starting with / or full URL on the selected server' })).toHaveValue('')
})

test('the automation list keeps its local filter when returning from the editor', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const definition = { label: 'Archive orders', object, scope: 'object', start: 'end', nodes: { end: { kind: 'end' } } }
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: {
    items: [{ key: 'approve', label: 'Approve order', object, revision: 4, published: 3 }], nextCursor: 'approve',
  } }))
  await page.route('**/api/web/admin/workflows?cursor=approve', route => route.fulfill({ json: { items: [
    { key: 'archive', label: definition.label, object, revision: 1, published: 0 },
  ] } }))
  await page.route('**/api/web/admin/workflows/archive', route => route.fulfill({ json: {
    definition, revision: 1, published: 0,
  } }))
  await page.goto('/crm/profile')
  await page.locator('[data-shell=menu]').getByRole('button', { name: 'Automation', exact: true }).click()
  const tabs = page.getByRole('tablist', { name: 'Automation' })
  await expect(tabs.getByRole('tab')).toHaveText(['Automations', 'Workflow actions', 'Run history', 'Awaiting responses'])
  await expect(page.getByRole('row', { name: /Approve order/ })).toContainText('Published · 3')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const search = page.getByRole('textbox', { name: 'Search' })
  await search.fill('archive')
  const draft = page.getByRole('row', { name: /Archive orders/ })
  await expect(draft).toContainText('Draft')
  await draft.getByText('Draft', { exact: true }).click()
  await expect(page).toHaveURL('/crm/workflows/archive')
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page).toHaveURL('/crm/workflows')
  await expect(search).toHaveValue('archive')
  await expect(draft).toBeVisible()
  await expect(page.getByRole('link', { name: 'Approve order' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Clear search' }).click()
  await expect(page.getByRole('link', { name: 'Approve order' })).toBeVisible()
})

test('configures a named button for selected records without loading the API input editor', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page, ['f289157c-7c50-4aeb-8e61-d1894a33a676', 'f289157c-7c50-4aeb-8e61-d1894a33a677'])
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object: 'Artist', navigation: true, actions: ['read'] }, { object, navigation: true, actions: ['read'] }],
  } }))
  const button = { label: 'Send now', icon: 'zoom-in-filled', color: 'rose', variant: 'solid', iconOnly: true, position: -32, placement: 'toolbar' }
  const settings = { label: 'Send', object, scope: 'selection', placements: ['button'], button }
  const row = { key: 'send', revision: 1, published: 0, settings }
  let saved = false
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  const graphs: string[] = []
  await page.route('**/api/web/admin/workflows/dispatch', route => {
    graphs.push(route.request().url())
    return route.fulfill({ status: 403 })
  })
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: saved ? [row] : [] } }))
  await page.route('**/api/web/admin/workflow-actions/send', route => {
    if (route.request().method() === 'GET' && saved) return route.fulfill({ json: row })
    expect(route.request().method()).toBe('PUT')
    expect(route.request().postDataJSON()).toEqual({ revision: 0, settings })
    saved = true
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/workflows')
  await page.getByRole('tab', { name: 'Workflow actions' }).click()
  await page.getByRole('button', { name: 'Add action' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add action' })
  const name = dialog.getByRole('textbox', { name: 'Name', exact: true })
  const key = dialog.getByRole('textbox', { name: 'Key', exact: true })
  await name.fill(settings.label)
  await key.fill(row.key)
  await expect(name).toHaveAttribute('required')
  await expect(key).toHaveAttribute('required')
  expect((await key.boundingBox())!.y).toBeCloseTo((await name.boundingBox())!.y, 0)
  await expect(dialog.getByRole('combobox', { name: 'Automation', exact: true })).toHaveCount(0)
  const target = dialog.getByRole('combobox', { name: 'Object', exact: true })
  await expect(target).toHaveText('Artist')
  await target.click()
  await page.getByRole('option', { name: object, exact: true }).click()
  await expect(target).toHaveText(object)
  const placement = dialog.getByRole('combobox', { name: 'Placement', exact: true })
  await placement.click()
  await page.getByRole('option', { name: 'Dropdown menu' }).click()
  await expect(placement).toHaveText('Dropdown menu')
  await placement.click()
  await page.getByRole('option', { name: 'Action toolbar' }).click()
  await dialog.getByRole('combobox', { name: 'Run for' }).click()
  await expect(page.getByRole('option')).toHaveText(['Record', 'Selected records', 'Object'])
  await page.getByRole('option', { name: 'Selected records' }).click()
  await expect(dialog.getByLabel('Parameter name')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Action button' })).toHaveAttribute('aria-expanded', 'true')
  const caption = dialog.getByLabel('Button text')
  const pair = dialog.getByRole('group', { name: 'Color and icon' })
  await caption.fill(button.label)
  await pair.getByRole('button', { name: 'Choose color' }).click()
  const palette = page.getByRole('group', { name: 'Colors', exact: true })
  await expect(palette.getByRole('button')).toHaveCount(18)
  await palette.getByRole('button', { name: button.color, exact: true }).click()
  await pair.getByRole('button', { name: 'Choose icon' }).click()
  await page.getByRole('option', { name: 'No icon', exact: true }).click()
  await expect(dialog.getByRole('switch', { name: 'Icon only' })).toBeDisabled()
  await pair.getByRole('button', { name: 'Choose icon' }).click()
  await page.getByRole('combobox', { name: 'Search icons' }).fill('zoom in filled')
  await page.getByRole('option', { name: button.icon, exact: true }).click()
  await dialog.getByRole('combobox', { name: 'Button appearance' }).click()
  await page.getByRole('option', { name: 'Solid' }).click()
  await dialog.getByRole('switch', { name: 'Icon only' }).click()
  const position = dialog.getByRole('textbox', { name: 'Position' })
  await position.fill('-32')
  await position.press('Tab')
  const preview = dialog.getByRole('group', { name: 'Preview' })
  const sample = preview.getByRole('button', { name: button.label })
  await expect(sample).toBeDisabled()
  await expect(sample).toHaveCSS('opacity', '1')
  await expect(sample).toHaveText('')
  await expect(sample.locator('svg.tabler-icon-zoom-in-filled')).toBeVisible()
  await expect(preview).toContainText('Position · -32')
  const background = await sample.evaluate(el => getComputedStyle(el).backgroundColor)
  expect(background).not.toBe('rgba(0, 0, 0, 0)')
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 720 })
    expect((await key.boundingBox())!.y).toBeCloseTo((await name.boundingBox())!.y, 0)
    expect((await pair.boundingBox())!.y).toBeCloseTo((await caption.boundingBox())!.y, 0)
    expect((await position.boundingBox())!.width).toBeLessThan(110)
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  }
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('link', { name: settings.label, exact: true })).toBeVisible()
  await page.getByRole('link', { name: settings.label, exact: true }).click()
  const reopened = page.getByRole('group', { name: 'Preview' }).getByRole('button', { name: button.label })
  await expect(reopened.locator('svg.tabler-icon-zoom-in-filled')).toBeVisible()
  await expect(reopened).toHaveCSS('background-color', background)
  expect(graphs).toEqual([])
  await page.route('**/api/web/actions', route => route.fulfill({ json: {
    items: [{ key: row.key, version: row.revision, ...settings },
      { key: 'menu', version: 1, ...settings, button: { label: 'More orders', color: 'rose', placement: 'menu' } }],
  } }))
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const launch = page.getByRole('button', { name: button.label, exact: true })
  await table.getByRole('checkbox', { name: 'Order 2' }).check()
  await expect(launch).toHaveCSS('background-color', background)
  await expect(launch.locator('svg.tabler-icon-zoom-in-filled')).toBeVisible()
  await expect(launch).toHaveText('')
  await expect(page.getByRole('button', { name: 'More orders' })).toHaveCount(0)
  const bar = page.locator('[data-shell=views]')
  const options = bar.getByRole('button', { name: 'View options' })
  const height = (await bar.boundingBox())!.height
  await options.click()
  const direct = page.getByRole('menuitem', { name: 'More orders' })
  await direct.hover()
  await expect(direct).toBeFocused()
  await expect(direct.locator('.truncate')).toHaveCSS('color', await direct.evaluate(node => getComputedStyle(node).color))
  await expect(direct.locator('svg')).toHaveCSS('color', await direct.evaluate(node => getComputedStyle(node).color))
  await page.keyboard.press('Escape')
  await bar.evaluate(node => { node.style.width = '268px' })
  await expect(launch).toBeHidden()
  await expect(bar.getByRole('button', { name: 'Export' })).toBeHidden()
  expect((await bar.boundingBox())!.height).toBe(height)
  await options.click()
  const action = page.getByRole('menuitem', { name: button.label })
  await expect(action).toBeVisible()
  await expect(action.locator('svg.tabler-icon-zoom-in-filled')).toBeVisible()
  await action.hover()
  await expect(action).toBeFocused()
  const shades = await action.evaluate((node, background) => {
    const canvas = document.createElement('canvas').getContext('2d')!
    return [background, getComputedStyle(node.querySelector('.truncate')!).color, getComputedStyle(node.querySelector('svg')!).color].map(color => {
      canvas.fillStyle = color
      canvas.fillRect(0, 0, 1, 1)
      return [...canvas.getImageData(0, 0, 1, 1).data]
    })
  }, background)
  expect(shades[1]).toEqual(shades[0])
  expect(shades[2]).toEqual(shades[0])
  const items = await page.getByRole('menuitem').allTextContents()
  expect(items.slice(-3)).toEqual(['Export', button.label, 'More orders'])
  await page.keyboard.press('Escape')
  await bar.evaluate(node => { node.style.width = '' })
  await expect(launch).toBeVisible()
})

test('a standalone global action appears disabled with a hint until subscribed', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const settings = { label: 'Refresh', scope: 'global', object: '', placements: ['button'], button: { placement: 'menu' } }
  const row = { key: 'refresh', revision: 1, published: 0, settings }
  let saved = false
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: saved ? [row] : [] } }))
  await page.route('**/api/web/admin/workflow-actions/refresh', route => {
    expect(route.request().postDataJSON()).toEqual({ revision: 0, settings })
    saved = true
    return route.fulfill({ json: row })
  })
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: saved ? [{ key: row.key, version: 1, ...settings, disabled: true }] : [] } }))
  await page.goto('/crm/workflow-actions?new=1')
  const dialog = page.getByRole('dialog', { name: 'Add action' })
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill(settings.label)
  await dialog.getByRole('textbox', { name: 'Key', exact: true }).fill(row.key)
  await dialog.getByRole('switch', { name: 'Global action' }).click()
  const save = dialog.getByRole('button', { name: 'Save', exact: true })
  await dialog.getByRole('combobox', { name: 'Placement' }).click()
  await page.getByRole('option', { name: 'Dropdown menu' }).click()
  await expect(dialog.getByRole('combobox', { name: /^(Object|Run for)$/ })).toHaveCount(0)
  await save.click()
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: 'Global actions', exact: true }).click()
  const popup = page.getByRole('dialog', { name: 'Global actions' })
  await popup.getByRole('button', { name: 'Actions', exact: true }).click()
  const launch = page.getByRole('menuitem', { name: settings.label, exact: true })
  await expect(launch).toBeDisabled()
  await launch.hover()
  await expect(page.getByRole('tooltip')).toContainText('No active automation or webhook uses this action.')
})

test('adds an independent API command beside an existing bound button', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const process = 'dispatch'
  const rows: unknown[] = [{ key: 'send', process, revision: 1, published: 3,
    settings: { label: 'Send', object, scope: 'object', placements: ['button'] } }]
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [{
    key: process, revision: 3, published: 3, label: 'Dispatch', object, scope: 'object',
    publishedObject: object, publishedScope: 'object', publishedLabel: 'Dispatch',
  }] } }))
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: rows } }))
  await page.route('**/api/web/admin/workflow-actions/sendApi', route => {
    expect(route.request().method()).toBe('PUT')
    const body = route.request().postDataJSON()
    expect(body).toEqual({ revision: 0, settings: {
      label: 'Send via API', object, scope: 'record', placements: ['api'],
      parameters: { parameter1: { kind: 'text', label: 'Message' } },
    } })
    const row = { ...body, key: 'sendApi', revision: 1, published: 3 }
    rows.push(row)
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/workflow-actions')
  await page.getByRole('button', { name: 'Add action' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add action' })
  const save = dialog.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeDisabled()
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Send via API')
  await dialog.getByRole('textbox', { name: 'Key', exact: true }).fill('sendApi')
  await expect(dialog.getByRole('combobox', { name: 'Automation' })).toHaveCount(0)
  await expect(dialog.getByLabel('Parameter name')).toHaveCount(0)
  await dialog.getByRole('combobox', { name: 'Launch via' }).click()
  await page.getByRole('option', { name: 'Integration API' }).click()
  await page.keyboard.press('Escape')
  await expect(dialog.getByLabel('Button text')).toBeVisible()
  await dialog.getByLabel('Button text').fill('Unused caption')
  await expect(dialog.getByLabel('Parameter name')).toBeVisible()
  await dialog.getByRole('button', { name: 'Remove CRM button' }).click()
  await expect(dialog.getByLabel('Button text')).toHaveCount(0)
  await dialog.getByLabel('Parameter name').fill('Message')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await save.click()
  await expect(dialog).toHaveCount(0)
  await page.reload()
  for (const name of ['Send', 'Send via API']) await expect(page.getByRole('link', { name, exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unpublish' })).toHaveCount(0)
})

test('editing an action keeps rejected input and returns to the filtered list after retry', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const original = {
    label: 'Ship orders', object, scope: 'object', placements: ['button', 'api'], button: { label: 'Send orders', position: 3 },
    parameters: { comment: { kind: 'text', label: 'Message', required: true } },
  }
  let definition = original
  let revision = 2
  let attempts = 0
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: [
    { key: 'ship', process: 'order', settings: definition, revision, published: 2 },
    { key: 'cancel', process: 'order', settings: { label: 'Cancel all', object, scope: 'object', placements: ['button'] }, revision: 1, published: 2 },
  ] } }))
  await page.route('**/api/web/admin/workflow-actions/ship', route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON()
      expect(body).toEqual({ revision: 2, process: 'order', settings: { ...original, button: { label: 'Dispatch', position: 3 } } })
      if (++attempts === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } })
      definition = body.settings
      revision++
    }
    return route.fulfill({ json: { key: 'ship', process: 'order', settings: definition, revision, published: 2 } })
  })
  await page.goto('/crm/workflows')
  await page.getByRole('tab', { name: 'Workflow actions' }).click()
  await expect(page.getByRole('link', { name: 'Cancel all' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Workflow actions' })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const search = page.getByRole('textbox', { name: 'Search' })
  await search.fill('ship')
  await expect(page.getByRole('link', { name: 'Cancel all' })).toHaveCount(0)
  await page.getByRole('link', { name: 'Ship orders' }).click()
  await expect(page).toHaveURL('/crm/workflow-actions?edit=ship')
  const dialog = page.getByRole('dialog', { name: 'Ship orders' })
  const text = dialog.getByLabel('Button text')
  await text.fill('Dispatch')
  await page.keyboard.press('Escape')
  await expect(text).toHaveValue('Dispatch')
  const save = dialog.getByRole('button', { name: 'Save', exact: true })
  await save.click()
  await expect(dialog.getByRole('alert')).toBeInViewport()
  await expect(text).toHaveValue('Dispatch')
  await save.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).toHaveURL('/crm/workflow-actions')
  await expect(search).toHaveValue('ship')
  await expect(page.getByRole('link', { name: 'Ship orders' })).toBeFocused()
  await expect(page.getByRole('link', { name: 'Cancel all' })).toHaveCount(0)
  expect(attempts).toBe(2)
  await page.reload()
  await page.getByRole('link', { name: 'Ship orders' }).click()
  await expect(text).toHaveValue('Dispatch')
  await expect(dialog.getByRole('button', { name: 'Unpublish' })).toHaveCount(0)
})

test('revoking action settings hides the catalog and rejects stale edits', async ({ page, iam }) => {
  iam.state = 'authenticated'
  let revoked = false
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { crm: ['read'], actions: ['read', 'update'] },
  } }))
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object, label: 'Orders', navigation: true, actions: ['read'] }],
  } }))
  const row = { key: 'ship', process: 'order', revision: 1, published: 2,
    settings: { object, scope: 'object', label: 'Ship orders', placements: ['button'] } }
  const denied = { status: 403, json: { error: 'forbidden' } }
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill(revoked ? denied : { json: { items: [row] } }))
  await page.route('**/api/web/admin/workflow-actions/ship', route => route.fulfill(revoked ? denied : { json: row }))
  await page.goto('/crm/workflow-actions')
  const link = page.getByRole('link', { name: row.settings.label })
  await expect(link).toBeVisible()
  await link.click()
  const editor = page.getByRole('dialog', { name: row.settings.label })
  await editor.getByLabel('Button text').fill('Dispatch')
  revoked = true
  await editor.getByRole('button', { name: 'Save' }).click()
  await expect(editor.getByRole('alert')).toBeVisible()
  await expect(editor.getByLabel('Button text')).toHaveValue('Dispatch')
  await editor.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'No', exact: true }).click()
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(link).toHaveCount(0)
})

test('the action edit link protects unfinished parameters until the user discards them', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  await page.setViewportSize({ width: 390, height: 720 })
  const definition = { object, label: 'Ship orders', scope: 'object', placements: ['api'] }
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: [
    { key: 'ship', process: 'order', settings: definition, revision: 1, published: 0 },
  ] } }))
  await page.route('**/api/web/admin/workflow-actions/ship', route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ json: { key: 'ship', process: 'order', settings: definition, revision: 1, published: 0 } })
  })
  await page.goto('/crm/workflow-actions?edit=ship')
  const dialog = page.getByRole('dialog', { name: 'Ship orders' })
  const parameter = dialog.getByLabel('Parameter name')
  await parameter.fill('Destination')
  await page.keyboard.press('Escape')
  await expect(parameter).toHaveValue('Destination')
  await expect(dialog.getByRole('button', { name: 'Publish' })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Save changes?' })
  await expect(confirm.getByRole('button', { name: 'Yes' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(parameter).toHaveValue('Destination')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await confirm.getByRole('button', { name: 'No', exact: true }).click()
  await expect(page).toHaveURL('/crm/workflow-actions')
  await expect(page.getByRole('link', { name: 'Ship orders' })).toBeVisible()
})

test('an administrator can inspect an integration run without claiming its controls', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [
    { key: 'ship', label: 'Dispatch order', object, revision: 3, published: 0, previousVersion: 1 },
  ] } }))
  const failed = { id: run, object, version: 1, process: 'ship', processLabel: 'Ship order', actorLabel: 'Warehouse integration',
    node: 'label', nodeLabel: 'Print label', status: 'failed', createdAt: '2026-03-24T11:25:00Z' }
  await page.route('**/api/web/workflow-runs', route => route.fulfill({ json: { items: [
    { ...failed, id: 'bdf20457-d2cb-4247-ad4b-f0711367d196', process: 'pack', processLabel: 'Pack order' },
  ] } }))
  await page.route('**/api/web/workflow-runs?process=ship', route => route.fulfill({ json: { items: [failed] } }))
  await page.route('**/api/web/workflow-runs/' + run, route => route.fulfill({ json: { ...failed, history: [
    { node: 'label', nodeLabel: failed.nodeLabel, iteration: 2, status: 'failed', at: failed.createdAt },
  ] } }))
  await page.goto('/crm/workflows')
  await page.getByRole('tab', { name: 'Run history' }).click()
  await expect(page.getByText(/Pack order · Version/)).toBeVisible()
  const process = page.getByRole('combobox', { name: 'Automation', exact: true })
  await process.click()
  const choice = page.getByRole('option', { name: 'Dispatch order' })
  await expect(choice).toBeVisible()
  await choice.click()
  await expect(page.getByText(/Ship order · Version/)).toBeVisible()
  await expect(page.getByText(/Pack order · Version/)).toHaveCount(0)
  await page.getByRole('tab', { name: 'Automations', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Dispatch order' })).toBeVisible()
  await page.getByRole('tab', { name: 'Run history' }).click()
  await expect(page.getByText(/Ship order · Version/)).toBeVisible()
  const actor = page.getByText('Run initiator · Warehouse integration')
  await expect(actor).toBeVisible()
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  await expect(page.getByText('Print label · Iteration 2')).toBeVisible()
  await expect(actor).toBeVisible()
  for (const name of ['Retry failed step', 'Cancel process']) await expect(page.getByRole('button', { name })).toHaveCount(0)
})

test('the automation list publishes, stops, resumes and deletes the current version', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const definition = { label: 'Ship order', object, scope: 'object', start: 'end', nodes: { end: { kind: 'end' } } }
  const versions = [
    { revision: 1, published: 0 }, { revision: 1, published: 1 },
    { revision: 2, published: 0, previousVersion: 1 }, { revision: 3, published: 2 },
  ]
  const changes: unknown[] = []
  let deleted = false
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: {
    items: deleted ? [] : [{ key: 'ship', label: definition.label, object, ...versions[changes.length] }],
  } }))
  await page.route('**/api/web/admin/workflows/ship/publish', route => {
    expect(route.request().method()).toBe('POST')
    changes.push(route.request().postDataJSON())
    return route.fulfill({ json: { definition, ...versions[changes.length] } })
  })
  await page.route('**/api/web/admin/workflows/ship', route => {
    expect(route.request().method()).toBe('DELETE')
    expect(route.request().postDataJSON()).toEqual({ revision: 3, published: 2 })
    deleted = true
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/workflows')
  const activity = page.getByRole('row').filter({ hasText: 'Ship order' }).getByRole('switch')
  await expect(activity).not.toBeChecked()
  await activity.click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(activity).toBeChecked()
  await activity.click()
  await expect(activity).toHaveAccessibleName('Resume published version')
  await expect(activity).not.toBeChecked()
  await activity.click()
  await expect(activity).toBeChecked()
  expect(changes).toEqual([{ revision: 1, published: 0, active: true }, { revision: 1, published: 1, active: false },
    { revision: 2, published: 0, active: true, resumeVersion: 1 }])
  const actions = page.getByRole('button', { name: 'Actions · Ship order' })
  await actions.click()
  const remove = page.getByRole('menuitem', { name: 'Delete automation' })
  await expectDanger(remove)
  await remove.click()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(deleted).toBe(false)
  await actions.click()
  await remove.click()
  const confirm = page.getByRole('button', { name: 'Delete automation', exact: true })
  await expectDanger(confirm, 'background-color')
  await confirm.click()
  await expect(page.getByText('Create your first automation to configure its steps and triggers.')).toBeVisible()
  expect(deleted).toBe(true)
})

test('a direct HTTPS step saves only the request for the approved origin', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 1760, height: 980 })
  await configureOrders(page)
  const origin = 'https://receiver.example.org'
  const base = { label: 'Send order', object, scope: 'object', start: 'send', nodes: {
    send: { kind: 'http', destination: run, next: 'end' }, end: { kind: 'end' },
  } }
  let saved: typeof base | undefined
  await page.route('**/api/web/admin/workflows/http-origins', route => route.fulfill({ json: { origins: [origin] } }))
  await page.route('**/api/web/admin/workflows/ship', route => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON().definition
    return route.fulfill({ json: { definition: saved ?? base, revision: saved ? 2 : 1, published: 0 } })
  })
  await page.goto('/crm/workflows/ship')
  async function choose(name: string, value: string) {
    await page.getByRole('combobox', { name, exact: true }).click()
    await page.getByRole('option', { name: value, exact: true }).click()
  }
  const input = (name: string) => page.getByRole('textbox', { name, exact: true })
  const url = input('Path starting with / or full URL on the selected server')
  await choose('Delivery method', 'Direct HTTPS request')
  await choose('Approved origin', origin)
  await choose('HTTP method', 'PATCH')
  await url.fill('/orders')
  await input('Timeout in seconds (1–10)').fill('5')
  const limit = page.getByRole('switch', { name: 'Rate limit' })
  await expect(limit).not.toBeChecked()
  await limit.click()
  await input('Requests').fill('20')
  await choose('Period', 'Hour')
  await page.getByRole('button', { name: 'Add HTTP header' }).click()
  await input('HTTP header').fill('X-Workflow-Trace')
  await input('Header value').fill('review')
  await page.getByRole('combobox', { name: 'Request body' }).click()
  await expect(page.getByRole('option')).toHaveText(['No body', 'Custom body'])
  await page.getByRole('option', { name: 'Custom body' }).click()
  await choose('Body format', 'JSON properties')
  await input('JSON key').fill('state')
  await input('Property value').fill('ready')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Draft saved')).toBeVisible()
  expect(saved?.nodes.send).not.toHaveProperty('destination')
  expect(saved?.nodes.send).toMatchObject({ kind: 'http', next: 'end', http: {
    method: 'PATCH', origin, url: { literal: '/orders' }, timeoutSeconds: 5, rateLimit: { requests: 20, period: 'hour' },
    headerEntries: [{ key: { literal: 'X-Workflow-Trace' }, value: { literal: 'review' } }],
    bodyEntries: [{ key: { literal: 'state' }, value: { literal: 'ready' } }],
  } })
  await page.reload()
  await expect(url).toHaveValue('/orders')
  await expect(input('Property value')).toHaveValue('ready')
  await expect(limit).toBeChecked()
  await expect(input('Requests')).toHaveValue('20')
  await expect(page.getByRole('combobox', { name: 'Period', exact: true })).toContainText('Hour')
  await expect(page.getByRole('alert')).toHaveCount(0)
})

const requestBodies = {
  'No body': {},
  'Selected fields (JSON)': { bodyMode: 'fields', bodyFields: ['name'], batchSize: 15 },
  'Changes only (JSON)': { bodyMode: 'changes' },
  'Custom body': { bodyMode: 'raw', rawBody: '{{context.id}}' },
} satisfies Record<string, Step['http']>

for (const [from, to] of [
  ['No body', 'Selected fields (JSON)'],
  ['Selected fields (JSON)', 'Changes only (JSON)'],
  ['Changes only (JSON)', 'Custom body'],
] as const) {
  test(`an HTTP step switches from ${from} to ${to} and retains the new body after reload`, async ({ page, iam }) => {
    iam.state = 'authenticated'
    iam.canManageTheme = true
    await page.setViewportSize({ width: 1760, height: 980 })
    await configureOrders(page)
    const origin = 'https://receiver.example.org'
    const http = { method: 'POST', origin, url: { literal: '/orders' } } as const
    const initial: Definition = { label: 'Send order', object, scope: 'record', trigger: { events: ['update'] },
      start: 'send', nodes: { send: { kind: 'http', http: { ...http, ...requestBodies[from] }, next: 'end' }, end: { kind: 'end' } } }
    let saved: Definition | undefined
    await page.route('**/api/web/admin/workflows/http-origins', route => route.fulfill({ json: { origins: [origin] } }))
    await page.route('**/api/web/admin/workflows/ship', route => {
      if (route.request().method() === 'PUT') saved = route.request().postDataJSON().definition
      return route.fulfill({ json: { definition: saved ?? initial, revision: saved ? 2 : 1, published: 0 } })
    })
    await page.goto('/crm/workflows/ship')
    const body = page.getByRole('combobox', { name: 'Request body' })
    const batch = page.getByRole('switch', { name: 'Batch delivery' })
    const size = page.getByRole('textbox', { name: 'Batch size' })
    const field = page.getByRole('button', { name: /^Remove name$/i })
    await expect(body).toContainText(from)
    if (from === 'Selected fields (JSON)') {
      await expect(size).toHaveValue('15')
      await batch.click()
      await expect(size).toHaveCount(0)
      await expect(field).toBeVisible()
    }
    await body.click()
    await page.getByRole('option', { name: to, exact: true }).click()
    if (to === 'Selected fields (JSON)') {
      await page.getByRole('combobox', { name: 'Fields to send' }).click()
      await page.getByRole('option', { name: /^name$/i }).click()
      await page.keyboard.press('Escape')
      await expect(batch).not.toBeChecked()
      await expect(size).toHaveCount(0)
      await batch.click()
      await size.fill('15')
      await expect(page.getByRole('switch', { name: 'Rate limit' })).not.toBeChecked()
    } else if (to === 'Custom body') {
      const insert = page.getByRole('button', { name: 'Insert into body' })
      await expect(insert).toBeEnabled({ timeout: 15_000 })
      await insert.click()
      await page.getByRole('menuitem', { name: 'Record ID', exact: true }).click()
    }
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Draft saved')).toBeVisible()
    expect(saved?.nodes.send.http).toEqual({ ...http, ...requestBodies[to] })
    await page.reload()
    await expect(body).toContainText(to)
    if (to === 'Selected fields (JSON)') {
      await expect(size).toHaveValue('15')
      await expect(field).toBeVisible()
    } else if (to === 'Custom body') {
      await expect(page.getByText('Record ID', { exact: true })).toBeVisible()
    }
  })
}

test('a parallel split with independent exits needs no join and confirms removing its steps', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 1680, height: 900 })
  await configureOrders(page)
  const branches = ['first', 'second'].map(start => ({ start, nodes: { [start]: { kind: 'wait', seconds: 30 } } }))
  const split = { kind: 'parallel', branches }
  const definition = { label: 'No join', object, scope: 'object', start: 'fork', nodes: { fork: split } }
  await page.route('**/api/web/admin/workflows/ship', route => route.fulfill({ json: { definition, revision: 1, published: 0 } }))
  await page.route('**/api/web/admin/workflows/ship/publish', route => route.fulfill({ json: { definition, revision: 1, published: 1 } }))
  await page.goto('/crm/workflows/ship')
  const diagram = page.getByRole('application')
  await expect(diagram.locator('[data-id="fork:branch1"]')).toBeVisible()
  await expect(diagram.locator('[data-id="first:next"]')).toHaveCount(0)
  await page.getByRole('button', { name: 'Remove step' }).click()
  await expect(page.getByRole('alertdialog', { name: 'Delete all parallel branches and their steps?' })).toBeVisible()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(diagram.locator('[data-id="second"]')).toBeVisible()
  await page.getByRole('button', { name: 'Publish', exact: true }).click()
  await expect(page.getByText('Version published and activated')).toBeVisible()

  // The negative route skips the loop. Its label must remain outside
  // the intermediate blocks, where the edge controls cannot steal a click.
  const nested = { ...definition, start: 'decide', nodes: {
    decide: { kind: 'condition', test: { literal: true }, next: 'pause', else: 'end' },
    pause: { kind: 'wait', seconds: 1, next: 'each' },
    each: { kind: 'foreach', limit: 3, items: { literal: ['a'] }, body: { start: 'fork', nodes: { fork: split } }, next: 'end' },
    end: { kind: 'end' },
  } }
  await page.route('**/api/web/admin/workflows/nested', route => route.fulfill({ json: { definition: nested, revision: 1, published: 0 } }))
  await page.goto('/crm/workflows/nested')
  await diagram.locator('[data-id="each"]').click()
  await expect(page.getByRole('button', { name: 'Add a step to this loop' })).toBeVisible()
  for (const id of ['first', 'second']) {
    await expect(diagram.locator('[data-id="' + id + ':next"]')).toHaveAttribute('aria-label', /Next iteration.*Loop/)
  }
})

test('workflow bindings browse previous step results in submenus and save their original keys', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 1760, height: 980 })
  await configureOrders(page)
  const field = (key: string, label: string) => ({
    type: 'short_text', create: true, update: true, multiple: false, settings: { label },
    attributes: [{ key, kind: 'text', role: 'value', sortable: true }],
  })
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    object, revision: 'a'.repeat(64), maxHops: 1, titleField: 'name',
    schedule: { deadline: 'due' },
    fields: { name: field('name', 'Order number'), memo: field('memo', 'Delivery note'),
      due: { ...field('due', 'Payment date'), type: 'date', componentOnly: true,
        attributes: [{ key: 'due', role: 'value', kind: 'date', sortable: true }] } },
  } }))
  const definition = { label: 'Order details', object, scope: 'record', start: 'loadOrder', nodes: {
    loadOrder: { kind: 'read', label: 'Find order', object, id: { ref: 'context.id' }, fields: ['name', 'memo', 'due'], next: 'end' },
    end: { kind: 'end' },
  } }
  const saved: unknown[] = []
  await page.route('**/api/web/admin/workflows/details', route => {
    if (route.request().method() === 'PUT') saved.push(route.request().postDataJSON().definition)
    return route.fulfill({ json: { definition: saved.at(-1) ?? definition, revision: saved.length + 1, published: 0 } })
  })
  await page.goto('/crm/workflows/details')
  const panel = page.getByRole('tabpanel', { name: 'Step settings' })
  await expect(panel).toContainText('Delivery note')
  await page.getByRole('application').locator('[data-id="end"]').click()
  const insert = panel.getByRole('button', { name: 'Insert field', exact: true })
  const result = panel.getByRole('combobox', { name: 'Result', exact: true })
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await insert.click()
  await page.getByRole('menuitem', { name: 'Find order', exact: true }).hover()
  await expect(page.getByRole('menuitem', { name: 'Delivery note', exact: true })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Payment date', exact: true })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Order number', exact: true }).click()
  await expect(result).toHaveValue('Find order.Order number')
  await save.click()
  await expect(save).toBeDisabled()
  await insert.click()
  const list = page.getByRole('listbox')
  await list.getByRole('option', { name: 'Find order', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Delivery note', exact: true }).click()
  await expect(list).toBeHidden()
  await expect(result).toHaveValue('Find order.Delivery note')
  await save.click()
  await expect.poll(() => saved).toEqual(['loadOrder.name', 'loadOrder.memo'].map(ref => ({
    ...definition, nodes: { ...definition.nodes, end: { kind: 'end', result: { ref } } },
  })))
})

test('an action editor can return to automation history without reading automation drafts', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { actions: ['read', 'create', 'update'] },
  } }))
  await page.route('**/api/web/workflow-runs', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/trash', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/profile')
  const menu = page.locator('[data-shell=menu]')
  const rail = page.locator('[data-shell=rail]')
  await menu.getByRole('button', { name: 'Automation', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Add action' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Automations', exact: true })).toHaveCount(0)
  const history = page.getByRole('tab', { name: 'Run history' })
  await history.click()
  await expect(page).toHaveURL('/crm/workflows?tab=history')
  await page.goBack()
  await expect(page.getByRole('button', { name: 'Add action' })).toBeVisible()
  await page.goForward()
  await expect(history).toHaveAttribute('aria-selected', 'true')
  await page.reload()
  await expect(history).toHaveAttribute('aria-selected', 'true')
  await rail.getByRole('button', { name: 'Trash' }).click()
  await expect(page).toHaveURL('/crm/trash')
  await rail.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(history).toHaveAttribute('aria-selected', 'true')
})

test('an administrator monitors parallel assignments, answers only their own and cancels the root run', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const process = { process: 'review', processLabel: 'Review order', version: 1 }
  const mine = { ...process, id: '95be477c-818b-4fac-871d-b7aa2c266e1a', node: 'accept',
    nodeKind: 'approval', nodeLabel: 'Review price', assigneeLabel: 'Alex Doe' }
  const other = { ...process, id: 'bdf20457-d2cb-4247-ad4b-f0711367d196', node: 'collect',
    nodeKind: 'form', nodeLabel: 'Collect details', assigneeLabel: 'Rita' }
  let answered = false
  let cancelled = false
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflow-assignments', route => route.fulfill({ json: {
    items: cancelled ? [] : answered ? [other] : [mine, other],
  } }))
  await page.route('**/api/web/workflow-inbox?*', route => {
    const id = new URL(route.request().url()).searchParams.get('id')
    return route.fulfill({ json: { items: answered || cancelled || id === other.id ? [] : [{
      ...process, id: mine.id, node: mine.node, object, status: 'waiting', waitRevision: 1, approval: true, task: { title: 'Approve price' },
      form: { approved: { kind: 'boolean', required: true } },
    }] } })
  })
  await page.route('**/api/web/workflow-runs/' + mine.id + '/answer', route => {
    expect(route.request().postDataJSON()).toEqual({ node: 'accept', waitRevision: 1, values: { approved: true } })
    answered = true
    return route.fulfill({ status: 204 })
  })
  const root = () => ({ ...process, id: run, node: 'split', nodeKind: 'parallel',
    status: cancelled ? 'cancelled' : 'waiting', createdAt: '2026-03-24T11:25:00Z' })
  await page.route('**/api/web/workflow-runs', route => route.fulfill({ json: { items: [root()] } }))
  await page.route('**/api/web/workflow-runs/' + run, route => route.fulfill({ json: {
    ...root(), object, canControl: true, history: [],
  } }))
  await page.route('**/api/web/workflow-runs/' + run + '/cancel', route => {
    expect(route.request().method()).toBe('POST')
    cancelled = true
    return route.fulfill({ status: 204 })
  })
  const pending = page.getByRole('tab', { name: 'Awaiting responses' })
  const mineRow = page.getByRole('row', { name: /Review price/ })
  const otherRow = page.getByRole('row', { name: /Collect details/ })
  await page.goto('/crm/workflows')
  await pending.click()
  await expect(mineRow).toContainText('Alex Doe')
  await expect(otherRow).toContainText('Rita')
  await otherRow.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Send answer|Fill in form|Review decision/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByRole('textbox', { name: 'Search' }).fill('rita')
  await expect(mineRow).toHaveCount(0)
  await expect(otherRow).toBeVisible()
  await page.getByRole('button', { name: 'Clear search' }).click()
  await page.goto('/crm/tasks/inbox/' + other.id)
  await expect(page.getByText('This task no longer needs your answer.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Fill in form' })).toHaveCount(0)
  await page.goto('/crm/tasks/inbox/' + mine.id)
  await page.getByRole('button', { name: 'Review decision' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Approve' }).click()
  await expect(page.getByText('Answer sent', { exact: true })).toBeVisible()
  await page.locator('[data-shell=rail]').getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page).toHaveURL('/crm/workflows?tab=pending')
  await expect(otherRow).toBeVisible()
  await expect(mineRow).toHaveCount(0)
  await page.getByRole('tab', { name: 'Run history' }).click()
  await page.getByRole('button', { name: 'Details', exact: true }).click()
  await page.getByRole('button', { name: 'Cancel process' }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText(/Canceled/)).toBeVisible()
  await pending.click()
  await expect(page.getByText('No steps awaiting a response.')).toBeVisible()
  await expect(otherRow).toHaveCount(0)
})

test('revoking administrator access clears pending steps and disallows direct and remembered links', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  let revoked = false
  await page.route('**/api/web/admin/workflow-assignments', route => revoked ?
    route.fulfill({ status: 403, json: { error: 'forbidden' } }) : route.fulfill({ json: { items: [
      { id: run, process: 'review', processLabel: 'Review order', version: 1, node: 'sign', nodeKind: 'approval', assigneeLabel: 'Rita' },
    ] } }))
  await page.route('**/api/web/workflow-runs', route => route.fulfill({ json: { items: [] } }))
  const pending = '/crm/workflows?tab=pending'
  await page.goto(pending)
  const row = page.getByRole('row', { name: /Rita/ })
  await expect(row).toBeVisible()
  revoked = true
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(row).toHaveCount(0)
  iam.canManageTheme = false
  await page.goto('/crm/Order')
  await page.locator('[data-shell=rail]').getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page).toHaveURL('/crm/profile')
  await page.goto(pending)
  await expect(page).toHaveURL('/crm/workflows?tab=history')
  await expect(page.getByRole('tab', { name: 'Run history' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', { name: 'Awaiting responses' })).toHaveCount(0)
})

test('one trigger keeps independent record conditions and both sides of a status change after reload', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await page.setViewportSize({ width: 1760, height: 980 })
  await configureOrders(page)
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    object, revision: 'r1', maxHops: 1, fields: {
      status: { type: 'short_text', create: true, update: true, multiple: false, settings: { label: 'Status' },
        attributes: [{ key: 'status', kind: 'text', role: 'value', sortable: true, operators: ['eq', 'isNull'] }] },
    },
  } }))
  let revision = 1
  let definition = { label: 'Paid order', object, scope: 'record', trigger: { events: ['update'] }, start: '', nodes: {} }
  await page.route('**/api/web/admin/workflow-actions', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflows', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflows/paid', route => {
    if (route.request().method() === 'PUT') {
      definition = route.request().postDataJSON().definition
      revision++
    }
    return route.fulfill({ json: { definition, revision, published: 0 } })
  })
  await page.goto('/crm/workflows/paid')
  const filter = async (name: string, value: string) => {
    await page.getByRole('button', { name, exact: true }).click()
    const dialog = page.getByRole('dialog', { name })
    await dialog.getByRole('combobox', { name: 'Value' }).fill(value)
    await dialog.getByRole('button', { name: 'Apply' }).click()
  }
  await filter('Before change', 'New')
  await filter('After change', 'Paid')
  await page.getByRole('button', { name: 'Add condition' }).click()
  const second = page.getByRole('region', { name: 'Condition 2' })
  await second.getByRole('combobox', { name: 'Record event' }).click()
  await page.getByRole('option', { name: 'Update record', exact: true }).click()
  await second.getByRole('combobox', { name: 'Tracked fields' }).click()
  await page.getByRole('option', { name: 'Status', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(second.getByRole('combobox', { name: 'Field changes' })).toContainText('Any selected field')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Draft saved')).toBeVisible()
  expect(definition.trigger).toEqual({ conditions: [
    { events: ['update'], beforeFilter: { field: 'status', op: 'eq', value: 'New' }, filter: { field: 'status', op: 'eq', value: 'Paid' } },
    { events: ['update'], fields: ['status'] },
  ] })
  await page.reload()
  await expect(page.locator('.react-flow__node')).toHaveCount(1)
  await expect(second.getByRole('button', { name: 'Remove Status' })).toBeVisible()
  const first = page.getByRole('region', { name: 'Condition 1' })
  for (const [name, value] of [['Before change', 'New'], ['After change', 'Paid']]) {
    await first.getByRole('button', { name }).click()
    const dialog = page.getByRole('dialog', { name })
    await expect(dialog.getByRole('combobox', { name: 'Value' })).toHaveValue(value)
    await dialog.getByRole('button', { name: 'Apply' }).click()
  }
  await second.getByRole('button', { name: 'Remove condition 2' }).click()
  await expect(second).toHaveCount(0)
  await page.getByRole('combobox', { name: 'Trigger type' }).click()
  await page.getByRole('option', { name: 'Action', exact: true }).click()
  await expect(page.getByRole('combobox', { name: 'Tracked fields' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Before change' })).toHaveCount(0)
})

test('one record action handles two forms in turn and retries only the failed subscriber', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await workspaceRoutes(page)
  const delivery = '58dbb38a-cf57-49bd-9608-1a1847553672'
  const webhook = '52a99a1b-7ee9-40a5-8700-67e0e302777d'
  const launches = [
    { id: run, version: 8, inline: true }, { id: delivery, version: 1, inline: true }, { id: webhook, version: 4, outgoing: true },
  ]
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { key: 'review', label: 'Review order', object, scope: 'record', placements: ['button'], version: 3, inline: true },
  ] } }))
  const commands: string[] = []
  await page.route('**/api/web/actions/review/*', route => {
    const preview = route.request().url().endsWith('/preview')
    commands.push(preview ? 'preview' : 'run')
    return route.fulfill(preview ? { json: { version: 3 } } : { status: 202, json: { id: run, version: 3, launches } })
  })
  const tasks = [run, delivery].map((id, index) => ({
    id, object, root: id, process: index ? 'delivery' : 'payment', node: 'check', status: 'waiting', delivery: 'inline',
    approval: true, task: { title: index ? 'Confirm shipping' : 'Confirm payment' }, form: { approved: { kind: 'boolean' } },
  }))
  await page.route('**/api/web/workflow-inbox', route => route.fulfill({ json: { items: tasks } }))
  await page.route('**/api/web/workflow-runs/*/answer', route => {
    const id = tasks.shift()!.id
    expect(route.request().url()).toMatch('/' + id + '/answer')
    commands.push(id)
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/web/workflow-runs/' + delivery + '/retry', route => {
    commands.push('retry')
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/web/workflow-runs/*', route => {
    const id = route.request().url().split('/').at(-1)
    expect([run, delivery]).toContain(id)
    return route.fulfill({ json: { id, object, canControl: true, node: 'send', process: id === delivery ? 'delivery' : 'payment',
      nodeLabel: id === delivery ? 'Ship order' : 'Issue receipt',
      status: id === run ? 'completed' : commands.includes('retry') ? 'running' : 'failed' } })
  })
  await page.goto('/crm/Order/record/' + orderId)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Review order' }).click()
  for (const name of ['Confirm payment', 'Confirm shipping']) {
    const form = page.getByRole('dialog', { name })
    await expect(form).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await form.getByRole('button', { name: 'Approve' }).click()
  }
  await card.getByRole('button', { name: 'Check status' }).click()
  const details = page.getByRole('dialog', { name: 'Review order' })
  await expect(details).toContainText('Webhook queued')
  await expect(details).toContainText('Completed · Issue receipt')
  await expect(details).toContainText('Failed · Ship order')
  await details.getByRole('button', { name: 'Retry failed step' }).click()
  await expect(details).toContainText('Running · Ship order')
  expect(commands).toEqual(['run', run, delivery, 'retry'])
})

test('a rejected launch updates the form and keeps compatible input without resubmitting', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await configureOrders(page)
  const requests: string[] = []
  let version = 1
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [{
    key: 'ship', label: 'Ship', object, scope: 'object', placements: ['button'], version,
    parameters: { comment: { kind: 'text', label: 'Message', required: true },
      ...(version === 2 && { reason: { kind: 'text', label: 'Reason', required: true } }) },
  }] } }))
  await page.route('**/api/web/actions/ship/*', route => {
    requests.push(route.request().url().split('/').at(-1)!)
    version = 2
    return route.fulfill({ status: 400, json: { error: 'invalid_workflow' } })
  })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Ship', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const input = dialog.getByRole('textbox', { name: 'Message' })
  await input.fill('Morning')
  await dialog.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: 'Reason' })).toBeEditable()
  await expect(input).toHaveValue('Morning')
  await expect(dialog).toContainText('The action form changed')
  expect(requests).toEqual(['run'])
})

test('workflow withdrawal recovery confirms the new revision without replacing local edits', async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await configureOrders(page)
  const definition = { label: 'Review', scope: 'object', object, start: 'later',
    nodes: { end: { kind: 'end' }, later: { kind: 'wait', seconds: 60, next: 'end' } } }
  let revision = 1, published = 1
  const changes: unknown[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/workflows/review', route => {
    if (route.request().method() === 'PUT') changes.push(route.request().postDataJSON())
    return route.fulfill({ json: { definition, revision, published, workingVersion: 1 } })
  })
  await page.route('**/api/web/admin/workflows/review/publish', async route => {
    changes.push(route.request().postDataJSON())
    await gate
    revision++
    published = 0
    return route.abort()
  })
  await page.goto('/crm/workflows/review')
  const seconds = page.getByLabel('Seconds', { exact: true })
  const save = page.getByRole('button', { name: 'Save', exact: true })
  const publish = page.getByRole('button', { name: 'Publish', exact: true })
  const before = await publish.boundingBox()
  await seconds.fill('65')
  await seconds.fill('66')
  await expect(seconds).toBeFocused()
  await expect(save).toBeDisabled()
  await expect(publish).toHaveAttribute('aria-busy', 'true')
  expect(await publish.boundingBox()).toEqual(before)
  release()
  await expect(save).toBeEnabled()
  await expect(seconds).toHaveValue('66')
  await save.click()
  await expect(save).toBeDisabled()
  expect(changes).toEqual([{ revision: 1, published: 1, active: false }, { revision: 2, published: 0,
    definition: expect.objectContaining({ nodes: expect.objectContaining({ later: expect.objectContaining({ seconds: 66 }) }) }) }])
})

test('an obsolete required field cannot block a compatible launch or duplicate a retry', async ({ page, iam }) => {
  iam.state = 'authenticated'
  await configureOrders(page)
  const requests: { path: string; key: string; body: unknown }[] = []
  await page.route('**/api/web/actions/ship/*', route => {
    const req = route.request()
    requests.push({ path: new URL(req.url()).pathname, key: req.headers()['idempotency-key'], body: req.postDataJSON() })
    return requests.length === 1 ? route.abort() : route.fulfill({ status: 202, json: { id: run, version: 2 } })
  })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Prepare shipment' }).click()
  const dialog = page.getByRole('dialog', { name: 'Prepare shipment' })
  const start = dialog.getByRole('button', { name: 'Run', exact: true })
  await expect(dialog.getByRole('button', { name: 'Check inputs' })).toHaveCount(0)
  await start.click()
  await expect(dialog).toContainText('Launch result unknown')
  await expect(dialog.getByRole('textbox', { name: 'Message' })).toBeDisabled()
  await start.click()
  await expect(dialog).toContainText('Process started')
  expect(requests).toEqual([{ path: '/api/web/actions/ship/run', key: expect.any(String), body: {} }, requests[0]])
})

test('one click on a global command without parameters starts it and reports withdrawal', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const action = { key: 'sync', scope: 'global', object: '', label: 'Sync', placements: ['button'], version: 1 }
  const requests: string[] = []
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: requests.length > 1 ? [] : [action] } }))
  await page.route('**/api/web/actions/sync/*', route => {
    const req = route.request()
    expect(req.postDataJSON()).toEqual({})
    requests.push(new URL(req.url()).pathname)
    return requests.length === 1 ? route.fulfill({ status: 202, json: { id: run, version: 1 } })
      : route.fulfill({ status: 404, json: { error: 'not_found' } })
  })
  await page.goto('/crm/profile')
  const bolt = page.getByRole('button', { name: 'Global actions' })
  const sync = page.getByRole('button', { name: 'Sync', exact: true })
  await bolt.click()
  await sync.click()
  const dialog = page.getByRole('dialog', { name: 'Sync' })
  await expect(dialog).toContainText('Process started')
  await dialog.getByRole('button', { name: 'Close' }).click()
  await bolt.click()
  await sync.click()
  const message = page.getByText('This action is no longer available.')
  const warning = page.getByRole('alert').filter({ has: message })
  await expect(message).toBeVisible()
  await expect(message).toBeInViewport({ ratio: 1 })
  await expect(bolt).toHaveCount(0)
  await warning.getByRole('button', { name: 'Close' }).click()
  await expect(warning).toHaveCount(0)
  expect(requests).toEqual(['/api/web/actions/sync/run', '/api/web/actions/sync/run'])
})
