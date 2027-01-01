import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Audit } from './Audit'
import { Environment } from './Environment'
import { Jobs } from './Jobs'
import { Storage } from './Storage'

const id = '97ea885b-49f0-49d5-87be-7e4584dfed8a'
const record = '3b4dafc3-e753-4841-9c64-2656fa0ca895'
const at = '2026-03-24T11:25:00Z'
const group = { id: 'bulk', enabled: true, queues: 1, cron: '', timezone: 'UTC', nextRun: null }
const job = { id, group: 'bulk', kind: 'record_export', state: 'running', attempts: 2, processed: 15, createdAt: at }

function mount(Component: typeof Jobs, respond: (path: string, init: RequestInit) => Response) {
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    return respond(init.method + ' ' + url.slice('/api/web/'.length), init)
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  client.setQueryData(['web', 'iam', 'auth'], { subjectId: id })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <Component dark={false} csrfToken="csrf" />
  </QueryClientProvider></I18nProvider>)
  return fetch
}

const click = async (name: string, role = 'button') => userEvent.click(await screen.findByRole(role, { name }))
function fill(name: string, value: string) {
  fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } })
}
afterEach(() => vi.unstubAllGlobals())

it('keeps a failed OAuth batch for correction and clears the secret after a single save', async () => {
  const id = 'GOOGLE_OAUTH_CLIENT_ID'
  const secret = 'GOOGLE_OAUTH_CLIENT_SECRET'
  const state = (saved: boolean) => {
    const common = { source: saved ? 'override' : 'default', editable: true, apply: 'live', pending: null, oauthReady: saved }
    return Response.json([
      { ...common, name: id, default: '', value: saved ? 'example' : '' },
      { ...common, name: secret, configured: saved },
    ], { headers: { ETag: saved ? '"second"' : '"first"' } })
  }
  const writes: unknown[] = []
  mount(Environment, (path, init) => {
    if (path === 'GET admin/environment') return state(false)
    expect(path).toBe('PUT admin/environment')
    writes.push(JSON.parse(String(init.body)))
    if (writes.length === 1) return Response.json({ error: 'invalid_environment',
      issues: [{ code: 'invalid_oauth_credential', field: secret }] }, { status: 400 })
    return state(true)
  })
  const replacement = await screen.findByLabelText(secret)
  expect(replacement).toHaveAttribute('type', 'password')
  expect(replacement).toHaveValue('')
  fill(id, 'example')
  fireEvent.change(replacement, { target: { value: 'invalid private' } })
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent(secret)
  expect(screen.getByLabelText(id)).toHaveValue('example')
  expect(replacement).toHaveValue('invalid private')
  fireEvent.change(replacement, { target: { value: 'new-private' } })
  await click('Save')
  expect(await screen.findByText('Changes applied')).toBeVisible()
  expect(screen.getByLabelText(id)).toHaveValue('example')
  expect(screen.getByLabelText(id).closest('tr')).toHaveTextContent('OAuth configured')
  expect(screen.getByLabelText(secret)).toHaveAttribute('placeholder', 'Configured')
  expect(writes).toHaveLength(2)
  expect(writes[1]).toEqual({ revision: 'first', changes: [{ name: id, value: 'example' }, { name: secret, value: 'new-private' }] })
  expect(screen.getByLabelText(secret)).toHaveValue('')
  expect(document.body.innerHTML).not.toContain('new-private')
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
})

it('shows only names and active values in read-only inputs when a settings revision is unavailable', async () => {
  const fetch = mount(Environment, path => {
    expect(path).toBe('GET admin/environment')
    return Response.json([
      { name: 'HTTP_PORT', default: '3200', value: '8080', source: 'file', pending: null, editable: false, apply: 'address' },
      { name: 'MP_CRM_HOST', default: 'localhost', value: 'crm.test', source: 'file', pending: null, editable: false, apply: 'address' },
      { name: 'SESSION_TTL_MINUTES', default: '1440', value: '90', unit: 'minutes', source: 'file', pending: null, editable: true, apply: 'restart' },
      { name: 'DB_PASSWORD', configured: true, source: 'process', pending: null, editable: true, apply: 'restart' },
      { name: 'SSL_CERT_FILE', default: '', value: '', source: 'default', pending: null, editable: false, apply: 'restart' },
      { name: 'WORKFLOW_HTTP_ORIGINS', default: '', value: '', source: 'default', pending: null, editable: true, apply: 'restart' },
    ])
  })
  const table = await screen.findByRole('table', { name: 'Environment variables' })
  expect(within(table).getAllByRole('columnheader').map(el => el.textContent)).toEqual(['Variable', 'Value'])
  expect(table).not.toHaveTextContent(/default browser origin|Restart CRM|1440|Configuration file/)
  for (const [name, value] of [['HTTP_PORT', '8080'], ['MP_CRM_HOST', 'crm.test'], ['SESSION_TTL_MINUTES', '90']]) {
    const field = within(table).getByLabelText(name)
    expect(field).toHaveValue(value)
    expect(field).toHaveAttribute('readonly')
  }
  expect(within(table).getByLabelText('DB_PASSWORD')).toHaveAttribute('placeholder', 'Configured')
  expect(within(table).getByLabelText('WORKFLOW_HTTP_ORIGINS')).toHaveAttribute('placeholder', 'Disabled')
  expect(within(table).getByLabelText('SSL_CERT_FILE')).toHaveAttribute('placeholder', 'System trust store')
  expect(within(table).queryByRole('button')).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('pages the audit by event, filters on object and record, and renders projected details', async () => {
  const event = { eventId: 7, object: 'Album', id: record, action: 'update', at, version: 3, before: { name: 'Old' }, after: { name: 'New' } }
  const fetch = mount(Audit, path => {
    if (path === 'GET admin/audit?limit=50') return Response.json({ items: [event], nextBefore: 7 })
    if (path === 'GET admin/audit?limit=50&before=7') return Response.json({ items: [] })
    if (path === 'GET admin/audit?limit=100') return Response.json({ items: [event], nextBefore: 7 })
    expect(path).toBe('GET admin/audit?limit=100&object=Album&recordId=' + record)
    return Response.json({ items: [event] })
  })
  const table = await screen.findByRole('table', { name: 'Audit log' })
  expect(within(table).getByRole('cell', { name: record })).toBeVisible()
  const pager = screen.getByRole('navigation', { name: 'Record pages' })
  expect(pager).toHaveTextContent('1–1')
  expect(pager).not.toHaveTextContent('Total records')
  for (const header of within(table).getAllByRole('columnheader')) {
    expect(within(header).queryByRole('button')).toBeNull()
  }
  await click('Next page')
  await screen.findByText('No events.')
  expect(screen.getByRole('button', { name: 'Previous page' })).toBeEnabled()
  await click('Records per page', 'combobox')
  expect(screen.queryByRole('option', { name: '200' })).toBeNull()
  await click('100', 'option')
  expect(await screen.findByRole('button', { name: 'Previous page' })).toBeDisabled()
  fill('Object', 'Album')
  fill('Record ID', 'invalid')
  expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  fill('Record ID', record)
  await click('Apply')
  await click('Record actions · ' + event.eventId)
  await click('Details', 'menuitem')
  expect(await screen.findByRole('dialog')).toHaveTextContent('Old')
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('keeps schedule creation available without requesting a denied jobs overview', async () => {
  const fetch = mount(props => <Jobs {...props} canRead={false} />, path => {
    expect(path).toBe('GET records')
    return Response.json({ revision: 'r1', items: [{ object: 'Album', navigation: true, actions: ['read'] }] })
  })
  expect(screen.queryByRole('tab', { name: 'Queues' })).toBeNull()
  await click('Schedule export')
  await screen.findByText('Album')
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('opens a job editor for jobs.create without queue access', async () => {
  const calls = mount(props => <Jobs {...props} canCreate canRead={false} canManage={false} />, path => {
    if (path === 'GET records') return Response.json({ revision: 'r1', items: [{ object: 'Album', navigation: true, actions: ['read', 'update'] }] })
    return Response.json([])
  })
  await click('Update one record')
  await screen.findByText('Album')
  expect(screen.queryByRole('tab', { name: 'Queues' })).toBeNull()
  expect(calls.mock.calls.some(([url]) => url.includes('admin/jobs'))).toBe(false)
})

it('shows only monitoring controls for delegates with jobs.read', async () => {
  mount(props => <Jobs {...props} canManage={false} canCreate={false} />, path => {
    if (path === 'GET admin/jobs/groups') return Response.json([group])
    if (path === 'GET admin/jobs/schedules') return Response.json([
      { id: record, group: 'bulk', kind: 'record_export', subjectId: id, enabled: true, cron: '0 9 * * *', timezone: 'UTC', nextRun: null },
    ])
    return Response.json([])
  })
  expect(screen.queryByRole('button', { name: 'Update one record' })).toBeNull()
  await click('Queues', 'tab')
  await screen.findByRole('article', { name: 'Bulk operations (bulk)' })
  expect(screen.queryByRole('button', { name: 'Add queue' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Edit group' })).toBeNull()
  await click('Schedules', 'tab')
  await screen.findByText('0 9 * * *')
  for (const name of ['Schedule export', 'Record actions · ' + record]) {
    expect(screen.queryByRole('button', { name })).toBeNull()
  }
})

it('loads the authorized queue diagnostics, saves group settings and confirms extra capacity', async () => {
  let saved = false
  let created = false
  mount(Jobs, (path, init) => {
    if (path.startsWith('GET admin/jobs/runs?')) return Response.json([])
    if (path === 'GET admin/jobs/groups') return Response.json([{ ...group, cron: saved ? '0 7 * * *' : '', queues: created ? 2 : 1 }])
    if (path === 'GET admin/jobs/statistics') return Response.json([{ group: 'bulk', running: 1, queued: 0,
      failed: 0, canceled: 0, succeeded: 16, oldestAgeSeconds: 0 }])
    if (path === 'GET admin/jobs/queues') return Response.json([{ id, group: 'bulk', jobId: record }])
    if (path === 'PUT admin/jobs/groups/bulk') {
      expect(JSON.parse(String(init.body))).toEqual({ cron: '0 7 * * *', timezone: 'UTC', enabled: true })
      saved = true
      return new Response(null, { status: 204 })
    }
    expect(path).toBe('POST admin/jobs/groups/bulk/queues')
    expect(init.body).toBeUndefined()
    created = true
    return Response.json({ id: record, group: 'bulk' }, { status: 201 })
  })
  await click('Queues', 'tab')
  await screen.findByText('16')
  const header = screen.getByRole('heading', { name: 'Queue groups' }).closest('header')!
  expect(within(header).getByRole('button', { name: 'Add queue' })).toBeVisible()
  await click('Edit group')
  expect(await screen.findByRole('dialog', { name: 'Edit group · Bulk operations (bulk)' })).toHaveTextContent('Schedules')
  fill('Cron expression', '0 7 * * *')
  await userEvent.keyboard('{Escape}')
  expect(screen.getByRole('textbox', { name: 'Cron expression' })).toHaveValue('0 7 * * *')
  expect(saved).toBe(false)
  await click('Save')
  await screen.findByText(/0 7 \* \* \*/)
  await click('Add queue')
  const dialog = within(await screen.findByRole('dialog', { name: 'Add queue' }))
  expect(dialog.getByRole('combobox', { name: 'Group' })).toHaveTextContent('Bulk operations (bulk)')
  expect(dialog.getByText('1 → 2')).toBeVisible()
  expect(created).toBe(false)
  await click('Confirm')
  await screen.findByText('Queue added')
  await screen.findByText('2')
  expect(saved && created).toBe(true)
})

it('adds capacity only to the selected group and retains the group timing and other queues', async () => {
  const additions: string[] = []
  mount(Jobs, (path, init) => {
    if (path === 'GET admin/jobs/groups') return Response.json([
      group, { ...group, id: 'workflows', queues: 3 + additions.length, cron: '0 6 * * *', timezone: 'Europe/Moscow', enabled: false },
      { ...group, id: 'custom_group' },
    ])
    if (path.startsWith('GET ')) return Response.json([])
    expect(init.body).toBeUndefined()
    additions.push(path)
    return Response.json({ id: record, group: 'workflows' }, { status: 201 })
  })
  await click('Queues', 'tab')
  const workflows = within(await screen.findByRole('article', { name: 'Workflows (workflows)' }))
  expect(workflows.getByText('Europe/Moscow')).toBeVisible()
  await click('Add queue')
  await click('Group', 'combobox')
  await click('Workflows (workflows)', 'option')
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('3 → 4')).toBeVisible()
  expect(dialog.getByText(/group is disabled/i)).toBeVisible()
  await click('Close')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(additions).toEqual([])
  await click('Add queue')
  await click('Group', 'combobox')
  expect(await screen.findByRole('option', { name: 'custom_group' })).toBeVisible()
  await click('Workflows (workflows)', 'option')
  await click('Confirm')
  await workflows.findByText('4')
  expect(workflows.getByText('0 6 * * *')).toBeVisible()
  expect(within(screen.getByRole('article', { name: 'Bulk operations (bulk)' })).getByText('1')).toBeVisible()
  expect(additions).toEqual(['POST admin/jobs/groups/workflows/queues'])
})

it('refreshes capacity after a lost response without submitting a duplicate queue', async () => {
  let additions = 0
  mount(Jobs, path => {
    if (path === 'GET admin/jobs/groups') return Response.json([{ ...group, queues: 1 + additions }])
    if (path.startsWith('GET ')) return Response.json([])
    expect(path).toBe('POST admin/jobs/groups/bulk/queues')
    additions++
    return Response.json({ error: 'unavailable' }, { status: 503 })
  })
  await click('Queues', 'tab')
  await screen.findByRole('article', { name: 'Bulk operations (bulk)' })
  await click('Add queue')
  await click('Confirm')
  const dialog = within(screen.getByRole('dialog'))
  expect(await dialog.findByRole('alert')).toHaveTextContent('Check the queue count')
  expect(dialog.getByText('2 → 3')).toBeVisible()
  await click('Close')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(additions).toBe(1)
  expect(screen.queryByText('Queue added')).toBeNull()
})

it('keeps unattributed runs read-only and cancels an owned import or export only after confirmation', async () => {
  let canceled = false
  mount(Jobs, path => {
    if (path === 'GET admin/jobs/groups') return Response.json([group])
    if (path.startsWith('GET admin/jobs/runs?')) return Response.json([job])
    if (path.startsWith('GET jobs?')) return Response.json([{ ...job, state: canceled ? 'canceled' : 'running' }])
    expect(path).toBe('DELETE jobs/' + id)
    canceled = true
    return Response.json({ ...job, state: 'canceled' })
  })
  await click('Record actions · ' + id)
  expect(screen.queryByRole('menuitem', { name: 'Cancel job' })).toBeNull()
  await click('Details', 'menuitem')
  expect(await screen.findByRole('dialog')).toHaveTextContent(id)
  await click('Close')
  await click('My imports and exports', 'tab')
  await click('Record actions · ' + id)
  await click('Cancel job', 'menuitem')
  expect(canceled).toBe(false)
  await click('Confirm')
  await screen.findByText('Canceled')
  expect(canceled).toBe(true)
})

it('uses the server cancellation permission for an owned scheduled change and refreshes the run', async () => {
  let canceled = false
  mount(Jobs, path => {
    if (path === 'GET admin/jobs/groups') return Response.json([group])
    if (path.startsWith('GET admin/jobs/runs?')) return Response.json([
      { ...job, kind: 'record_batch', runAt: at, canCancel: canceled ? undefined : true, state: canceled ? 'canceled' : 'queued' },
      { ...job, id: record, kind: 'record_batch', state: 'queued' },
    ])
    expect(path).toBe('DELETE jobs/' + id)
    canceled = true
    return Response.json({ ...job, kind: 'record_batch', state: 'canceled' })
  })
  await click('Record actions · ' + id)
  await click('Cancel job', 'menuitem')
  expect(canceled).toBe(false)
  await click('Confirm')
  await screen.findByText('Canceled')
  for (const key of [id, record]) {
    await click('Record actions · ' + key)
    await screen.findByRole('menuitem', { name: 'Details' })
    expect(screen.queryByRole('menuitem', { name: 'Cancel job' })).toBeNull()
    await userEvent.keyboard('{Escape}')
  }
})

it('protects system schedules and submits a recurring export with the selected object', async () => {
  let sent = false
  mount(Jobs, (path, init) => {
    if (path === 'GET admin/jobs/groups') return Response.json([group])
    if (path.startsWith('GET admin/jobs/runs?')) return Response.json([])
    if (path === 'GET records') return Response.json({ revision: 'r1', items: [{ object: 'Album', navigation: true, actions: ['read'] }] })
    const schedule = { id: record, group: 'bulk', kind: 'record_export', subjectId: id, enabled: true, cron: '0 9 * * *', timezone: 'UTC', nextRun: null }
    if (path === 'GET admin/jobs/schedules') return Response.json(sent ? [schedule] : [{ ...schedule, kind: 'trash_retention', subjectId: '' }])
    expect(path).toBe('POST admin/jobs/schedules')
    expect(JSON.parse(String(init.body))).toEqual({ group: 'bulk', kind: 'record_export', enabled: true, cron: '0 9 * * *',
      timezone: 'UTC', payload: { object: 'Album', batchSize: 50 } })
    sent = true
    return Response.json(schedule, { status: 201 })
  })
  await click('Schedules', 'tab')
  await screen.findByText('Trash retention')
  expect(screen.queryByRole('button', { name: 'Record actions · ' + record })).toBeNull()
  await click('Schedule export')
  await screen.findByText('Album')
  fill('Cron expression', '0 9 * * *')
  await click('Save')
  await click('Record actions · ' + record)
  await screen.findByRole('menuitem', { name: 'Replace schedule' })
  expect(sent).toBe(true)
})

it('edits the schedule of an owned export without loading or sending its selection', async () => {
  let cron = '0 9 * * *'
  mount(Jobs, (path, init) => {
    if (path === 'GET admin/jobs/groups') return Response.json([group])
    if (path.startsWith('GET admin/jobs/runs?')) return Response.json([])
    const schedule = { id: record, group: 'bulk', kind: 'record_export', subjectId: id, enabled: true, cron, timezone: 'UTC', nextRun: null }
    if (path === 'GET admin/jobs/schedules') return Response.json([schedule, { ...schedule, subjectId: record, id }])
    expect(path).toBe('PATCH admin/jobs/schedules/' + record)
    expect(JSON.parse(String(init.body))).toEqual({ enabled: true, timezone: 'UTC', cron: '0 11 * * *' })
    cron = '0 11 * * *'
    return Response.json({ ...schedule, cron })
  })
  await click('Schedules', 'tab')
  await click('Record actions · ' + id)
  await screen.findByRole('menuitem', { name: 'Delete schedule' })
  expect(screen.queryByRole('menuitem', { name: 'Edit schedule' })).toBeNull()
  expect(screen.queryByRole('menuitem', { name: 'Replace schedule' })).toBeNull()
  await userEvent.keyboard('{Escape}')
  await click('Record actions · ' + record)
  await click('Edit schedule', 'menuitem')
  expect(screen.queryByRole('combobox', { name: 'Object' })).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Cron expression' })).toHaveValue(cron)
  fill('Cron expression', '0 11 * * *')
  await click('Save')
  await screen.findAllByText('0 11 * * *')
})

it.each([false, true])('queues a versioned patch and retries it unchanged after a lost response (deferred %s)', async deferred => {
  const keys: (string | null)[] = []
  mount(Jobs, (path, init) => {
    if (path === 'GET admin/jobs/groups') return Response.json([group])
    if (path.startsWith('GET admin/jobs/runs?')) return Response.json([])
    if (path === 'GET records') return Response.json({ revision: 'r1', items: [{ object: 'Album', navigation: true, actions: ['read', 'update'] }] })
    if (path === 'GET records/Album/schema') return Response.json({ object: 'Album', maxHops: 1, revision: 'r1', fields: {
      name: { type: 'short_text', create: true, update: true, multiple: false, attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true }] },
    } })
    if (path === 'POST records/Album/query') return Response.json({ items: [{ id: record, version: 4, values: { name: 'Spring' } }] })
    if (path === 'GET records/Album/' + record) return Response.json({ id: record, version: 4, values: { name: 'Old' } })
    expect(path).toBe('POST records/Album/bulk')
    keys.push(new Headers(init.headers).get('Idempotency-Key'))
    expect(keys[0]).toBeTruthy()
    expect(JSON.parse(String(init.body))).toEqual({ mode: 'chunked', action: 'update', items: [{ id: record, version: 4 }],
      values: { name: 'New' }, ...(deferred ? { runAt: new Date(2027, 11, 27, 12, 30).toISOString() } : {}) })
    if (keys.length === 1) return Response.json({ error: 'unavailable' }, { status: 503 })
    return Response.json({ state: 'queued', mode: 'chunked', jobId: id, action: 'update', total: 1, processed: 0 }, { status: 201 })
  })
  await click('Update one record')
  await screen.findByText('Album')
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.queryByRole('textbox', { name: 'Record ID' })).toBeNull()
  if (deferred) {
    await userEvent.click(dialog.getByRole('combobox', { name: 'Record' }))
    await click('Spring', 'option')
    expect(dialog.queryByRole('button', { name: 'Load record' })).toBeNull()
  } else {
    await userEvent.click(dialog.getByText('Enter record ID'))
    fill('Record ID', record)
    await click('Load record')
  }
  await dialog.findByDisplayValue('Old')
  expect(dialog.getByRole('button', { name: 'Queue update' })).toBeDisabled()
  fill('Name', 'New')
  if (deferred) await userEvent.type(dialog.getByRole('textbox', { name: /^Run at/ }), '122720271230')
  await click('Queue update')
  await dialog.findByRole('alert')
  await click('Queue update')
  await dialog.findByText('Job queued')
  expect(keys).toEqual([keys[0], keys[0]])
  expect(screen.getByRole('dialog')).toHaveTextContent(id)
})

it('blocks a removed replica until a different connection is selected', async () => {
  const entries = [
    { id: 'local', name: 'Local', type: 'local' },
    { id: record, name: 'Main', type: 's3' },
    { id, name: 'Backup', type: 'webdav' },
  ]
  mount(props => <Storage {...props} catalog={false} canRead canManage go={vi.fn()} />, target => {
    if (target === 'GET admin/storage/connections') return Response.json(entries)
    expect(target).toBe('GET admin/storage/assignments')
    return Response.json([{ purpose: 'backups', primaryId: 'local', replicaId: null }])
  })
  await click('Primary', 'combobox')
  await click('Main', 'option')
  await click('Replica', 'combobox')
  await click('Backup', 'option')
  expect(screen.getByRole('combobox', { name: 'Primary' })).toHaveTextContent('Main')
  expect(screen.getByRole('combobox', { name: 'Replica' })).toHaveTextContent('Backup')
  entries.pop()
  await click('Refresh')
  expect(await screen.findByRole('alert')).toHaveTextContent('Choose another connection')
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  await click('Replica', 'combobox')
  await click('Local', 'option')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('combobox', { name: 'Primary' })).toHaveTextContent('Main')
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
})

it('keeps checking a saved Yandex Disk when new sign-in is unavailable', async () => {
  mount(props => <Storage {...props} catalog canRead canManage go={vi.fn()} />, target => {
    if (target === 'GET admin/storage/oauth' || target === 'GET admin/storage/assignments') return Response.json([])
    if (target === 'GET admin/storage/connections/' + id + '/status') return Response.json({ id, reachable: true })
    expect(target).toBe('GET admin/storage/connections')
    return Response.json([{ id, name: 'Reports', type: 'yandex_disk', oauth: true }])
  })
  expect(await screen.findByText('Reports')).toBeVisible()
  expect(await screen.findByText(/configure Yandex OAuth/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Replace credentials' })).toBeNull()
  expect(screen.queryByRole('button', { name: /account Yandex Disk/ })).toBeNull()
  await click('Check')
  expect(await screen.findByText('Check passed')).toBeVisible()
  expect(screen.getByText(/configure Yandex OAuth/)).toBeVisible()
})

it('lets the user cancel full Drive access before reauthorizing an existing account', async () => {
  const fetch = mount(props => <Storage {...props} catalog canRead canManage go={vi.fn()} />, target => {
    if (target === 'GET admin/storage/oauth') return Response.json(['google_drive'])
    if (target === 'GET admin/storage/assignments') return Response.json([])
    expect(target).toBe('GET admin/storage/connections')
    return Response.json([{ id, name: 'Drive archive', type: 'google_drive', oauth: true }])
  })
  await click('Replace credentials')
  await click('Sign in with Google')
  const warning = await screen.findByRole('alertdialog', { name: 'Full access to Google Drive' })
  expect(warning).toHaveTextContent('view, create, edit and delete')
  expect(warning).toHaveTextContent('outside the selected folder')
  await userEvent.click(within(warning).getByRole('button', { name: 'Cancel' }))
  expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Drive archive')
  expect(fetch.mock.calls.some(([, request]) => request.method === 'POST')).toBe(false)
})

it('keeps Google Drive and the existing connection visible when the installation client is removed', async () => {
  mount(props => <Storage {...props} catalog canRead canManage go={vi.fn()} />, target => {
    if (target === 'GET admin/storage/oauth' || target === 'GET admin/storage/assignments') return Response.json([])
    expect(target).toBe('GET admin/storage/connections')
    return Response.json([{ id, name: 'Drive archive', type: 'google_drive', oauth: true }])
  })
  expect(await screen.findByText('Drive archive')).toBeVisible()
  expect(await screen.findByText(/configure OAuth for this service/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Replace credentials' })).toBeNull()
  await click('Add another account Google Drive')
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull()
  expect(screen.getByLabelText('Service account key (JSON)')).toBeInTheDocument()
})

it('explains a changed storage destination and keeps replacement credentials private for correction', async () => {
  const path = 'admin/storage/connections'
  const fetch = mount(props => <Storage {...props} catalog canRead canManage go={vi.fn()} />, target => {
    if (target === 'GET admin/storage/oauth') return Response.json([])
    if (target === 'GET ' + path) return Response.json([{ id, name: 'Accounting', type: 's3' }])
    if (target === 'GET admin/storage/assignments') return Response.json([])
    expect(target).toBe('PUT ' + path + '/' + id + '/credentials')
    return Response.json({ error: 'storage_conflict' }, { status: 409 })
  })
  await click('Replace credentials')
  for (const [field, value] of [['Bucket', 'other'], ['Access key ID', 'replacement'], ['Secret access key', 'new-secret']]) {
    fireEvent.change(screen.getByLabelText(field), { target: { value } })
  }
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent('The destination must stay the same')
  expect(screen.getByLabelText('Bucket')).toHaveValue('other')
  expect(screen.getByLabelText('Secret access key')).toHaveAttribute('type', 'password')
  expect(screen.getByLabelText('Secret access key')).toHaveValue('new-secret')
  expect(screen.getByRole('alert')).not.toHaveTextContent('new-secret')
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('keeps rejected origins in the form and can disable direct requests over a nonempty source', async () => {
  const name = 'WORKFLOW_HTTP_ORIGINS'
  const changes: unknown[] = []
  mount(Environment, (path, init) => {
    if (path === 'GET admin/environment') return Response.json([
      { name, source: 'process', value: 'https://original.example.org', default: '', editable: true, apply: 'restart', pending: null },
    ], { headers: { ETag: '"current"' } })
    changes.push(JSON.parse(String(init.body)).changes)
    return Response.json({ error: 'invalid_environment', issues: [{ code: changes.length === 1
      ? 'invalid_workflow_origins' : 'installation_unavailable', field: name }] }, { status: 400 })
  })
  const field = await screen.findByLabelText(name)
  fill(name, 'http://invalid.example.org')
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent('WORKFLOW_HTTP_ORIGINS · Enter public HTTPS origins')
  expect(field).toHaveValue('http://invalid.example.org')
  expect(field).toHaveAttribute('aria-invalid', 'true')
  await click('Undo change')
  await click('Disable direct requests')
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent('Check the installation files')
  expect(changes).toEqual([[{ name, value: 'http://invalid.example.org' }], [{ name, value: '' }]])
})

it('edits individual connection fields and keeps a rejected password private for correction', async () => {
  const writes: unknown[] = []
  const names = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'REDIS_HOST', 'REDIS_PORT', 'REDIS_PASSWORD']
  mount(Environment, (path, init) => {
    if (path === 'GET admin/environment') return Response.json(names.map(name => ({
      name, editable: true, apply: 'restart', pending: null, source: 'process',
      ...name.endsWith('_PASSWORD') ? { configured: true } : { value: 'original', default: '' },
    })), { headers: { ETag: '"first"' } })
    writes.push(JSON.parse(String(init.body)))
    return Response.json({ error: 'invalid_environment',
      issues: [{ field: 'DB_PASSWORD', code: 'postgres_unavailable' }] }, { status: 400 })
  })
  const password = await screen.findByLabelText('DB_PASSWORD')
  for (const name of names) {
    const input = screen.getByLabelText(name)
    expect(input).toHaveValue(name.endsWith('_PASSWORD') ? '' : 'original')
    expect(input).toHaveAttribute('type', name.endsWith('_PASSWORD') ? 'password' : 'text')
  }
  fill('DB_HOST', '')
  expect(screen.getByLabelText('DB_HOST')).toHaveValue('')
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  fill('DB_HOST', 'original')
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  fireEvent.change(password, { target: { value: 'replacement' } })
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent('DB_PASSWORD · Cannot connect to PostgreSQL.')
  expect(password).toHaveValue('replacement')
  expect(password).toHaveAttribute('aria-invalid', 'true')
  expect(writes).toEqual([{ revision: 'first', changes: [{ name: 'DB_PASSWORD', value: 'replacement' }] }])
})

it('keeps deployment controls read-only and uses the checked origin for administrator sign-in', async () => {
  let writes = 0
  const origin = 'https://new.example'
  const address = 'HTTP_TRUSTED_ORIGIN'
  mount(Environment, (path, init) => {
    if (path === 'GET admin/environment') return Response.json([
      { name: address, value: 'http://localhost:3200', source: 'default', default: 'http://localhost:3200', editable: true, apply: 'address', pending: null },
      { name: 'HTTP_PORT', value: '3200', source: 'process', default: '3200', editable: false, apply: 'address', pending: null },
      { name: 'MP_CRM_HOST', value: 'localhost', source: 'process', default: 'localhost', editable: false, apply: 'address', pending: null },
    ], { headers: writes === 2
      ? { ETag: '"current"', 'X-Settings-Restart': 'trial', 'X-Settings-Login-Origin': origin } : { ETag: '"current"' } })
    writes++
    if (writes === 1) return Response.json({ error: 'invalid_environment', issues: [{ code: 'invalid_origin', field: address }] }, { status: 400 })
    expect(JSON.parse(String(init.body))).toEqual({ revision: 'current', changes: [{ name: address, value: 'https://NEW.example:443' }] })
    return Response.json({ revision: 'trial', loginOrigin: origin }, { status: 202 })
  })
  const input = await screen.findByLabelText(address)
  expect(screen.getByLabelText('HTTP_PORT')).toHaveAttribute('readonly')
  expect(screen.getByLabelText('MP_CRM_HOST')).toHaveAttribute('readonly')
  fill(address, 'https://example.org/login')
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP_TRUSTED_ORIGIN · Enter an HTTP or HTTPS origin')
  expect(input).toHaveValue('https://example.org/login')
  fill(address, 'https://NEW.example:443')
  await click('Save')
  const link = await screen.findByRole('link', { name: origin })
  expect(link).toHaveAttribute('href', origin + '/crm/environment')
  expect(screen.getByRole('status')).toHaveTextContent('Sign in as an administrator')
  expect(screen.queryByText('Changes applied')).toBeNull()
  expect(writes).toBe(2)
})

it('stages limits and direct client attribution while keeping operator paths read-only', async () => {
  const size = 'MAX_UPLOAD_SIZE_MIB'
  const proxy = 'HTTP_TRUSTED_PROXY'
  const session = 'SESSION_TTL_MINUTES'
  const writes: unknown[] = []
  mount(Environment, (path, init) => {
    if (path === 'GET admin/environment') return Response.json([
      { name: 'STORAGE_DIR', value: '/data', source: 'process', default: '/local', pending: null, apply: 'restart', editable: false },
      { name: proxy, value: 'proxy', source: 'process', default: '', pending: null, apply: 'restart', editable: true },
      { name: size, value: '2', source: 'file', default: '200', unit: 'MiB', pending: null, apply: 'restart', editable: true },
      { name: session, value: '13', source: 'override', original: { source: 'process', value: '37' },
        default: '1440', unit: 'minutes', pending: null, apply: 'restart', editable: true },
    ], { headers: { ETag: '"current"' } })
    writes.push(JSON.parse(String(init.body)))
    return Response.json({ error: 'invalid_environment', issues: [{ code: 'invalid_upload_limit', field: size }] }, { status: 400 })
  })
  const field = await screen.findByLabelText(size)
  expect(screen.getByLabelText('STORAGE_DIR')).toHaveAttribute('readonly')
  expect(screen.getByLabelText('STORAGE_DIR')).toHaveValue('/data')
  expect(screen.getByLabelText(session)).toHaveValue('13')
  fill(size, '0')
  await click('Use direct peer')
  await click('Use original source')
  expect(screen.getByLabelText(session)).toHaveValue('37')
  expect(screen.getByLabelText(proxy)).toHaveValue('')
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent('MAX_UPLOAD_SIZE_MIB · Enter a whole number from 1 to 8589934591 MiB')
  expect(field).toHaveValue('0')
  expect(field).toHaveAttribute('aria-invalid', 'true')
  expect(writes).toEqual([{ revision: 'current', changes: [
    { name: size, value: '0' }, { name: proxy, value: '' }, { name: session, reset: true },
  ] }])
})

it('keeps a single safe explanation after a failed write, without copying submitted data', async () => {
  const { DiagnosticHistory, useDiagnosticHistory } = await import('./DiagnosticReport')
  const { request } = await import('../records')
  function History() {
    useDiagnosticHistory('csrf')
    return <DiagnosticHistory dark={false} />
  }
  const event = { eventId: id, code: 'invalid_record', truncated: true, additional: 2, reasons: [
    { code: 'max_length', row: 4, label: 'Order title', target: { scope: 'record', path: ['privateField'] }, message: { key: 'max_length', params: { maxLength: 8765 } } },
    { code: 'required', row: 3, target: { scope: 'record', path: ['privateField'] }, message: { key: 'required', params: { value: 'sensitive' } } },
  ] }
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  mount(History, () => Response.json({ error: 'invalid_record', diagnostic: event }, { status: 400 }))
  for (let index = 0; index < 2; index++) await expect(request('records', { method: 'POST', csrfToken: 'csrf' })).rejects.toThrow()
  fireEvent.click(await screen.findByRole('button', { name: 'Copy safe details' }))
  expect(writeText).toHaveBeenCalledOnce()
  const details = writeText.mock.calls[0][0]
  expect(details).toContain(id)
  expect(details).toContain('required')
  expect(details).toContain('3')
  expect(details).not.toMatch(/privateField|sensitive/)
  expect(details).toContain('8765')
  expect(details).toContain('Order title')
  expect(screen.getByText(/Order title · Enter at most 8765 characters/)).toBeVisible()
  writeText.mockRestore()
})

it('restores only the recipient’s explanations without a schema or a record read', async () => {
  const { DiagnosticHistory, useDiagnosticHistory } = await import('./DiagnosticReport')
  const { reportDiagnostic } = await import('../diagnostics')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  function History() {
    useDiagnosticHistory('one-session')
    return <DiagnosticHistory dark={false} />
  }
  function mountHistory(subjectId: string) {
    const client = new QueryClient()
    client.setQueryData(['web', 'iam', 'auth'], { subjectId })
    return render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
      <History />
    </QueryClientProvider></I18nProvider>)
  }
  const original = mountHistory('recipient')
  reportDiagnostic('one-session', { eventId: id, code: 'invalid_record', reasons: [
    { code: 'min', label: 'Amount', target: { scope: 'record', path: ['amount'] }, message: { key: 'min', params: { min: '2.00' } } },
    { code: 'unknown_internal_reason', label: 'Quantity', target: { scope: 'record', path: [] }, message: { key: 'unknown' } },
  ] })
  original.unmount()
  const other = mountHistory('other')
  expect(screen.queryByRole('button', { name: 'Copy safe details' })).toBeNull()
  other.unmount()
  mountHistory('recipient')
  expect(await screen.findByText('Amount · Enter a value of at least 2.00.')).toBeVisible()
  expect(screen.getByText(/Quantity · Invalid field value/)).toBeVisible()
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps a failed worksheet row once across history refresh, reload and language change', async () => {
  const { DiagnosticHistory, useDiagnosticHistory } = await import('./DiagnosticReport')
  const diagnostic = { eventId: job.id, code: 'permanent_failure', reasons: [
    { code: 'max_length', row: 7, label: 'Album', target: { scope: 'record', path: ['title'] }, message: { key: 'max_length', params: { maxLength: 16 } } },
  ] }
  const fetch = vi.fn(async () => Response.json([{ ...job, kind: 'record_import', state: 'failed', diagnostic, rowFailure: { row: 6 } }]))
  vi.stubGlobal('fetch', fetch)
  function History() {
    useDiagnosticHistory('csrf')
    return <DiagnosticHistory dark={false} />
  }
  function mountHistory(locale: 'ru' | 'en') {
    const client = new QueryClient()
    client.setQueryData(['web', 'iam', 'auth'], { subjectId: 'worksheet-owner' })
    return render(<I18nProvider i18n={createI18n([locale])}><QueryClientProvider client={client}>
      <History />
      {locale === 'en' && <Jobs dark={false} csrfToken="csrf" canRead={false} canManage={false} />}
    </QueryClientProvider></I18nProvider>)
  }
  const original = mountHistory('en')
  expect(await screen.findByText(/Source row 7 · Album/)).toBeVisible()
  await click('Refresh')
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  await click('Record actions · ' + job.id)
  await click('Details', 'menuitem')
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getByText('7')).toBeVisible()
  expect(dialog.queryByText('6')).toBeNull()
  original.unmount()
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  mountHistory('ru')
  expect(await screen.findByText(/Строка источника 7 · Album/)).toBeVisible()
  await click('Скопировать безопасные подробности')
  const copy = JSON.parse(writeText.mock.calls[0][0])
  expect(copy.reasons).toEqual([expect.objectContaining({ row: 7, message: expect.stringContaining('Строка источника 7') })])
  expect(fetch).toHaveBeenCalledTimes(2)
  writeText.mockRestore()
})
