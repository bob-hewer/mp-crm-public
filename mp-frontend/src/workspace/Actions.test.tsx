import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { runSchema, WorkflowDialog } from './Actions'
import { projectInput } from './WorkflowInput'
import { CardActionWidget } from './CardActionWidget'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const processId = 'cfc61e51-75c5-45a1-9ae3-e87d793cd3f9'
const otherRun = '58dbb38a-cf57-49bd-9608-1a1847553672'
const webhookId = '52a99a1b-7ee9-40a5-8700-67e0e302777d'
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

it('sends typed input for a record action with a stable key on retry', async () => {
  const keys: (string | null)[] = []
  const mock = await open((url, init) => {
    if (url === '/api/web/workflow-runs/' + processId) return Response.json({
      ...assignment, status: 'running', nodeLabel: 'Review the offer', processLabel: action.label,
    })
    expect(JSON.parse(String(init.body))).toEqual({ id, values: { quantity: 3, amount: '59.30' } })
    const headers = new Headers(init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('csrf')
    keys.push(headers.get('Idempotency-Key'))
    if (keys.length === 1) throw new TypeError('network')
    if (keys.length === 2) return new Response(null, { status: 403 })
    return Response.json({ id: processId, version: 3 }, { status: 202 })
  })
  await userEvent.click(screen.getByRole('button', { name: 'Make offer' }))
  await userEvent.type(await screen.findByLabelText('Quantity'), '3')
  await userEvent.type(screen.getByLabelText('Amount'), '59.30')
  expect(screen.queryByRole('button', { name: 'Check inputs' })).toBeNull()
  await userEvent.click(await screen.findByRole('button', { name: 'Run' }))
  await screen.findByRole('alert')
  await userEvent.click(screen.getByRole('button', { name: 'Run' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled())
  await userEvent.click(screen.getByRole('button', { name: 'Run' }))
  await screen.findByText('Process started')
  expect(screen.queryByText(processId)).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Check status' }))
  expect(await screen.findByText('Running · Review the offer')).toBeVisible()
  expect(keys[0]).toBeTruthy()
  expect(keys).toEqual([keys[0], keys[0], keys[0]])
  expect(mock.mock.calls.filter(([url]) => url.endsWith('/run'))).toHaveLength(3)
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

it('shows mixed launch results and retries only the failed process without repeating the action', async () => {
  let retried = false
  const mock = await open(url => {
    if (url.endsWith('/run')) return Response.json({ id: processId, version: 3, launches: [
      { id: processId, version: 8 }, { id: otherRun, version: 1 }, { id: webhookId, version: 4, outgoing: true },
    ] }, { status: 202 })
    if (url.endsWith('/' + processId)) return Response.json({ ...assignment, processLabel: 'Review', status: 'completed',
      nodeLabel: 'Offer approved', canControl: true })
    if (url.endsWith('/' + otherRun)) return Response.json({ ...assignment, id: otherRun, processLabel: 'Delivery',
      status: retried ? 'running' : 'failed', nodeLabel: 'Email customer', canControl: true })
    if (url.endsWith('/' + otherRun + '/retry')) {
      retried = true
      return new Response(null, { status: 204 })
    }
    throw new Error('Unexpected request ' + url)
  })
  await userEvent.click(screen.getByRole('button', { name: 'Make offer' }))
  await userEvent.type(await screen.findByLabelText('Quantity'), '3')
  await userEvent.type(screen.getByLabelText('Amount'), '59.30')
  expect(screen.queryByRole('button', { name: 'Check inputs' })).toBeNull()
  await userEvent.click(await screen.findByRole('button', { name: 'Run' }))
  expect(await screen.findByText('Accepted launches · 3')).toBeVisible()
  expect(await screen.findByText('Completed · Offer approved')).toBeVisible()
  expect(await screen.findByText('Failed · Email customer')).toBeVisible()
  expect(screen.getByText('Webhook queued')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Retry failed step' }))
  expect(await screen.findByText('Running · Email customer')).toBeVisible()
  expect(mock.mock.calls.map(([url]) => url).filter(url => url.includes(webhookId))).toEqual([])
  expect(mock.mock.calls.filter(([url]) => url.endsWith('/run'))).toHaveLength(1)
  expect(mock.mock.calls.filter(([url]) => url.endsWith('/' + processId))).toHaveLength(1)
})

it('serializes concurrent forms from one click and leaves unrelated assignments untouched', async () => {
  const answered: string[] = []
  const items = [id, processId, otherRun].map((root, index) => ({
    ...assignment, root, id: root, delivery: 'inline', task: { title: ['Unrelated', 'Review price', 'Review address'][index] },
  }))
  const mock = vi.fn(async (url: string) => {
    if (url.endsWith('/actions')) return Response.json({ items: [{ ...action, parameters: undefined, inline: true }] })
    if (url.endsWith('/run')) return Response.json({ id: processId, version: 3, launches: [
      { id: processId, version: 8, inline: true }, { id: otherRun, version: 1, inline: true },
    ] }, { status: 202 })
    if (url.endsWith('/workflow-inbox')) return Response.json({ items: items.filter(item => !answered.includes(item.id)) })
    if (url.endsWith('/answer')) {
      answered.push(url.split('/').at(-2)!)
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/' + processId) || url.endsWith('/' + otherRun)) return Response.json({ ...assignment,
      id: url.endsWith('/' + processId) ? processId : otherRun, status: 'completed', processLabel: 'Review' })
    throw new Error('Unexpected request ' + url)
  })
  vi.stubGlobal('fetch', mock)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <CardActionWidget dark={false} id={id} csrfToken="csrf" schema={schema} />
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(await screen.findByRole('button', { name: 'Make offer' }))
  for (const name of ['Review price', 'Review address']) {
    expect(await screen.findByRole('dialog', { name })).toBeVisible()
    expect(screen.getAllByRole('dialog', { hidden: true })).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
  }
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(answered).toEqual([processId, otherRun])
  expect(screen.getByText('Accepted launches · 2')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Check status' }))
  expect(await screen.findByRole('dialog', { name: 'Make offer' })).toBeVisible()
  expect(await screen.findAllByText(/^Completed · /)).toHaveLength(2)
  expect(mock.mock.calls.filter(([url]) => url.endsWith('/run'))).toHaveLength(1)
})

it('runs a ready record button once without editor or queue grants, reusing the key after response loss', async () => {
  const keys: (string | null)[] = []
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/web/actions') return Response.json({ items: [{ ...action, parameters: undefined }] })
    expect(JSON.parse(String(init.body))).toEqual({ id })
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
  await waitFor(() => expect(button).toBeEnabled())
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText('Process started')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(keys[0]).toBeTruthy()
  expect(keys).toEqual([keys[0], keys[0]])
  expect(mock.mock.calls.map(([url]) => url)).toEqual([
    '/api/web/actions', '/api/web/actions/quote/run', '/api/web/actions/quote/run',
  ])
})

it('holds a record button during reconnect and starts the current publication without another check', async () => {
  const mock = vi.fn(async (url: string) => {
    if (url === '/api/web/actions') return Response.json({ items: [{ ...action, parameters: undefined }] })
    if (url.endsWith('/run')) return Response.json({ id: processId, version: 5 }, { status: 202 })
    throw new Error(url)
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
  await waitFor(() => expect(button).toBeEnabled())
  expect(mock.mock.calls.map(([url]) => url)).toEqual(['/api/web/actions', '/api/web/actions/quote/run'])
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each([false, true])('follows the accepted inline question even with stale discovery (%s)', async stale => {
  let reads = 0
  const mock = vi.fn(async (url: string) => {
    if (url === '/api/web/actions') return Response.json({ items: [{ ...action, inline: !stale, parameters: undefined }] })
    if (url.endsWith('/run')) return Response.json(stale ? { version: 4, inline: true, id: processId } : { version: 3, id: processId })
    if (url.endsWith('/' + processId)) return Response.json(++reads === 1
      ? { id: processId, object: action.object, process: 'review', node: 'accept', status: 'pending' }
      : { ...assignment, delivery: 'inline', task: { title: 'Approve offer' } })
    throw new Error('Unexpected request ' + url)
  })
  vi.stubGlobal('fetch', mock)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <CardActionWidget dark={false} id={id} csrfToken="csrf" schema={schema} />
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(await screen.findByRole('button', { name: 'Make offer' }))
  expect(await screen.findByRole('dialog', { name: 'Approve offer' }, { timeout: 900 })).toBeVisible()
  expect(reads).toBe(2)
  expect(mock.mock.calls.some(([url]) => url.includes('workflow-inbox'))).toBe(false)
})

it('opens only the inline form belonging to the action that just started even beyond the first inbox page', async () => {
  const submitted: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/actions') return Response.json({ items: [{ ...action, inline: true, parameters: undefined }] })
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

it('offers the current form when a direct record command starts requiring input', async () => {
  let reads = 0
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/web/actions') return Response.json({ items: [++reads === 1 ? { ...action, parameters: undefined } : action] })
    if (url.endsWith('/run')) return Response.json({ error: 'invalid_workflow' }, { status: 400 })
    throw new Error(url)
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <CardActionWidget dark={false} id={id} csrfToken="csrf" schema={schema} />
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(await screen.findByRole('button', { name: 'Make offer' }))
  expect(await screen.findByLabelText('Quantity')).toBeEnabled()
  expect(screen.getByText(/The action form changed/)).toBeVisible()
})

it('keeps compatible cells visible and resubmits only current columns after publication', async () => {
  const qty = { kind: 'integer', required: true }
  const previous = { ...action, scope: 'record' as const, parameters: {
    lines: { kind: 'json[]', columns: { qty, note: { kind: 'text' } } },
  } }
  const current = { ...previous, version: 4, parameters: {
    lines: { kind: 'json[]', columns: { qty: { ...qty, label: 'Units' }, price: { kind: 'decimal' } } },
  } }
  const runs: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/actions') return Response.json({ items: [current] })
    if (!url.endsWith('/run')) throw new Error(url)
    runs.push(JSON.parse(String(init.body)))
    return runs.length === 1 ? Response.json({ error: 'invalid_workflow' }, { status: 400 }) : Response.json({ id: processId, version: 4 })
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <WorkflowDialog dark={false} csrfToken="csrf" id={id} picked={{ title: action.label, action: previous }} close={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  await userEvent.type(screen.getByRole('textbox', { name: /Qty/ }), '24')
  await userEvent.type(screen.getAllByRole('textbox', { name: /Note/ })[0], 'old')
  await userEvent.click(screen.getByRole('button', { name: 'Run' }))
  await screen.findByText(/The action form changed/)
  expect(screen.getAllByRole('textbox', { name: /Units/ })[0]).toHaveValue('24')
  await userEvent.click(screen.getByRole('button', { name: 'Run' }))
  await screen.findByText('Process started')
  expect(runs).toEqual([
    { id, values: { lines: [{ qty: 24, note: 'old' }] } },
    { id, values: { lines: [{ qty: 24 }] } },
  ])
})

it('retains allowed selections in order without turning removed values into explicit empty lists', () => {
  const before = { kind: 'text[]', options: ['red', 'green', 'blue'] }
  const after = { kind: 'text[]', options: ['blue', 'red'] }
  expect(projectInput(before, after, ['red', 'green', 'blue'])).toEqual(['red', 'blue'])
  expect(projectInput(before, after, ['green'])).toBeUndefined()
  expect(projectInput(before, after, [])).toEqual([])
})

it('discards incompatible cells without reordering rows or submitting empty records', () => {
  const qty = { kind: 'integer' }
  const before = { kind: 'json[]', columns: { qty, color: { kind: 'text' }, note: { kind: 'text' } } }
  const after = { kind: 'json[]', columns: { qty, color: { kind: 'text', options: ['blue'] }, note: { kind: 'integer' } } }
  expect(projectInput(before, after, { rows: [
    { qty: '3', color: 'red', note: 'old' }, { color: 'red' }, { qty: '2', color: 'blue' },
  ] })).toEqual({ rows: [{ qty: '3' }, { qty: '2', color: 'blue' }] })
})

it('binds every rejected action parameter and preserves the other explanation during correction', async () => {
  const reasons = [['quantity', 'invalid_integer'], ['quantity', 'required'], ['amount', 'required']].map(([name, code]) => ({
    target: { scope: 'workflow', path: [name] }, code, message: { key: 'feedback.' + code },
  }))
  await open(() => Response.json({ error: 'invalid_workflow', diagnostic: {
    eventId: processId, code: 'invalid_workflow', reasons,
  } }, { status: 400 }))
  await userEvent.click(screen.getByRole('button', { name: 'Make offer' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Run' }))
  const quantity = await screen.findByRole('button', { name: /Enter a whole number.\s+Fill in this field./ })
  const amount = screen.getByRole('button', { name: 'Fill in this field.' })
  await userEvent.type(screen.getByLabelText('Quantity'), '5')
  expect(quantity).not.toBeInTheDocument()
  expect(amount).toBeVisible()
})

it('keeps an uncertain action across receipt denial and starts fresh only after a known outcome', async () => {
  const attempts: RequestInit[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/actions') return Response.json({ items: [{ ...action, parameters: undefined }] })
    attempts.push(init)
    if (attempts.length === 2) throw new TypeError('lost')
    if ([1, 3].includes(attempts.length)) return new Response(null, { status: 403 })
    return Response.json({ id: processId, version: 3 }, { status: 202 })
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <CardActionWidget dark={false} id={id} csrfToken="csrf" schema={schema} />
  </QueryClientProvider></I18nProvider>)
  const button = await screen.findByRole('button', { name: 'Make offer' })
  for (let i = 0; i < 5; i++) {
    await userEvent.click(button)
    await waitFor(() => expect(button).toBeEnabled())
  }
  const keys = attempts.map(init => new Headers(init.headers).get('Idempotency-Key'))
  expect(keys[0]).not.toBe(keys[1])
  expect(keys.slice(1, 4)).toEqual([keys[1], keys[1], keys[1]])
  expect(attempts.slice(1, 4).map(init => JSON.parse(String(init.body)))).toEqual([{ id }, { id }, { id }])
  expect(keys[4]).not.toBe(keys[1])
})

it('explains the approval comment limit alongside independent required fields', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const task = runSchema.parse({ ...assignment, form: { ...assignment.form, comment: { kind: 'text' },
    quantity: { kind: 'integer', required: true } } })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <WorkflowDialog dark={false} csrfToken="csrf" picked={{ title: 'Review', task }} close={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  const comment = await screen.findByLabelText('Comment')
  fireEvent.change(comment, { target: { value: 'я'.repeat(4001) } })
  await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
  await waitFor(() => expect(comment).toHaveAccessibleDescription(/4000/))
  expect(screen.getByLabelText('Quantity')).toHaveAttribute('aria-invalid', 'true')
  fireEvent.change(comment, { target: { value: 'я'.repeat(4000) } })
  expect(comment).not.toHaveAttribute('aria-invalid', 'true')
  expect(screen.getByLabelText('Quantity')).toHaveAttribute('aria-invalid', 'true')
  expect(fetch).not.toHaveBeenCalled()
})
