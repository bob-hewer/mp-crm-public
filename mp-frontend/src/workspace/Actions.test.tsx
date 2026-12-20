import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { runSchema, WorkflowDialog } from './Actions'
import { CardActionWidget } from './CardActionWidget'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const processId = 'cfc61e51-75c5-45a1-9ae3-e87d793cd3f9'
const schema = { object: 'Album', revision: 'r1', maxHops: 1, fields: {} }
const action = { key: 'quote', object: 'Album', label: 'Make offer', scope: 'record', version: 3, placements: ['button'],
  parameters: { quantity: { kind: 'integer', required: true }, amount: { kind: 'decimal', required: true } } }
const assignment = { id: processId, object: 'Album', process: 'review', node: 'accept', recordId: id,
  status: 'waiting', approval: true, form: { approved: { kind: 'boolean', required: true } } }

async function open(other: (url: string, init: RequestInit) => Response) {
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/web/actions') return Response.json({ items: [action, { ...action, key: 'batch', label: 'Private', placements: ['api'] },
      { ...action, key: 'all', label: 'All records', scope: 'object' }, { ...action, key: 'some', label: 'Selection', scope: 'selection' }] })
    return other(url, init)
  })
  vi.stubGlobal('fetch', mock)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <CardActionWidget dark={false} id={id} csrfToken="csrf" schema={schema} />
  </QueryClientProvider></I18nProvider>)
  await screen.findByRole('button', { name: 'Make offer' })
  expect(screen.queryByText('Private')).not.toBeInTheDocument()
  expect(screen.queryByText('All records')).not.toBeInTheDocument()
  expect(screen.queryByText('Selection')).not.toBeInTheDocument()
  expect(mock.mock.calls.map(([url]) => url)).toEqual(['/api/web/actions'])
  return mock
}
afterEach(() => vi.unstubAllGlobals())

it('announces pending actions without showing a placeholder command', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', async (url: string) => {
    await pending
    return Response.json({ items: url.endsWith('/actions') ? [action] : [] })
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <CardActionWidget dark={false} id={id} csrfToken="csrf" schema={schema} />
  </QueryClientProvider></I18nProvider>)
  const status = await screen.findByRole('status')
  expect(status).toHaveTextContent('Loading…')
  expect(status.closest('.sr-only')).not.toBeNull()
  expect(screen.queryByRole('menuitem')).toBeNull()
  release()
  expect(await screen.findByRole('button', { name: 'Make offer' })).toBeVisible()
  expect(screen.queryByRole('status')).toBeNull()
})

it('requires a preview and sends typed input for a record action with a stable key on retry', async () => {
  const keys: (string | null)[] = []
  const mock = await open((url, init) => {
    if (url === '/api/web/workflow-runs/' + processId) return Response.json({
      ...assignment, status: 'running', nodeLabel: 'Review the offer', processLabel: action.label,
    })
    expect(JSON.parse(String(init.body))).toEqual({ id, values: { quantity: 3, amount: '59.30' } })
    const headers = new Headers(init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('csrf')
    keys.push(headers.get('Idempotency-Key'))
    if (url.endsWith('preview')) return Response.json({ version: 3 })
    if (keys.length === 2) throw new TypeError('network')
    return Response.json({ id: processId, version: 3 }, { status: 202 })
  })
  await userEvent.click(screen.getByRole('button', { name: 'Make offer' }))
  await userEvent.type(await screen.findByLabelText('Quantity'), '3')
  await userEvent.type(screen.getByLabelText('Amount'), '59.30')
  await userEvent.click(screen.getByRole('button', { name: 'Check inputs' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Run process' }))
  await screen.findByRole('alert')
  await userEvent.click(screen.getByRole('button', { name: 'Run process' }))
  await screen.findByText('Process started')
  expect(screen.queryByText(processId)).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Check status' }))
  expect(await screen.findByText('Running · Review the offer')).toBeVisible()
  expect(keys[0]).toBeNull()
  expect(keys[1]).toBeTruthy()
  expect(keys[2]).toBe(keys[1])
  expect(mock.mock.calls.filter(([url]) => url.endsWith('/run'))).toHaveLength(2)
})

it('only sends an explicit decision for the selected assignment using its current node', async () => {
  let attempts = 0
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('/api/web/workflow-runs/' + processId + '/answer')
    expect(JSON.parse(String(init.body))).toEqual({ node: 'accept', values: { approved: false } })
    expect(new Headers(init.headers).get('Idempotency-Key')).toBeNull()
    if (++attempts === 1) return Response.json({ error: 'unavailable' }, { status: 503 })
    return new Response(null, { status: 204 })
  })
  vi.stubGlobal('fetch', mock)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <WorkflowDialog dark={false} csrfToken="csrf" picked={{ title: 'Review', task: runSchema.parse(assignment) }} close={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  const reject = await screen.findByRole('button', { name: 'Reject' })
  expect(screen.getByRole('button', { name: 'Approve' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Cancel process' })).toBeNull()
  expect(mock.mock.calls.filter(([url]) => url.endsWith('/answer'))).toHaveLength(0)
  await userEvent.click(reject)
  expect(await screen.findByRole('alert')).toHaveTextContent('Reject')
  await userEvent.click(reject)
  await waitFor(() => expect(screen.getByText('Answer sent')).toBeVisible())
  expect(attempts).toBe(2)
})

it('checks and runs a ready record button once without editor or queue grants, reusing the key after response loss', async () => {
  const keys: (string | null)[] = []
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/web/actions') return Response.json({ items: [{ ...action, parameters: undefined }] })
    expect(JSON.parse(String(init.body))).toEqual({ id })
    if (url === '/api/web/actions/quote/preview') return Response.json({ version: 3 })
    expect(url).toBe('/api/web/actions/quote/run')
    keys.push(new Headers(init.headers).get('Idempotency-Key'))
    if (keys.length === 1) throw new TypeError('network')
    return Response.json({ id: processId, version: 3 }, { status: 202 })
  })
  vi.stubGlobal('fetch', mock)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <CardActionWidget dark={false} id={id} csrfToken="csrf" schema={schema} />
  </QueryClientProvider></I18nProvider>)
  const button = await screen.findByRole('button', { name: 'Make offer' })
  expect(mock).toHaveBeenCalledTimes(1)
  await userEvent.click(button)
  await screen.findByRole('alert')
  await userEvent.click(button)
  expect(await screen.findByText('Process started')).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(keys[0]).toBeTruthy()
  expect(keys).toEqual([keys[0], keys[0]])
  expect(mock.mock.calls.map(([url]) => url)).toEqual([
    '/api/web/actions', '/api/web/actions/quote/preview', '/api/web/actions/quote/run', '/api/web/actions/quote/run',
  ])
})

it('holds a record button during reconnect and rejects a different publication at preview', async () => {
  const mock = vi.fn(async (url: string) => {
    if (url === '/api/web/actions') return Response.json({ items: [{ ...action, parameters: undefined }] })
    if (url === '/api/web/actions/quote/preview') return Response.json({ version: 4 })
    throw new Error('Unreviewed action')
  })
  vi.stubGlobal('fetch', mock)
  const client = new QueryClient()
  const card = (disabled: boolean) => <I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <CardActionWidget dark={false} id={id} csrfToken="csrf" schema={schema} disabled={disabled} />
  </QueryClientProvider></I18nProvider>
  const view = render(card(true))
  const button = await screen.findByRole('button', { name: 'Make offer' })
  expect(button).toBeDisabled()
  view.rerender(card(false))
  await userEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('process changed')
  expect(mock.mock.calls.map(([url]) => url)).toEqual(['/api/web/actions', '/api/web/actions/quote/preview'])
})

it('opens only the inline form belonging to the action that just started even beyond the first inbox page', async () => {
  const submitted: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/actions') return Response.json({ items: [{ ...action, inline: true, parameters: undefined }] })
    if (url.endsWith('/preview')) return Response.json({ version: 3 })
    if (url.endsWith('/run')) return Response.json({ version: 3, id: processId })
    if (url.endsWith('/' + processId)) return Response.json({ ...assignment, status: submitted.length ? 'completed' : 'running' })
    if (url.endsWith('/workflow-inbox')) return Response.json({ items: [
      { ...assignment, delivery: 'inline', root: id, task: { title: 'Different action' } },
    ], nextCursor: 'another' })
    if (url.endsWith('/workflow-inbox?cursor=another')) return Response.json({ items: [
      { ...assignment, delivery: 'inline', root: processId, id, approval: false, task: { title: 'Delivery details' },
        form: { address: { kind: 'text', required: true } } },
    ] })
    expect(url).toBe('/api/web/workflow-runs/' + id + '/answer')
    submitted.push(JSON.parse(String(init.body)))
    return new Response(null, { status: 204 })
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <CardActionWidget dark={false} id={id} csrfToken="csrf" schema={schema} />
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(await screen.findByRole('button', { name: 'Make offer' }))
  const field = await screen.findByRole('textbox', { name: /Address/ })
  expect(screen.queryByText('Different action')).toBeNull()
  await userEvent.type(field, 'North')
  await userEvent.click(screen.getByRole('button', { name: 'Send answer' }))
  await waitFor(() => expect(submitted).toEqual([{ node: 'accept', values: { address: 'North' } }]))
})

it('shows the same generated column caption in a form and its row validation message', async () => {
  const task = runSchema.parse({ ...assignment, form: { ...assignment.form,
    lines: { kind: 'json[]', columns: { column1: { kind: 'integer', required: true } } },
  } })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <WorkflowDialog dark={false} csrfToken="csrf" picked={{ title: 'Review', task }} close={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  await userEvent.type(await screen.findByRole('textbox', { name: /Column 1/ }), 'abc')
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Row 1. Column 1')
})

it('collects an approval comment and typed rows and hides unavailable decisions', async () => {
  const submitted: unknown[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    submitted.push(JSON.parse(String(init.body)))
    return new Response(null, { status: 204 })
  })
  const task = runSchema.parse({ ...assignment, task: { decision: 'approve' },
    form: { ...assignment.form, comment: { kind: 'text' }, lines: { kind: 'json[]', columns: {
      qty: { kind: 'integer', required: true }, description: { kind: 'text' },
    } } } })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <WorkflowDialog dark={false} csrfToken="csrf" picked={{ title: 'Review', task }} close={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull()
  await userEvent.type(await screen.findByRole('textbox', { name: 'Comment' }), 'OK')
  await userEvent.type(screen.getAllByRole('textbox', { name: /Qty/ })[0], '24')
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
  await waitFor(() => expect(submitted).toEqual([{ node: 'accept', values: {
    approved: true, comment: 'OK', lines: [{ qty: 24 }],
  } }]))
})
