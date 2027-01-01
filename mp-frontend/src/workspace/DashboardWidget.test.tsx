import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Profiler } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { FieldSet } from '../ui/field-presentation'
import { Dashboard } from './Dashboard'
import { WidgetSettings } from './DashboardSettings'
import { DashboardWidget } from './DashboardWidget'
import { DatasetSubscriptions } from './DatasetSubscriptions'
import type { Widget } from './dashboard-model'
import { PreferencesContext, resolvePreferences, useWorkspacePreferences } from './preferences'
import { WorkspaceStorageContext, workspaceStorage } from './workspace-state'
import { translateSchema, type Schema } from './schema'

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const scope = { cursor: 9, revision: 'v1', acl: 2, objects: ['Deal'] }
const criteria = { search: 'Acme', filter: { field: 'name', op: 'contains', value: 'A' } }
const refreshDenied = 'Access denied or the item is no longer available · Refresh'
const base: Widget = {
  id: 'm', kind: 'metric', object: 'Deal', title: 'Deals', op: 'count', x: 0, y: 0, w: 4, h: 3,
}
const common = { update: true, create: true, multiple: false }
const attribute = { role: 'value', kind: 'text', sortable: true, operators: ['eq', 'isNull'] }
const schema: Schema = {
  pipelines: [{ field: 'phase', key: 'sales', label: 'Sales', stages: ['new', 'done'], start: 'new' }],
  object: 'Deal', revision: 'v1', maxHops: 2, titleField: 'name',
  fields: {
    name: { ...common, type: 'short_text', attributes: [{ ...attribute, key: 'name' }] },
    amount: { ...common, type: 'decimal', attributes: [{ ...attribute, key: 'amount', kind: 'decimal' }] },
    day: { ...common, type: 'date', attributes: [{ ...attribute, key: 'day', kind: 'date' }] },
    finish: { ...common, type: 'datetime', attributes: [{ ...attribute, key: 'finish', kind: 'datetime' }] },
    phase: { ...common, type: 'enum', attributes: [{ ...attribute, key: 'phase' }],
      settings: { options: [{ key: 'new', label: 'New' }, { key: 'done', label: 'Done' }] } },
  },
}
const row = { id, version: 3, values: { name: 'Acme', phase: 'new' } }
const drilldown = { ...criteria, filter: { op: 'and', args: [criteria.filter, { field: 'phase', op: 'eq', value: 'new' }] } }
const group = { keys: ['new'], values: ['12.57'], drilldown }

afterEach(() => {
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function showDashboard(client: QueryClient, onRender = () => {}) {
  function Host() {
    const preferences = useWorkspacePreferences(id, 'csrf')
    return <Dashboard dark={false} csrfToken="csrf" items={[]} open={vi.fn()} preferences={preferences} />
  }
  return render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <WorkspaceStorageContext value={workspaceStorage(id)}>
      <Profiler id="dashboard" onRender={onRender}><Host /></Profiler>
    </WorkspaceStorageContext>
  </QueryClientProvider></I18nProvider>)
}

it.each(['cached', 'pending'])('places widgets at their measured position from the first render with %s preferences', async state => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1788)
  const client = new QueryClient()
  const tabs = [{ id: 'home', title: 'Overview', widgets: [{ ...base, x: 8 }] }]
  const snapshot = { canManage: false, personal: { revision: 1, values: {} },
    workspace: { revision: 1, formatVersion: 1, values: { dashboard: { tabs, startTab: 'home' } } } }
  if (state === 'cached') client.setQueryData(['web', 'workspace', id], snapshot)
  else vi.stubGlobal('fetch', async () => Response.json(snapshot))
  const positions = new Set<string>()
  showDashboard(client, () => {
    const tile = document.querySelector<HTMLElement>('.react-grid-item')
    if (tile) positions.add(tile.style.transform)
  })
  expect(await screen.findByRole('heading', { name: 'Deals' })).toBeVisible()
  // The ninth column starts at 1200 px with 12 px gaps in a 1788 px grid.
  expect([...positions]).toEqual([expect.stringMatching(/^translate\(1200px,/)])
})

it('restores a dashboard tab by ID and falls back to the start tab when it is removed', async () => {
  function show(names: string[]) {
    const client = new QueryClient()
    const tabs = names.map(title => ({ id: title, title, widgets: [] }))
    client.setQueryData(['web', 'workspace', id], { canManage: false, personal: { revision: 1, values: {} },
      workspace: { revision: 1, formatVersion: 1, values: { dashboard: { tabs, startTab: 'Overview' } } } })
    return showDashboard(client)
  }
  const first = show(['Overview', 'Studio'])
  fireEvent.click(await screen.findByRole('tab', { name: 'Studio' }))
  expect(screen.getByRole('tab', { name: 'Studio' })).toHaveAttribute('aria-selected', 'true')
  first.unmount()
  const reordered = show(['Studio', 'Overview'])
  expect(screen.getByRole('tab', { name: 'Studio' })).toHaveAttribute('aria-selected', 'true')
  reordered.unmount()
  show(['New', 'Overview'])
  expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
})

it('selects historic visits independently of current stage, flags incomplete totals and blocks removed stages', async () => {
  const pipelineMetric = { field: 'phase', pipeline: 'sales', stage: 'new', operation: 'stage_duration_avg' as const }
  const widget = { ...base, op: undefined, pipelineMetric, alignment: 'left' as const, textColor: '#88AaDD' }
  const { bodies } = mount([widget, { ...widget, id: 'old', pipelineMetric: { ...pipelineMetric, stage: 'removed' } }],
    () => ({ historyAvailable: true, historyComplete: false, groups: [{ keys: [], values: ['125.75'] }] }))
  const value = await screen.findByText('125.75 s')
  expect(value).toBeVisible()
  expect(value).toHaveStyle({ color: '#88AaDD' })
  expect(value.parentElement).toHaveClass('text-left')
  expect(screen.getByText(/history is incomplete/i)).toBeVisible()
  expect(screen.getByText(/source has changed/)).toBeVisible()
  expect(bodies()).toEqual([{ object: 'Deal', kind: 'metric', pipelineMetric, query: criteria }])
})

it('preserves a formerly single pipeline and never substitutes for an explicitly removed one', async () => {
  const metric = { field: 'phase', operation: 'transition_count' as const }
  const { bodies } = mount([{ ...base, op: undefined, pipelineMetric: metric },
    { ...base, op: undefined, id: 'old', pipelineMetric: { ...metric, pipeline: 'removed' } }],
    () => ({ historyAvailable: true, historyComplete: true, groups: [{ keys: [], values: [5] }] }))
  const value = await screen.findByText('5')
  expect(value).toBeVisible()
  expect(value.parentElement).toHaveClass('text-center')
  expect(value.style.color).toBe('')
  expect(screen.getByText(/source has changed/)).toBeVisible()
  expect(bodies()).toEqual([{ object: 'Deal', kind: 'metric', pipelineMetric: { ...metric, pipeline: 'sales' }, query: criteria }])
})

it('keeps the incomplete-history warning on an empty stage chart', async () => {
  const pipelineMetric = { field: 'phase', pipeline: 'sales', operation: 'transition_count' as const }
  mount([{ ...base, op: undefined, kind: 'bar', pipelineMetric }],
    () => ({ historyAvailable: true, historyComplete: false, groups: [] }))
  expect(await screen.findByText(/history is incomplete/i)).toBeVisible()
})

type Body = { kind: string; query: { cursor?: string }; before?: number }
function mount(widgets: Widget[], response: (body: Body) => object, source = schema) {
  class Socket {
    constructor() { sockets.push(this) }
    send = vi.fn()
    close = vi.fn()
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    receive(data: object) {
      if (!this.send.mock.calls.length) this.onopen?.()
      const { stream } = JSON.parse(this.send.mock.calls[0][0])
      this.onmessage?.({ data: JSON.stringify({ ...data, stream }) })
    }
  }
  const sockets: Socket[] = []
  vi.stubGlobal('WebSocket', Socket)
  const fetcher = vi.fn(async (_: string, init: RequestInit) => {
    const body = response(JSON.parse(String(init.body)))
    return body instanceof Response ? body : Response.json({ scope, ...body })
  })
  vi.stubGlobal('fetch', fetcher)
  const open = vi.fn()
  const client = new QueryClient()
  client.setQueryData(['crm', 'catalog', undefined], { revision: 'v1', items: [{ object: 'Deal', color: '#236848' }] })
  const view = render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <PreferencesContext value={{ ...resolvePreferences(), timeZone: 'America/New_York' }}>
      <FieldSet locale="en"><DatasetSubscriptions csrfToken="token" mode="periodic">{widgets.map(widget =>
        <DashboardWidget key={widget.id} widget={widget} criteria={criteria} schema={source} open={open} csrfToken="token" dark />
      )}</DatasetSubscriptions></FieldSet>
    </PreferencesContext>
  </QueryClientProvider></I18nProvider>)
  return { ...view, sockets, open, fetcher, bodies: () => fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body))) }
}

it('keeps exact decimal digits, units and the server selection when opening a styled metric', async () => {
  const { open, bodies } = mount([{ ...base, op: 'sum', field: 'amount', unit: 'USD', textColor: '#88AaDD', alignment: 'right' }], body => body.kind === 'metric'
    ? { groups: [{ keys: [], values: ['9007199254740993.05'], drilldown: criteria }] } : { records: { items: [row] } })
  const metric = await screen.findByRole('button', { name: /9,007,199,254,740,993.05 USD/ })
  expect(metric).toHaveClass('text-right')
  expect(screen.getByText('9,007,199,254,740,993.05 USD')).toHaveStyle({ color: '#88AaDD' })
  fireEvent.click(metric)
  fireEvent.click(await screen.findByText('Acme'))
  expect(open).toHaveBeenCalledWith(id)
  expect(bodies()).toEqual([
    { kind: 'metric', object: 'Deal', query: criteria, measures: [{ op: 'sum', field: 'amount' }] },
    { kind: 'records', object: 'Deal', query: { ...criteria, fields: ['name'], includeAvatar: false, limit: 50 } },
  ])
})

it.each(['dashboard', 'card'])('retains the imported appearance after editing a %s metric', async placement => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(schema)))
  const source = { id: 'm', kind: 'metric', object: 'Deal', title: 'Deals', op: 'count', alignment: 'right', textColor: '#AA8833' } as const
  const accept = vi.fn()
  const target = placement === 'dashboard'
    ? { widget: { ...base, ...source, hideTitle: true }, accept }
    : { card: 'Deal', widget: { ...source, currentRecord: true as const }, accept }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <FieldSet locale="en"><WidgetSettings dark csrfToken="token" items={[{ object: 'Deal', actions: ['read'], navigation: true }]}
      close={vi.fn()} {...target} /></FieldSet>
  </QueryClientProvider></I18nProvider>)
  fireEvent.change(await screen.findByDisplayValue('Deals'), { target: { value: 'Orders' } })
  const apply = screen.getByRole('button', { name: 'Apply' })
  await waitFor(() => expect(apply).toBeEnabled())
  fireEvent.click(apply)
  expect(accept).toHaveBeenCalledWith({ ...target.widget, title: 'Orders' })
})

it.each([
  ['min', 'day', '2026-03-16', '03/16/2026'],
  ['max', 'finish', '2026-03-16T01:30:00Z', '03/15/2026, 21:30'],
] as const)('shows %s of %s in the field format and opens the complete selection', async (op, field, raw, expected) => {
  const { bodies } = mount([{ ...base, op, field }], body => body.kind === 'metric'
    ? { groups: [{ keys: [], values: [raw], drilldown: criteria }] } : { records: { items: [row] } })
  fireEvent.click(await screen.findByText(expected))
  await screen.findByText('Acme')
  expect(bodies()[0]).toEqual({ object: 'Deal', kind: 'metric', query: criteria, measures: [{ op, field }] })
  expect(bodies()[1].query).toMatchObject(criteria)
})

it('keeps the keys, measures, formatting and drilldown of each summary row together', async () => {
  const groupBy = ['phase', 'day']
  const measures = [{ op: 'count' }, { op: 'sum', field: 'amount' }, { op: 'max', field: 'finish' }] as const
  const selection = { ...criteria, filter: { op: 'and', args: [drilldown.filter, { op: 'isNull', field: 'day' }] } }
  const { bodies } = mount([{ ...base, kind: 'summary', op: undefined, summary: { groupBy, measures: [
    measures[0], { ...measures[1], unit: 'USD' }, measures[2],
  ] } }], body => body.kind === 'chart' ? { groups: [
    { keys: ['done', '2026-03-16'], values: [2, '1.50', null], drilldown },
    { keys: ['new', null], values: [3, '9007199254740993.05', '2026-03-16T01:30:00Z'], drilldown: selection },
  ] } : { records: { items: [row] } })
  const table = await screen.findByRole('table', { name: 'Deals' })
  expect(table).toHaveTextContent('03/16/2026')
  expect(table).toHaveTextContent('9,007,199,254,740,993.05 USD')
  expect(table).toHaveTextContent('03/15/2026, 21:30')
  fireEvent.keyDown(screen.getByRole('row', { name: /New.*No value/ }), { key: 'Enter' })
  await screen.findByText('Acme')
  expect(bodies()[0]).toEqual({ object: 'Deal', kind: 'chart', query: criteria, groupBy, measures })
  expect(bodies()[1].query).toMatchObject(selection)
})

it('requests multiple ungrouped measures as a single metric dataset', async () => {
  const measures = [{ op: 'min', field: 'day' }, { op: 'max', field: 'day' }] as const
  const { bodies } = mount([{ ...base, kind: 'summary', op: undefined, summary: { groupBy: [], measures: [...measures] } }],
    () => ({ groups: [{ keys: [], values: ['2026-03-01', '2026-03-31'], drilldown: criteria }] }))
  const table = await screen.findByRole('table')
  expect(table).toHaveTextContent('03/01/2026')
  expect(table).toHaveTextContent('03/31/2026')
  expect(bodies()).toEqual([{ object: 'Deal', kind: 'metric', query: criteria, measures }])
})

it('does not drop an invalid measure or send date extrema to numeric chart axes', () => {
  const { fetcher } = mount([
    { ...base, kind: 'summary', op: undefined, summary: { groupBy: [], measures: [{ op: 'count' }, { op: 'avg', field: 'day' }] } },
    { ...base, id: 'badChart', kind: 'line', group: 'phase', op: 'min', field: 'finish' },
  ], () => ({}))
  expect(screen.getAllByText(/widget source has changed/)).toHaveLength(2)
  expect(fetcher).not.toHaveBeenCalled()
})

it.each(['bar', 'horizontal', 'line', 'donut'] as const)('renders %s with an operable legend and an exact server drilldown', async kind => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(380)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(240)
  const { bodies, container } = mount([{ ...base, kind, op: 'avg', field: 'amount', group: 'phase' }], body =>
    body.kind === 'chart' ? { groups: [group] } : { records: { items: [row] } })
  const choice = await screen.findByRole('button', { name: /New.*12.57/ })
  expect(choice.querySelector('.rounded-full')).toHaveStyle({ backgroundColor: '#236848' })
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

it.each(['list', 'table'] as const)('displays a %s widget with only a related field and no local projection', async kind => {
  const source: Schema = { ...schema, fields: { ...schema.fields, parent: {
    ...common, type: 'relation', relation: 'one', targets: ['Deal'], settings: { label: 'Parent' },
    attributes: [{ key: 'parentId', role: 'id', kind: 'uuid', sortable: false }],
  } } }
  const item = { id, version: 1, values: {}, relatedValues: { 'parent.name': 'Parent deal' } }
  const { bodies } = mount([{ ...base, kind, fields: ['parent.name'] }],
    () => ({ records: { items: [item], total: 1 } }), source)
  expect(await screen.findByText('Parent deal')).toBeVisible()
  if (kind === 'table') {
    expect(screen.getByText('Parent.name')).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Parent deal' })).toBeNull()
  }
  expect(bodies()[0].query).toMatchObject({ fields: [], relatedFields: ['parent.name'] })
})

it.each(['list', 'table'] as const)('renders one schedule in a %s widget and omits restricted components', async kind => {
  const source = translateSchema({ ...schema, schedule: { start: 'day', end: 'finish' }, fields: { ...schema.fields,
    day: { ...schema.fields.day, componentOnly: true },
    finish: { ...schema.fields.finish, componentOnly: true, type: 'date', attributes: [{ ...attribute, key: 'finish', kind: 'date' }] },
  } }, 'en')
  const item = { ...row, values: { ...row.values, day: '2026-03-10', finish: '2026-03-12' }, ruleStates: { finish: { visible: false } } }
  const { bodies } = mount([{ ...base, kind, fields: ['name', 'day', 'finish'] }],
    () => ({ records: { items: [item], total: 1 } }), source)
  expect(await screen.findByText(/03\/10\/2026/)).toBeVisible()
  expect(screen.queryByText(/03\/12\/2026/)).toBeNull()
  if (kind === 'table') expect(screen.getByText('Schedule')).toBeVisible()
  expect(bodies()[0].query.fields).toEqual(['name', 'day', 'finish'])
})

it.each(['list', 'table'] as const)('pages a projected %s and omits the values hidden on a row by field rules', async kind => {
  const { bodies, open } = mount([{ ...base, kind, fields: ['name', 'phase'] }], body =>
    ({ records: body.query.cursor
      ? { items: [{ id: '68ac0685-964c-4461-a66c-adb50c649ea3', version: 1, values: { name: 'Acme North' } }] }
      : { items: [{ ...row, ruleStates: { phase: { visible: false } } }], total: 2, nextCursor: 'next' } }))
  await screen.findByText('Acme')
  expect(screen.queryByText('New')).toBeNull()
  const table = kind === 'table'
  if (table) {
    expect(screen.getByRole('navigation', { name: 'Record pages' })).toHaveTextContent('Total records 2')
    fireEvent.click(screen.getByRole('cell', { name: 'Acme' }))
    expect(open).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/crm/Deal/record/' + id)
    expect(bodies()[0].query).toMatchObject({ limit: 10, includeTotal: true })
  }
  fireEvent.click(screen.getByRole('button', { name: table ? 'Next page' : 'Load more' }))
  await screen.findByText('Acme North')
  if (table) {
    expect(screen.queryByText('Acme')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
    await screen.findByText('Acme')
  }
  fireEvent.click(screen.getByText('Acme'))
  expect(open).toHaveBeenCalledWith(id)
  expect(bodies()[1]).toEqual({ object: 'Deal', kind: 'records', query: {
    ...criteria, cursor: 'next', fields: ['name', 'phase'], includeAvatar: false, limit: table ? 10 : 50,
    ...table && { includeTotal: true },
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
  fireEvent.click(await screen.findByRole('button', { name: refreshDenied }))
  await screen.findByText('173')
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await screen.findByText('Created')
  expect(bodies().at(-1)).toEqual({ kind: 'activity', object: 'Deal', query: { ...criteria, limit: 50 }, before: 10 })
  await waitFor(() => expect(sockets).toHaveLength(1))
  sockets[0].onopen?.()
  expect(JSON.parse(sockets[0].send.mock.calls[0][0])).toEqual({ csrfToken: 'token', object: 'Deal', after: 9, stream: expect.any(Number) })
  const prior = bodies().length
  act(() => sockets[0].receive({ type: 'update', cursor: 10, changes: [{ eventId: 10 }] }))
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
  act(() => sockets[0].receive({ type: 'update', cursor: 10, changes: [{ eventId: 10 }] }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.queryByText('42')).toBeNull()
  expect(screen.queryByText('Acme')).toBeNull()
  expect(screen.getByText(/Access denied/)).toBeVisible()
  allowed = true
  count = 2
  fireEvent.click(screen.getByRole('button', { name: refreshDenied }))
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
  expect(await screen.findByRole('heading', { name: 'The data has changed. Check the latest version before trying again.' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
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
  act(() => retired.receive({ type: 'revoked' }))
  await screen.findByText(/Access denied/)
  expect(screen.queryByText('Acme')).toBeNull()
  await waitFor(() => expect(retired.close).toHaveBeenCalled())
  allowed = true
  fireEvent.click(screen.getByRole('button', { name: refreshDenied }))
  await screen.findByText('Acme')
  await waitFor(() => expect(sockets).toHaveLength(2))
  const before = bodies().length
  act(() => retired.receive({ type: 'update', changes: [{ eventId: 21 }] }))
  expect(bodies()).toHaveLength(before)
  act(() => sockets[1].receive({ type: 'update', changes: [{ eventId: 22 }] }))
  await waitFor(() => expect(bodies().length).toBe(before + 1))
})

it('rejects a removed field without substituting a count or an unfiltered query', async () => {
  const { fetcher } = mount([{ ...base, kind: 'bar', op: 'sum', field: 'removed', group: 'phase' }], () => ({}))
  expect(screen.getByText(/widget source has changed/)).toBeVisible()
  expect(fetcher).not.toHaveBeenCalled()
})
