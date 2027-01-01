import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Lifecycle, Trash } from './Trash'

afterEach(() => vi.unstubAllGlobals())

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const row = { id, version: 5, values: { name: 'Acme', code: null, city: null } }
const field = (key: string) => ({
  type: 'short_text', create: true, update: true, multiple: false, settings: { required: true, label: key },
  attributes: [{ key, role: 'value', kind: 'text', sortable: true }],
})
const schema = { object: 'Deal', revision: 'v1', maxHops: 2, fields: {
  code: field('code'), city: field('city'), private: { ...field('private'), update: false },
  customer: { ...field('customer'), relation: 'one' },
} }
const required = (key: string, target = id) => Response.json({
  error: 'validation_failed', issues: [{ object: 'Deal', id: target, code: 'required', field: key }],
}, { status: 400 })

function mount(handler: (path: string, init: RequestInit) => Response) {
  const calls = vi.fn(async (path: string, init: RequestInit) => handler(path, init))
  vi.stubGlobal('fetch', calls)
  const done = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Lifecycle dark={false} row={row} csrfToken="session" schema={schema} operation="restore" done={done} />
  </QueryClientProvider></I18nProvider>)
  return { calls, done }
}

async function click(name: string) {
  fireEvent.click(await screen.findByRole('button', { name }))
}

async function openRecordActions() {
  await userEvent.click(await screen.findByRole('button', { name: 'Record actions · Acme' }))
  await screen.findByRole('menuitem', { name: 'Restore' })
}

const trashed = { ...row, deletedAt: '2026-03-04T10:00:00Z' }
const prefix = '/api/web/records/Deal/'
const jobId = 'c012ab44-cbd6-4059-9f48-652fa5490ff4'
const purgeJob = { action: 'purge', mode: 'chunked', total: 51, processed: 0, state: 'queued', jobId }

function openTrash({
  admin = true, catalog = true, version = row.version, canPurge = true,
  page = () => [trashed], respond = () => { throw Error('unexpected command') },
}: {
  admin?: boolean; catalog?: boolean; version?: number; canPurge?: boolean
  page?: (offset: number, limit: number) => typeof trashed[]
  respond?: (path: string, init: RequestInit) => Response
} = {}) {
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    const path = url.slice(prefix.length)
    if (path.startsWith('trash?')) {
      const params = new URLSearchParams(path.split('?')[1])
      const offset = Number(params.get('offset'))
      const limit = Number(params.get('limit'))
      return Response.json({ items: page(offset, limit), limit, offset })
    }
    if (path === 'capabilities') {
      const body = JSON.parse(String(init.body))
      expect(body.trash).toBe(true)
      return Response.json({ revision: schema.revision, items: body.ids.map((id: string) =>
        ({ id, version, actions: canPurge ? ['restore', 'purge'] : ['restore'] })) })
    }
    return respond(path, init)
  })
  vi.stubGlobal('fetch', calls)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Trash dark={false} csrfToken="session" admin={admin} item={{ object: 'Deal', label: 'Deal', navigation: true, actions: catalog ? ['purge'] : [] }}
      schema={{ ...schema, titleField: 'name', fields: { name: field('name') } }} />
  </QueryClientProvider></I18nProvider>)
  return calls
}

it('searches only deleted titles in bounded batches and keeps purge scoped to the entire object', async () => {
  const rows: typeof trashed[] = Array.from({ length: 200 }, (_, index) => ({
    ...trashed, id: crypto.randomUUID(), values: { ...row.values, name: 'Old ' + index },
  }))
  rows.push(trashed)
  const calls = openTrash({ page: (offset, limit) => rows.slice(offset, offset + limit) })
  await screen.findByText('Old 0')
  const pages = screen.getByRole('navigation', { name: 'Record pages' })
  expect(pages).toHaveTextContent('1–50')
  expect(pages).not.toHaveTextContent('Total records')
  expect(within(pages).getByRole('combobox', { name: 'Records per page' })).toHaveTextContent('50')
  await click('Search')
  const input = screen.getByLabelText('Search', { selector: 'input' })
  fireEvent.change(input, { target: { value: ' ACME ' } })
  await screen.findByText('No matches in the loaded records')
  expect(screen.getByRole('button', { name: 'Empty trash' })).toBeDisabled()
  expect(calls.mock.calls.filter(([url]) => url.includes('limit=200'))).toHaveLength(1)
  await click('Search more records')
  await screen.findByText('Acme')
  await openRecordActions()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('button', { name: 'Search more records' })).toBeNull()
  await click('Empty trash')
  expect(await screen.findByRole('alertdialog')).toHaveTextContent(/Deal.*all pages.*regardless of filters/)
  await click('Cancel')
  fireEvent.change(input, { target: { value: 'old' } })
  await screen.findByText('Old 0')
  expect(screen.getByRole('navigation', { name: 'Record pages' })).toHaveTextContent('Total records 200')
  await click('Next page')
  await screen.findByText('Old 50')
  expect(screen.queryByText('Old 0')).toBeNull()
  expect(calls.mock.calls.filter(([url]) => url.includes('trash?')).map(([url]) => url)).toEqual([
    prefix + 'trash?limit=50&offset=0', prefix + 'trash?limit=200&offset=0', prefix + 'trash?limit=200&offset=200',
  ])
  expect(calls.mock.calls.every(([url]) => url.startsWith(prefix) && !url.endsWith('trash/empty'))).toBe(true)
  // A 200-row page shares the first request with the search batches. Clearing
  // the search must allow advancing past the first batch even after its end was found.
  await userEvent.click(screen.getByRole('combobox', { name: 'Records per page' }))
  await userEvent.click(await screen.findByRole('option', { name: '200' }))
  await click('Clear search')
  await screen.findByText('Old 199')
  expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled()
  await click('Next page')
  await screen.findByText('Acme')
  expect(screen.getByRole('navigation', { name: 'Record pages' })).toHaveTextContent('Total records 201')
})

it.each([{ admin: false }, { catalog: false }])('does not expose administrator commands without both grants %o', async options => {
  openTrash(options)
  await openRecordActions()
  expect(screen.queryByRole('menuitem', { name: 'Delete permanently' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Empty trash' })).toBeNull()
})

it.each([{ canPurge: false }, { version: 4 }])('requires a matching purge capability on the current record version %o', async options => {
  const calls = openTrash(options)
  await screen.findByText('Acme')
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2))
  if ('version' in options) {
    expect(screen.queryByRole('button', { name: 'Record actions · Acme' })).toBeNull()
  } else {
    await openRecordActions()
    expect(screen.queryByRole('menuitem', { name: 'Delete permanently' })).toBeNull()
  }
})

it('confirms one irreversible purge, sends its trash version once and reloads the first page', async () => {
  let removed = false
  const calls = openTrash({
    page: () => removed ? [] : [trashed],
    respond: () => { removed = true; return new Response(null, { status: 204 }) },
  })
  await openRecordActions()
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete permanently' }))
  expect(await screen.findByRole('alertdialog')).toHaveTextContent(/Acme.*cannot be undone/i)
  await click('Cancel')
  expect(removed).toBe(false)
  await openRecordActions()
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete permanently' }))
  await click('Confirm')
  await waitFor(() => expect(screen.queryByText('Acme')).toBeNull())
  const writes = calls.mock.calls.filter(([url]) => url.endsWith('/purge'))
  expect(writes).toHaveLength(1)
  const [[url, init]] = writes
  expect(url).toBe(prefix + 'trash/' + id + '/purge')
  expect(init.method).toBe('POST')
  expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'session', 'Idempotency-Key': expect.any(String) })
  expect(JSON.parse(String(init.body))).toEqual({ version: 5, confirm: true })
  expect(calls.mock.calls.at(-1)?.[0]).toBe(prefix + 'trash?limit=50&offset=0')
})

it('keeps a record with required links and refreshes the list on conflict', async () => {
  const calls = openTrash({ respond: () => Response.json({ error: 'record_in_use' }, { status: 409 }) })
  await openRecordActions()
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete permanently' }))
  await click('Confirm')
  expect(await screen.findByRole('alert')).toHaveTextContent(/requires this record/)
  expect(screen.getByText('Acme')).toBeVisible()
  expect(calls.mock.calls.filter(([url]) => url.endsWith('offset=0'))).toHaveLength(2)
})

it('accepts a concurrently emptied trash without polling or deleting later additions', async () => {
  let submitted = false
  const calls = openTrash({
    page: () => submitted ? [] : [trashed],
    respond() {
      submitted = true
      return Response.json({ action: 'purge', mode: 'chunked', total: 0, processed: 0, state: 'succeeded' })
    },
  })
  await screen.findByText('Acme')
  await click('Empty trash')
  await click('Confirm')
  await screen.findByText('No records')
  expect(screen.getByRole('status')).toHaveTextContent('Trash was already empty')
  expect(screen.getByRole('button', { name: 'Empty trash' })).toBeDisabled()
  expect(calls.mock.calls.some(([url]) => url.includes('/bulk/'))).toBe(false)
})

it('can retry status without queuing a duplicate job after a network failure', async () => {
  let attempt = 0
  const calls = openTrash({
    respond(path) {
      if (path === 'trash/empty') return Response.json(purgeJob, { status: 201 })
      if (!attempt++) return new Response(null, { status: 503 })
      return Response.json({ ...purgeJob, processed: 51, state: 'succeeded' })
    },
  })
  await screen.findByText('Acme')
  await click('Empty trash')
  await click('Confirm')
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not check the job status')
  expect(screen.getByRole('button', { name: 'Empty trash' })).toBeDisabled()
  await click('Retry')
  await screen.findByText(/51 \/ 51/)
  expect(calls.mock.calls.filter(([url]) => url === prefix + 'trash/empty')).toHaveLength(1)
  expect(calls.mock.calls.filter(([url]) => url === prefix + 'bulk/' + jobId)).toHaveLength(2)
})

it.each(['succeeded', 'failed'])('empties the whole object from the second page and refreshes after %s', async state => {
  let polls = 0
  const first = Array.from({ length: 50 }, (_, index) => ({ ...trashed, id: crypto.randomUUID(), values: { ...row.values, name: 'First ' + index } }))
  const calls = openTrash({
    page: offset => polls === 2 ? [{ ...trashed, values: { ...row.values, name: 'Later' } }] : offset ? [trashed] : first,
    respond(path) {
      if (path === 'trash/empty') return Response.json(purgeJob, { status: 201 })
      if (path !== 'bulk/' + jobId) throw Error(path)
      return Response.json({ ...purgeJob, state: ++polls === 1 ? 'running' : state, processed: polls === 2 && state === 'succeeded' ? 51 : 50 })
    },
  })
  await screen.findByText('First 0')
  await click('Next page')
  await screen.findByText('Acme')
  await click('Empty trash')
  expect(await screen.findByRole('alertdialog')).toHaveTextContent(/Deal.*all pages.*cannot be undone/i)
  expect(calls.mock.calls.some(([url]) => url.endsWith('/empty'))).toBe(false)
  await click('Confirm')
  expect(await screen.findByText(/50 \/ 51/)).toBeVisible()
  expect(screen.getByRole('button', { name: 'Empty trash' })).toBeDisabled()
  await screen.findByText('Later', {}, { timeout: 3500 })
  expect(await screen.findByRole(state === 'failed' ? 'alert' : 'status')).toHaveTextContent(state === 'failed' ? /50 \/ 51/ : /51 \/ 51/)
  const writes = calls.mock.calls.filter(([url]) => url === prefix + 'trash/empty')
  expect(writes).toHaveLength(1)
  expect(writes[0][1].headers).toMatchObject({ 'X-CSRF-Token': 'session', 'Idempotency-Key': expect.any(String) })
  expect(JSON.parse(String(writes[0][1].body))).toEqual({ confirm: true })
  expect(calls.mock.calls.filter(([url]) => url.endsWith('offset=0'))).toHaveLength(2)
})

it('keeps entered values through more validation errors, previews the correction and confirms once', async () => {
  const { calls, done } = mount((path, init) => {
    const body = JSON.parse(String(init.body))
    if (path.endsWith('/restore')) return Response.json({ ...row, version: 6 })
    if (!body.values?.code) return required('code')
    if (!body.values?.city) return required('city')
    return Response.json({ total: 3, counts: { Deal: 1, Note: 2 } })
  })
  await click('Restore')
  const code = await screen.findByRole('textbox', { name: 'code' })
  expect(code.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  expect(screen.getByRole('button', { name: 'Preview' })).toHaveClass('h-control-md')
  fireEvent.change(code, { target: { value: 'A01' } })
  await click('Preview')
  const city = await screen.findByRole('textbox', { name: 'city' })
  expect(screen.getByRole('textbox', { name: 'code' })).toHaveValue('A01')
  fireEvent.change(city, { target: { value: 'Lyon' } })
  await click('Preview')
  await screen.findByText(/Affected records.*3/)
  const confirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' })
  expect(confirm).toHaveClass('h-9')
  expect(done).not.toHaveBeenCalled()
  fireEvent.click(confirm)
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  const expected = { version: 5, values: { code: 'A01', city: 'Lyon' } }
  const [, , preview, commit] = calls.mock.calls
  expect(preview[0]).toBe('/api/web/records/Deal/' + id + '/lifecycle-preview')
  expect(JSON.parse(String(preview[1].body))).toEqual({ ...expected, action: 'restore' })
  expect(preview[1].headers).not.toHaveProperty('Idempotency-Key')
  expect(commit[0]).toBe('/api/web/records/Deal/trash/' + id + '/restore')
  expect(commit[1].headers).toHaveProperty('Idempotency-Key')
  expect(JSON.parse(String(commit[1].body))).toEqual(expected)
})

it.each([['code', 'different'], ['customer', id], ['private', id]])('does not edit an inaccessible or dependent %s', async (key, target) => {
  const { calls } = mount(() => required(key, target))
  await click('Restore')
  await screen.findByRole('alert')
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(calls).toHaveBeenCalledOnce()
})
