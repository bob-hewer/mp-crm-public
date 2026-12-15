import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { DashboardWidget } from './DashboardWidget'
import { DatasetSubscriptions } from './DatasetSubscriptions'
import type { Widget } from './dashboard-model'
import type { Schema } from './schema'

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const scope = { cursor: 9, revision: 'v1', acl: 2, objects: ['Deal'] }
const criteria = { search: 'Acme', filter: { field: 'name', op: 'contains', value: 'A' } }
const base: Widget = {
  id: 'm', kind: 'metric', object: 'Deal', title: 'Deals', op: 'count', x: 0, y: 0, w: 4, h: 3,
}
const common = { update: true, create: true, multiple: false }
const attribute = { role: 'value', kind: 'text', sortable: true, operators: ['eq', 'isNull'] }
const schema: Schema = {
  object: 'Deal', revision: 'v1', maxHops: 2, titleField: 'name',
  fields: {
    name: { ...common, type: 'short_text', attributes: [{ ...attribute, key: 'name' }] },
    amount: { ...common, type: 'decimal', attributes: [{ ...attribute, key: 'amount', kind: 'decimal' }] },
    phase: { ...common, type: 'enum', attributes: [{ ...attribute, key: 'phase' }],
      settings: { options: [{ key: 'new', label: 'New' }, { key: 'done', label: 'Done' }] } },
  },
}
const row = { id, version: 3, values: { name: 'Acme', phase: 'new' } }
const drilldown = { ...criteria, filter: { op: 'and', args: [criteria.filter, { field: 'phase', op: 'eq', value: 'new' }] } }
const group = { keys: ['new'], values: ['12.57'], drilldown }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type Body = { kind: string; query: { cursor?: string }; before?: number }
function mount(widgets: Widget[], response: (body: Body) => object) {
  class Socket {
    constructor() { sockets.push(this) }
    send = vi.fn()
    close = vi.fn()
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
  }
  const sockets: Socket[] = []
  vi.stubGlobal('WebSocket', Socket)
  const fetcher = vi.fn(async (_: string, init: RequestInit) => {
    const body = response(JSON.parse(String(init.body)))
    return body instanceof Response ? body : Response.json({ scope, ...body })
  })
  vi.stubGlobal('fetch', fetcher)
  const open = vi.fn()
  const view = render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <DatasetSubscriptions csrfToken="token" mode="periodic">{widgets.map(widget =>
      <DashboardWidget key={widget.id} widget={widget} criteria={criteria} schema={schema} open={open} csrfToken="token" dark />
    )}</DatasetSubscriptions>
  </QueryClientProvider></I18nProvider>)
  return { ...view, sockets, open, fetcher, bodies: () => fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body))) }
}

it('keeps exact decimal digits, units and the server selection when opening a metric', async () => {
  const { open, bodies } = mount([{ ...base, op: 'sum', field: 'amount', unit: 'USD' }], body => body.kind === 'metric'
    ? { groups: [{ keys: [], values: ['9007199254740993.05'], drilldown: criteria }] } : { records: { items: [row] } })
  fireEvent.click(await screen.findByRole('button', { name: /9,007,199,254,740,993.05 USD/ }))
  fireEvent.click(await screen.findByText('Acme'))
  expect(open).toHaveBeenCalledWith(id)
  expect(bodies()).toEqual([
    { kind: 'metric', object: 'Deal', query: criteria, measures: [{ op: 'sum', field: 'amount' }] },
    { kind: 'records', object: 'Deal', query: { ...criteria, fields: ['name'], includeAvatar: false, limit: 50 } },
  ])
})

it.each(['bar', 'horizontal', 'line', 'donut'] as const)('renders %s with an operable legend and an exact server drilldown', async kind => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(380)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(240)
  const { bodies, container } = mount([{ ...base, kind, op: 'avg', field: 'amount', group: 'phase' }], body =>
    body.kind === 'chart' ? { groups: [group] } : { records: { items: [row] } })
  const choice = await screen.findByRole('button', { name: /New.*12.57/ })
  await waitFor(() => expect(container.querySelector('svg.recharts-surface')).toBeInTheDocument())
  fireEvent.click(choice)
  await screen.findByText('Acme')
  expect(bodies()[0]).toEqual({ object: 'Deal', kind: 'chart', query: criteria, measures: [{ op: 'avg', field: 'amount' }], groupBy: ['phase'] })
  expect(bodies()[1]).toMatchObject({ kind: 'records', query: drilldown })
})

it('keeps negative values readable without representing them as positive donut areas', async () => {
  mount([{ ...base, kind: 'donut', op: 'min', field: 'amount', group: 'phase' }], () =>
    ({ groups: [{ ...group, values: ['-2.9'] }] }))
  await screen.findByText(/negative values/)
  expect(screen.getByRole('button', { name: /New.*-2.9/ })).toBeVisible()
})

it.each(['list', 'table'] as const)('pages a projected %s and omits the values hidden on a row by field rules', async kind => {
  const { bodies, open } = mount([{ ...base, kind, fields: ['name', 'phase'] }], body =>
    ({ records: body.query.cursor
      ? { items: [{ id: '68ac0685-964c-4461-a66c-adb50c649ea3', version: 1, values: { name: 'Acme North' } }] }
      : { items: [{ ...row, ruleStates: { phase: { visible: false } } }], nextCursor: 'next' } }))
  await screen.findByText('Acme')
  expect(screen.queryByText('New')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await screen.findByText('Acme North')
  fireEvent.click(screen.getByText('Acme'))
  expect(open).toHaveBeenCalledWith(id)
  expect(bodies()[1]).toEqual({ object: 'Deal', kind: 'records', query: {
    ...criteria, cursor: 'next', fields: ['name', 'phase'], includeAvatar: false, limit: 50,
  } })
})

it('isolates a refused source, follows one object once and pages activity via a top-level boundary', async () => {
  let allowed = false
  const event = { id, version: 3, object: 'Deal', action: 'update', at: '2026-03-16T08:30:00Z', eventId: 10 }
  const { bodies, open, sockets, unmount } = mount([base, { ...base, id: 'a', title: 'Activity', kind: 'activity' }], body => {
    if (body.kind === 'metric') return allowed ? { groups: [{ keys: [], values: [173], drilldown: criteria }] }
      : Response.json({ error: 'Forbidden' }, { status: 403 })
    return { activity: body.before
      ? { items: [{ ...event, eventId: 3, action: 'create' }] } : { items: [event], nextBefore: 10 } }
  })
  const changed = await screen.findByRole('button', { name: 'Changed' })
  expect(screen.getByRole('list', { name: 'Activity' })).toContainElement(changed)
  expect(changed.closest('li')?.querySelector('time')).toHaveAttribute('datetime', event.at)
  fireEvent.click(changed)
  expect(open).toHaveBeenCalledWith(id)
  allowed = true
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }))
  await screen.findByText('173')
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await screen.findByText('Created')
  expect(bodies().at(-1)).toEqual({ kind: 'activity', object: 'Deal', query: { ...criteria, limit: 50 }, before: 10 })
  await waitFor(() => expect(sockets).toHaveLength(1))
  sockets[0].onopen?.()
  expect(JSON.parse(sockets[0].send.mock.calls[0][0])).toEqual({ csrfToken: 'token', object: 'Deal', after: 9 })
  const prior = bodies().length
  act(() => sockets[0].onmessage?.({ data: JSON.stringify({ type: 'update', cursor: 10, changes: [{ eventId: 10 }] }) }))
  await waitFor(() => expect(bodies().slice(prior).map(page => page.kind)).toEqual(expect.arrayContaining(['activity', 'metric'])))
  unmount()
  expect(sockets[0].close).toHaveBeenCalled()
})

it('drops an open drilldown after losing access and reloads the authorized selection without reopening stale details', async () => {
  let allowed = true
  let count = 42
  const { sockets, bodies } = mount([base], body => {
    if (!allowed) return Response.json({ error: 'Forbidden' }, { status: 403 })
    return body.kind === 'metric' ? { groups: [{ keys: [], values: [count], drilldown: criteria }] } :
      { records: { items: [row] } }
  })
  fireEvent.click(await screen.findByText('42'))
  await screen.findByText('Acme')
  await waitFor(() => expect(sockets).toHaveLength(1))
  allowed = false
  act(() => sockets[0].onmessage?.({ data: JSON.stringify({ type: 'update', cursor: 10, changes: [{ eventId: 10 }] }) }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.queryByText('42')).toBeNull()
  expect(screen.queryByText('Acme')).toBeNull()
  expect(screen.getByText(/Access denied/)).toBeVisible()
  allowed = true
  count = 2
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await screen.findByText('2')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(bodies().at(-1)).toMatchObject({ kind: 'metric', query: criteria })
})

it('discards pages with different ACL revisions and restarts the drilldown from the first cursor', async () => {
  let changed = false
  const { bodies } = mount([base], body => {
    if (body.kind === 'metric') return { groups: [{ keys: [], values: [2], drilldown: criteria }] }
    if (body.query.cursor) changed = true
    return changed ? { scope: { ...scope, acl: 3 }, records: { items: [] } } :
      { records: { items: [row], nextCursor: 'second' } }
  })
  fireEvent.click(await screen.findByText('2'))
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(bodies().at(-1).query.cursor).toBeUndefined())
  expect(screen.queryByText('Acme')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
})

it('retires revoked subscriptions, drops displayed rows and resubscribes after an explicit retry', async () => {
  let allowed = true
  const { sockets, bodies } = mount([{ ...base, kind: 'list', fields: ['name'] }], () => allowed
    ? { records: { items: [row] } } : Response.json({ error: 'Forbidden' }, { status: 403 }))
  await screen.findByText('Acme')
  await waitFor(() => expect(sockets).toHaveLength(1))
  const retired = sockets[0]
  allowed = false
  act(() => retired.onmessage?.({ data: JSON.stringify({ type: 'revoked' }) }))
  await screen.findByText(/Access denied/)
  expect(screen.queryByText('Acme')).toBeNull()
  await waitFor(() => expect(retired.close).toHaveBeenCalled())
  allowed = true
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await screen.findByText('Acme')
  await waitFor(() => expect(sockets).toHaveLength(2))
  const before = bodies().length
  act(() => retired.onmessage?.({ data: JSON.stringify({ type: 'update', changes: [{ eventId: 21 }] }) }))
  expect(bodies()).toHaveLength(before)
  act(() => sockets[1].onmessage?.({ data: JSON.stringify({ type: 'update', changes: [{ eventId: 22 }] }) }))
  await waitFor(() => expect(bodies().length).toBe(before + 1))
})

it('rejects a removed field without substituting a count or an unfiltered query', async () => {
  const { fetcher } = mount([{ ...base, kind: 'bar', op: 'sum', field: 'removed', group: 'phase' }], () => ({}))
  expect(screen.getByText(/widget source has changed/)).toBeVisible()
  expect(fetcher).not.toHaveBeenCalled()
})
