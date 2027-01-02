import { useState } from 'react'
import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { TransitionDialog } from './TransitionDialog'
import { RecordRequestError } from '../records'
import { Analytics, Board } from './Boards'
import { withOptionColor } from './RecordColors'
import { automaticSlot, boardFields, boardPreset, boardTerms, dropPosition, moveCard, readBoard } from './board-model'
import { colorPlan } from './record-colors'
import { publishedViewSettings, shareableSettings } from './record-view-settings'
import { translateSchema } from './schema'
import { PreferencesContext, resolvePreferences } from './preferences'

afterEach(() => vi.unstubAllGlobals())

function showColumns() {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private notify: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.notify([{ isIntersecting: true }]) }
    disconnect() {}
  })
}

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const row = { id, version: 3, values: { name: 'Acme', phase: 'new' } }
const scope = { cursor: 9, revision: 'v1', acl: 2, objects: ['Deal'] }
const common = { update: true, create: true, multiple: false }
const attribute = { role: 'value', kind: 'text', sortable: true, operators: ['eq', 'isNull'] }
const schema = {
  object: 'Deal', revision: 'v1', maxHops: 2, titleField: 'name',
  fields: {
    name: { ...common, type: 'short_text', attributes: [{ ...attribute, key: 'name' }] },
    phase: { ...common, type: 'enum', attributes: [{ ...attribute, key: 'phase' }],
      settings: { options: [{ key: 'new', label: 'New' }, { key: 'done', label: 'Done' }] } },
  },
}
const criteria = { search: 'Acme', filter: { field: 'name', op: 'contains', value: 'A' } }
const props = { dark: false, csrfToken: 'token', schema, criteria }

function mount(View: typeof Board, handler: (body: object) => unknown, extra: Partial<Parameters<typeof Board>[0]> = {}) {
  vi.stubGlobal('WebSocket', class { close() {} })
  const fetcher = vi.fn(async (_: string, init: RequestInit) => Response.json(await handler(JSON.parse(String(init.body)))))
  vi.stubGlobal('fetch', fetcher)
  const open = vi.fn()
  function InteractiveBoard() {
    const [options, setOptions] = useState(extra.options)
    return <View {...props} open={open} {...extra} options={options} updateSettings={extra.updateSettings && (patch => {
      extra.updateSettings?.(patch)
      setOptions(current => ({ ...current, ...patch }))
    })} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <PreferencesContext.Provider value={{ ...resolvePreferences(), timeZone: 'Asia/Colombo' }}>
      <InteractiveBoard />
    </PreferencesContext.Provider>
  </QueryClientProvider></I18nProvider>)
  return { fetcher, open }
}

it.each([
  { createInOptions: undefined, allowed: 'New', blocked: 'Done' },
  { createInOptions: ['done'], allowed: 'Done', blocked: 'New' },
])('allows creation in $allowed with inherited totals and createInOptions=$createInOptions', async ({ createInOptions, allowed, blocked }) => {
  const createInLane = vi.fn()
  const views = { kanbanEnabled: true, kanbanField: 'phase', kanbanCreateInOptions: ['new'],
    kanbanTotalField: 'name', kanbanTotalOperation: 'count' as const }
  const { fetcher } = mount(Board, body => 'kind' in body ? { scope, groups: [] } :
    { scope, columns: [{ items: [], total: 0 }, { items: [], total: 0 }, { items: [], total: 0 }] },
  { schema: { ...schema, views }, options: { groupBy: 'phase', boardTotal: undefined, createInOptions },
    item: { object: schema.object, navigation: true, actions: ['read', 'create'] }, createInLane })
  fireEvent.click(await screen.findByRole('button', { name: 'New record · ' + allowed }))
  expect(createInLane).toHaveBeenCalledWith({ phase: allowed.toLowerCase() })
  expect(screen.getByRole('button', { name: 'New record · ' + blocked })).toBeDisabled()
  const calls = fetcher.mock.calls.map(([, request]) => JSON.parse(String(request.body)))
  expect(calls.find(call => call.kind === 'chart')).toMatchObject({ groupBy: ['phase'], measures: [{ op: 'count', field: 'name' }] })
})

it('offers readable filterable single-choice fields, including empty and extensible catalogs', () => {
  const flag = { ...common, type: 'boolean', attributes: [{ ...attribute, key: 'flag', kind: 'boolean' }] }
  const tags = { ...schema.fields.phase, type: 'multi_enum', multiple: true, attributes: [{ ...attribute, key: 'tags' }] }
  const custom = { ...schema.fields.phase, attributes: [{ ...attribute, key: 'custom' }],
    settings: { ...schema.fields.phase.settings, allowCustomOptions: true } }
  const empty = { ...custom, attributes: [{ ...attribute, key: 'empty' }], settings: { options: [] } }
  const hidden = { ...custom, attributes: [{ ...attribute, key: 'hidden' }], settings: { ...custom.settings, presentation: { list: false } } }
  const withheld = { ...custom, attributes: [{ ...attribute, key: 'withheld' }], settings: {} }
  const model = { ...schema, fields: { name: schema.fields.name, flag, tags, custom, hidden, withheld, empty }, views: { kanbanEnabled: false } }
  expect(boardFields(model)).toEqual(['custom', 'empty'])
  expect(shareableSettings(model, [], { groupBy: 'custom' })).toBe(true)
  expect(shareableSettings(model, [], { groupBy: 'flag' })).toBe(false)
  expect(boardFields({ ...model, fields: { ...model.fields, phase: schema.fields.phase } })).toEqual(['custom', 'empty', 'phase'])
})

it('keeps the tab grouping independent from the pipeline and permits creation at its start', async () => {
  const priority = { ...schema.fields.phase, attributes: [{ ...attribute, key: 'priority' }], settings: { options: ['low', 'high'] } }
  const views = { kanbanEnabled: false, kanbanField: 'priority', kanbanTotalField: 'name', kanbanTotalOperation: 'count' as const }
  const model = { ...schema, fields: { priority, ...schema.fields }, views }
  expect(boardFields(model)[0]).toBe('priority')
  const pipeline = { ...model, pipelines: [{ field: 'phase', start: 'new', stages: ['new', 'done'], key: 'main', label: 'Main' }] }
  expect(boardFields(pipeline)).toEqual(['priority', 'phase'])
  const lane = { value: 'new', active: true, label: 'New' }
  expect(boardPreset(pipeline, 'phase', lane)).toEqual({ phase: 'new' })
  expect(boardPreset(pipeline, 'phase', { ...lane, value: 'done' })).toBeUndefined()
  expect(boardPreset(pipeline, 'phase', { ...lane, active: false })).toBeUndefined()
  const first = { ...pipeline.pipelines[0], selector: 'route' }
  const route = { ...common, type: 'enum', attributes: [{ ...attribute, key: 'route' }], settings: { options: ['main', 'second'] } }
  const routes = { ...pipeline, fields: { ...model.fields, route },
    pipelines: [first, { ...first, key: 'second', start: 'done' }] }
  expect(boardPreset(routes, 'phase', { ...lane, value: 'done' })).toEqual({ phase: 'done', route: 'second' })
  expect(boardPreset(routes, 'phase', lane, 'second')).toBeUndefined()
  const restricted = { ...routes, fields: { ...routes.fields, route: { ...route, create: false } } }
  expect(boardPreset(restricted, 'phase', { ...lane, value: 'done' })).toBeUndefined()
  const { fetcher } = mount(Board, () => ({ scope, columns: [{ items: [], total: 0 }, { items: [], total: 0 }, { items: [], total: 0 }] }),
    { schema: pipeline, options: { groupBy: 'priority', boardTotal: null } })
  await screen.findByRole('region', { name: 'Kanban' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body))).toMatchObject({ groupBy: 'priority' })
})

it('clears field-specific settings when choosing an extensible catalog and saves its creation columns', async () => {
  const user = userEvent.setup()
  const updateSettings = vi.fn()
  const channel = { ...common, type: 'enum', attributes: [{ ...attribute, key: 'channel' }],
    settings: { label: 'Channel', options: ['Online', 'Offline'], allowCustomOptions: true } }
  mount(Board, () => ({ scope, columns: [{ items: [], total: 0 }, { items: [], total: 0 }] }), {
    schema: { ...schema, fields: { ...schema.fields, channel } }, settingsOpen: true, updateSettings, onCloseSettings: vi.fn(),
    options: { groupBy: 'phase', hidden: ['new'], laneOrder: ['done'], createInOptions: ['done'], extra: ['channel'] },
  })
  await user.click(await screen.findByRole('combobox', { name: 'Group by' }))
  await user.click(await screen.findByRole('option', { name: 'Channel' }))
  await user.click(screen.getByRole('combobox', { name: 'Create in columns' }))
  await user.click(await screen.findByRole('option', { name: 'Online' }))
  await user.keyboard('{Escape}')
  await user.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!)
  expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({
    groupBy: 'channel', hidden: [], laneOrder: [], createInOptions: [],
  }))
  expect(updateSettings).toHaveBeenLastCalledWith({ groupBy: 'channel', createInOptions: ['Online'] })
  expect(updateSettings.mock.calls[0][0]).not.toHaveProperty('extra')
})

it.each(['', 'main'])('limits automatic pipeline %j to its own stages in the view and settings', async key => {
  const pipelines = [{ field: 'phase', start: 'new', stages: ['new'], key, label: 'Main' }]
  const { fetcher } = mount(Board, () => ({ scope, columns: [{ items: [], total: 0 }] }), {
    schema: { ...schema, pipelines }, fixedPipeline: true, settingsOpen: true, onCloseSettings: vi.fn(),
    options: { groupBy: 'phase', boardPipeline: key },
  })
  expect(await screen.findByRole('dialog')).toBeVisible()
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body))).toMatchObject({ query: criteria, columns: [{ value: 'new' }] })
  expect(screen.queryByRole('combobox', { name: 'Group by' })).toBeNull()
  expect(screen.queryByRole('checkbox', { name: 'Done' })).toBeNull()
  expect(screen.getByRole('checkbox', { name: 'New' })).toBeChecked()
})

it('loads a large catalog in order without merging different permission or manual order revisions', async () => {
  const values = Array.from({ length: 34 }, (_, index) => ({ value: 'key' + index }))
  const model = { ...schema, fields: { phase: { ...schema.fields.phase, settings: { options: values.map(column => column.value) } } } }
  expect(boardFields(model)).toEqual(['phase'])
  const base = { object: 'Deal', groupBy: 'phase', manual: true, query: { fields: ['phase'], includeAvatar: false as const, limit: 6 } }
  let acl = scope.acl
  let version = 5
  const fetcher = vi.fn(async (_: string, init: RequestInit) => {
    const { columns } = JSON.parse(String(init.body)) as { columns: typeof values }
    const first = columns[0].value === 'key0'
    return Response.json({ scope: first ? scope : { ...scope, acl, cursor: 15 }, boardVersion: first ? 5 : version,
      columns: columns.map(({ value }) => ({ items: [], total: Number(value.slice(3)) })) })
  })
  vi.stubGlobal('fetch', fetcher)
  const result = await readBoard(props, base, values)
  expect(fetcher.mock.calls.map(([, request]) => JSON.parse(String(request.body)).columns.length)).toEqual([32, 2])
  expect(result.columns.map(item => item.total)).toEqual(values.map((_, index) => index))
  expect(result.scope.cursor).toBe(scope.cursor)
  acl++
  await expect(readBoard(props, base, values)).rejects.toMatchObject({ status: 409 })
  acl--
  version++
  await expect(readBoard(props, base, values)).rejects.toMatchObject({ status: 409 })
})

it('uses the server totals, opens records and continues one column with unchanged criteria', async () => {
  expect(boardFields(schema)).toEqual(['phase'])
  expect(boardFields({ ...schema, fields: { name: schema.fields.name } })).toEqual([])
  showColumns()
  const { fetcher, open } = mount(Board, body => JSON.stringify(body).includes('cursor') ?
    { scope, columns: [{ items: [{ ...row, id: '98f585b1-f172-4d4a-8678-5aae34108f96', values: { name: 'Second' } }], total: 25 }] } :
    { scope, columns: [{ items: [row], nextCursor: 'next', total: 25 }, { items: [], total: 0 }, { items: [], total: 0 }] })
  fireEvent.click(await screen.findByRole('button', { name: 'Acme' }))
  expect(open).toHaveBeenCalledWith(id)
  expect(screen.getByText('25')).toBeInTheDocument()
  expect(screen.queryByRole('combobox', { name: 'Group by' })).toBeNull()
  expect(screen.getByRole('region', { name: 'New' })).toHaveStyle({ width: '300px' })
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  await screen.findByRole('button', { name: 'Second' })
  expect(screen.getByRole('button', { name: 'Acme' })).toBeInTheDocument()
  const [first, next] = fetcher.mock.calls
  expect(first[0]).toBe('/api/web/presentation/kanban')
  expect(JSON.parse(String(first[1].body))).toMatchObject({ object: 'Deal', groupBy: 'phase', query: criteria })
  expect(JSON.parse(String(next[1].body))).toMatchObject({ columns: [{ value: 'new', cursor: 'next' }], query: criteria })
})

it('replaces the whole selection when a continuation observes different permissions', async () => {
  showColumns()
  let restricted = false
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const { fetcher } = mount(Board, async body => {
    const columns = (body as { columns: { cursor?: string }[] }).columns
    if (columns[0].cursor) {
      restricted = true
      return { scope: { ...scope, acl: 3 }, columns: [{ items: [], total: 0 }] }
    }
    if (restricted) await pending
    const empty = { items: [], total: 0 }
    return restricted ? { scope: { ...scope, acl: 3 }, columns: [empty, empty, empty] }
      : { scope, columns: [{ items: [row], nextCursor: 'more', total: 2 }, empty, empty] }
  })
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3))
  await waitFor(() => expect(screen.queryByText('Acme')).toBeNull())
  release()
  const lane = await screen.findByRole('region', { name: 'New' })
  expect(within(lane).getByText('0')).toBeVisible()
})

it('stops at a repeated cursor instead of requesting the same cards forever', async () => {
  showColumns()
  const { fetcher } = mount(Board, body => {
    const first = { items: [row], nextCursor: 'same', total: 2 }
    const columns = (body as { columns: { cursor?: string }[] }).columns
    return { scope, columns: columns[0].cursor ? [first] : [first, { items: [], total: 0 }, { items: [], total: 0 }] }
  })
  const lane = await screen.findByRole('region', { name: 'New' })
  expect(await within(lane).findByRole('button', { name: /Refresh/ })).toBeVisible()
  expect(within(lane).getAllByRole('button', { name: 'Acme' })).toHaveLength(1)
  expect(fetcher).toHaveBeenCalledTimes(3)
})

it('projects both endpoints when a legacy kanban card only selected one of the schedule fields', async () => {
  const date = (key: string) => ({ ...common, type: 'date', componentOnly: true, attributes: [{ ...attribute, key, kind: 'date' }] })
  const source = translateSchema({ ...schema, schedule: { start: 'from', end: 'until' },
    fields: { ...schema.fields, from: date('from'), until: date('until') } }, 'en')
  const item = { ...row, values: { ...row.values, from: '2026-03-10', until: '2026-03-12' } }
  const { fetcher } = mount(Board, () => ({
    scope, columns: [{ items: [item], total: 1 }, { items: [], total: 0 }, { items: [], total: 0 }],
  }), { schema: source, options: { extra: ['until'] } })
  expect(await screen.findByText('03/10/2026 – 03/12/2026')).toBeVisible()
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).query.fields).toEqual(['name', 'phase', 'from', 'until'])
})

it('applies the personal width and hides move affordances from readers while keeping the view settings available', async () => {
  const { open } = mount(Board, () => ({ scope, columns: [{ items: [row], total: 1 }, { items: [], total: 0 }, { items: [], total: 0 }] }),
    { kanbanWidth: 420, item: { object: schema.object, navigation: true, actions: ['read'] } })
  fireEvent.click(await screen.findByRole('button', { name: 'Acme' }))
  expect(open).toHaveBeenCalledWith(id)
  expect(screen.getByRole('region', { name: 'New' })).toHaveStyle({ width: '420px' })
  expect(screen.queryByRole('group', { name: /Move/ })).toBeNull()
})

const withParent = { ...schema, fields: { ...schema.fields, parent: {
  ...common, type: 'relation', relation: 'one', targets: ['Deal'], settings: { label: 'Parent' },
  attributes: [{ key: 'parentId', role: 'id', kind: 'uuid', sortable: false }],
} } }

it('projects only readable related display fields on board cards without making them local fields', async () => {
  const options = { groupBy: 'phase', hidden: ['done', null], extra: ['parent.name', 'parent.missing'] }
  const item = { ...row, relatedValues: { 'parent.name': 'Parent deal' } }
  const { fetcher } = mount(Board, () => ({ scope, columns: [{ items: [item], total: 1 }] }), { schema: withParent, options })
  expect(await screen.findByText('Parent deal')).toBeVisible()
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).query).toMatchObject({
    fields: ['name', 'phase'], relatedFields: ['parent.name'],
  })
})

it('chooses a related board field in the same picker as local fields', async () => {
  const user = userEvent.setup()
  const updateSettings = vi.fn()
  mount(Board, () => ({ scope, columns: [{ items: [row], total: 1 }] }), {
    schema: withParent, options: { groupBy: 'phase', hidden: ['done', null], extra: ['parent'] },
    settingsOpen: true, updateSettings, onCloseSettings: vi.fn(),
  })
  await user.click(await screen.findByRole('button', { name: 'Visible fields' }))
  await user.click(await screen.findByRole('button', { name: 'Parent', pressed: true }))
  await user.click(screen.getByRole('menuitem', { name: 'Parent', expanded: false }))
  const related = await screen.findByRole('menu', { name: 'Parent' })
  await user.click(await within(related).findByRole('button', { name: 'name', pressed: false }))
  expect(within(related).getByRole('button', { name: 'name', pressed: true })).toBeVisible()
  await user.keyboard('{Escape}')
  expect(screen.getByRole('button', { name: 'Parent.name', pressed: true })).toBeVisible()
  await user.keyboard('{Escape}')
  await user.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!)
  expect(updateSettings).toHaveBeenCalledWith({ extra: ['parent.name'] })
})

it('restores personal lanes by option key, drops inaccessible fields, and retains server order', async () => {
  const order = [{ field: 'name', desc: true }]
  const { fetcher } = mount(Board, () => ({ scope, columns: [{ items: [row], total: 1 }] }),
    { order, options: { groupBy: 'phase', hidden: ['done', null, 'old'], extra: ['oldField'] } })
  await screen.findByRole('button', { name: 'Acme' })
  expect(screen.queryByRole('region', { name: 'Done' })).toBeNull()
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body))).toMatchObject({
    columns: [{ value: 'new' }], query: { ...criteria, fields: ['name', 'phase'], sort: order },
  })
})

it('orders lanes by stable key and requests one precise total for all matching records per lane', async () => {
  const price = { ...common, type: 'currency', settings: { currency: 'EUR' },
    attributes: [{ ...attribute, key: 'priceValue', kind: 'decimal' }] }
  const model = { ...schema, fields: { ...schema.fields, price } }
  const boardTotal = { field: 'price', op: 'sum' as const }
  const options = { groupBy: 'phase', laneOrder: ['done', null], boardTotal }
  expect(shareableSettings(model, [], options)).toBe(true)
  expect(shareableSettings(model, [], { ...options, laneOrder: ['missing'] })).toBe(false)
  expect(shareableSettings(model, [], { ...options, boardTotal: { field: 'name', op: 'sum' } })).toBe(false)
  const { fetcher } = mount(Board, body => 'kind' in body ?
    { scope, groups: [{ keys: ['new'], values: ['9007199254740993.25'], drilldown: {} }] } :
    { scope, columns: [{ items: [], total: 0 }, { items: [], total: 0 }, { items: [row], total: 25 }] },
  { schema: model, options: { ...options, laneOrder: ['deleted', 'done', null, 'done'] } })
  expect(await screen.findByRole('region', { name: 'New' })).toHaveTextContent('Acme')
  await screen.findByText(/9,007,199,254,740,993.25 EUR/)
  const empty = within(screen.getByRole('region', { name: 'Done' }))
  expect(empty.getByText('0 EUR')).toBeVisible()
  expect(empty.getByText(/· Sum$/)).toBeVisible()
  expect(screen.getAllByRole('region').map(region => region.getAttribute('aria-label'))).toEqual(['Kanban', 'Done', 'No value', 'New'])
  const calls = fetcher.mock.calls.map(([, request]) => JSON.parse(String(request.body)))
  expect(calls).toHaveLength(2)
  expect(calls.find(call => call.kind === 'chart')).toMatchObject({
    query: criteria, groupBy: ['phase'], measures: [{ op: 'sum', field: 'priceValue' }],
  })
  expect(calls.find(call => call.columns).columns).toEqual([{ value: 'done' }, { value: null }, { value: 'new' }])
})

it('projects color dependencies once without exposing them as card details, and hides rule-suppressed fields', async () => {
  const flag = { ...common, type: 'enum', attributes: [{ ...attribute, key: 'flag' }],
    settings: { options: [{ key: 'urgent', color: '#FFD700' }] } }
  const model = { ...schema, fields: { ...schema.fields, flag } }
  const flagged = { ...row, values: { ...row.values, flag: 'urgent' }, ruleStates: { name: { visible: false } } }
  const decoration = colorPlan(model, [], { mode: 'field', field: 'flag' })
  const { fetcher } = mount(Board, () => ({ scope, columns: [{ items: [flagged], total: 1 }] }),
    { schema: model, decoration, options: { groupBy: 'phase', hidden: ['done', null] } })
  const card = await screen.findByRole('article')
  expect(card).toHaveTextContent(id)
  expect(card).not.toHaveTextContent('Acme')
  expect(card).not.toHaveTextContent('urgent')
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).query.fields).toEqual(['name', 'phase', 'flag'])
})

it.each([true, false])('keeps the catalog marker on a neutral pipeline with colorColumns=%s', async columns => {
  const phase = { ...schema.fields.phase, settings: {
    optionSource: { kind: 'catalog', catalogId: id },
    options: [{ key: 'new', label: 'New', color: '#FBEAAC' }, { key: 'done', label: 'Done', color: '#19355A' }],
  } }
  const model = { ...schema, fields: { ...schema.fields, phase },
    pipelines: [{ field: 'phase', key: '', label: 'Sales', stages: ['new', 'done'], start: 'new' }] }
  const hidden = { ...row, id: '98f585b1-f172-4d4a-8678-5aae34108f96', ruleStates: { phase: { visible: false } } }
  const { fetcher } = mount(Board, () => ({ scope, columns: [{ items: [row, hidden], total: 2 }, { items: [], total: 0 }] }),
    { schema: model, fixedPipeline: true, options: { groupBy: 'phase', boardPipeline: '', colorColumns: columns } })
  const lane = await screen.findByRole('region', { name: 'New' })
  const [shown, suppressed] = within(lane).getAllByRole('article')
  expect(shown).toHaveTextContent('Acme')
  expect(shown).not.toHaveTextContent('New')
  expect(shown).not.toHaveTextContent(id.slice(0, 8))
  expect(shown).not.toHaveAttribute('style')
  expect(suppressed).not.toHaveTextContent('New')
  expect(suppressed.querySelector('.tag-frame')).toBeNull()
  expect(lane.querySelector<HTMLElement>('[data-heading-fill]')?.style.backgroundColor).toBe('#FBEAAC')
  expect(lane.style.backgroundColor).toBe('')
  expect(within(lane).queryByRole('button', { name: 'Column color · New' })).toBeNull()
  const heading = within(lane).getByRole('heading', { name: 'New' })
  expect(heading.querySelector<HTMLElement>('[data-lane-color]')?.style.backgroundColor).toBe('#FBEAAC')
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).query.fields).toEqual(['name', 'phase'])
})

it('uses catalog colors even with disabled legacy colors and a saved lane override', async () => {
  const phase = { ...schema.fields.phase, settings: { options: [{ key: 'new', label: 'New', color: '#19355A' }] } }
  mount(Board, () => ({ scope, boardVersion: 1, columns: [{ items: [row], total: 1 }] }),
    { schema: { ...schema, fields: { ...schema.fields, phase } }, options: publishedViewSettings.parse({ tabs: { board: {
      groupBy: 'phase', hidden: [null], colorColumns: false, boardOrder: 'manual',
      laneColors: [{ key: 'new', tone: { palette: 'amber', shade: '200' } }],
    } } }).tabs?.board })
  const lane = await screen.findByRole('region', { name: 'New' })
  expect(lane.style.borderTopColor).toBe('')
  expect(lane.querySelector<HTMLElement>('[data-lane-color]')?.style.backgroundColor).toBe('#19355A')
  expect(within(lane).getByRole('article')).not.toHaveTextContent('New')
})

it('reorders only visible columns and retains hidden keys when moving a heading', async () => {
  const updateSettings = vi.fn()
  const phase = { ...schema.fields.phase, settings: { options: ['First', 'Hidden', 'Last'] } }
  mount(Board, () => ({ scope, columns: [{ items: [], total: 0 }, { items: [], total: 0 }] }),
    { schema: { ...schema, fields: { ...schema.fields, phase } }, options: { groupBy: 'phase', hidden: ['Hidden', null] }, updateSettings })
  const lane = await screen.findByRole('region', { name: 'First' })
  const header = within(lane).getByRole('group', { name: 'First' })
  const handle = within(header).getByRole('button', { name: /^First$/ })
  expect(handle).toHaveAttribute('aria-keyshortcuts', 'Shift+ArrowLeft Shift+ArrowRight')
  fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
  expect(updateSettings).toHaveBeenCalledWith({ groupBy: 'phase', laneOrder: ['Last', 'Hidden', 'First', null] })
})

it('drops both legacy column color formats without losing shared display settings', () => {
  const view = { groupBy: 'phase', laneOrder: ['done', 'new'], colorColumns: true }
  const laneColors = [{ key: 'new', tone: { palette: 'amber', shade: '600' } }, { key: 'done', color: 'lime' }]
  expect(publishedViewSettings.parse({ tabs: { board: { ...view, laneColors } } })).toEqual({ tabs: { board: view } })
})

it('preserves the original catalog when coloring a string option and refuses protected or missing choices', () => {
  const other = { key: 'done', label: 'Done', icon: 'star', active: false }
  const list = { name: 'Stage', options: ['new', other], pipelineBound: true }
  expect(withOptionColor(list, 'new', 'primary')).toEqual({
    name: 'Stage', options: [{ key: 'new', label: 'new', color: 'primary' }, other],
  })
  expect(list.options).toEqual(['new', other])
  expect(() => withOptionColor({ ...list, readOnly: true }, 'new', 'primary')).toThrow(expect.objectContaining({ status: 403 }))
  expect(() => withOptionColor(list, 'gone', 'primary')).toThrow(expect.objectContaining({ status: 409 }))
})

it('moves ordinary cards by version and only commits a pipeline transition after permission and preview', async () => {
  const state = { modelRevision: 'v1', version: 3, field: 'phase', stage: 'new', kind: 'start',
    transitions: [{ from: 'new', to: 'done', kind: 'complete' }], history: [] }
  const final = { ...row, values: { ...row.values, phase: 'done', name: 'Prepared' } }
  const calls = vi.fn(async (url: string, _: RequestInit) =>
    Response.json(url.endsWith('/pipeline') ? state : url.endsWith('/transition-preview') ? final : row))
  vi.stubGlobal('fetch', calls)
  await moveCard(props, row, 'phase', 'done')
  expect(calls.mock.calls[0][0]).toBe('/api/web/presentation/kanban/move')
  expect(JSON.parse(String(calls.mock.calls[0][1].body))).toEqual({ object: 'Deal', id, version: 3, groupBy: 'phase', value: 'done' })
  const pipeline = { ...props, schema: { ...schema, fields: { ...schema.fields, phase: { ...schema.fields.phase, update: false } } } }
  await expect(moveCard(pipeline, row, 'phase', 'lost')).resolves.toBeUndefined()
  expect(calls).toHaveBeenCalledTimes(2)
  const validated = vi.fn()
  await moveCard(pipeline, row, 'phase', 'done', undefined, undefined, validated)
  expect(validated).toHaveBeenCalledWith(final)
  const [get, preview, move] = calls.mock.calls.slice(-3)
  expect(get[0]).toBe('/api/web/records/Deal/' + id + '/pipeline')
  expect(preview[0]).toMatch(/\/transition-preview$/)
  expect(move[0]).toMatch(/\/transition$/)
  expect(move[1].body).toBe(preview[1].body)
  expect(move[1].headers).toHaveProperty('Idempotency-Key')
  expect(preview[1].headers).not.toHaveProperty('Idempotency-Key')
})

it('previews a column change and sends only the missing values with the original anchor', async () => {
  const result = { ...row, version: 4, values: { ...row.values, phase: 'done', amount: 0 } }
  const model = { ...schema, kanban: { manage: false, entryConditions: false, exitConditions: false, entryRequired: true },
    fields: { ...schema.fields, amount: { ...common, type: 'integer', attributes: [{ ...attribute, key: 'amount', kind: 'integer' }] } } }
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/validate')) {
      const { values } = JSON.parse(String(init.body))
      const missing = { object: 'Deal', id, code: 'required', field: 'amount' }
      return values.amount === 0 ? Response.json({ schemaRevision: 'v1', version: 3,
        preview: [{ object: 'Deal', id, values: { score: 42 } }] }) :
        Response.json({ error: 'INVALID_RECORD', issues: [missing, missing] }, { status: 400 })
    }
    return Response.json(init.method === 'GET' ? row : result)
  })
  vi.stubGlobal('fetch', calls)
  const position = { boardVersion: 7, before: '98f585b1-f172-4d4a-8678-5aae34108f96' }
  const validated = vi.fn()
  const change = (values?: { amount: number }) => moveCard({ ...props, schema: model }, row, 'phase', 'done', position, values, validated)
  expect(await change()).toMatchObject({ required: ['amount'] })
  expect(calls.mock.calls.some(([url]) => url.endsWith('/move'))).toBe(false)
  expect(await change({ amount: 0 })).toEqual(result)
  expect(validated).toHaveBeenCalledWith({ ...row, values: { ...row.values, phase: 'done', amount: 0, score: 42 } })
  expect(JSON.parse(String(calls.mock.calls.at(-1)?.[1].body))).toEqual({ object: 'Deal', id, version: 3, groupBy: 'phase',
    value: 'done', values: { amount: 0 }, position })
})

it('projects sort inputs for optimistic drops without adding them to card details', async () => {
  const fee = { ...common, type: 'currency', attributes: [{ ...attribute, key: 'feeValue', kind: 'decimal' }] }
  const model = { ...schema, fields: { ...schema.fields, fee } }
  const order = [{ field: 'feeValue', desc: true }, { field: 'name' }]
  const { fetcher } = mount(Board, () => ({ scope, columns: [{ items: [{ ...row, values: { ...row.values, feeValue: '5.005' } }], total: 1 }] }),
    { schema: model, order, item: { object: 'Deal', actions: ['read', 'update'], navigation: true }, options: { groupBy: 'phase', hidden: ['done', null] } })
  expect(await screen.findByRole('article')).not.toHaveTextContent('5.005')
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).query.fields).toEqual(['name', 'phase', 'fee'])
  const terms = boardTerms(model, order)
  const card = (feeValue: string | null, name = 'Acme') => ({ ...row, values: { feeValue, name } })
  const tied = { ...card('87.000'), id: '98f585b1-f172-4d4a-8678-5aae34108f96' }
  const records = [card('87.000000000000000001'), card('87', 'Ab'), tied, card(null)]
  expect(automaticSlot(terms, card('87.0'), records)).toBe(2)
  expect(automaticSlot(terms, card('-100'), records)).toBe(3)
  expect(automaticSlot(terms, { ...row, values: { name: 'Zoo' } }, records)).toBe(4)
  expect(automaticSlot(terms, { ...card('100', 'Zoo'), ruleStates: { fee: { visible: false } } }, records)).toBe(4)
  expect(automaticSlot([], row, [tied])).toBe(0)
})

it('keeps sort rules on automatic boards and anchors manual drops to the loaded slice', async () => {
  const sort = [{ field: 'name', desc: true }]
  const { fetcher } = mount(Board, () => ({ scope, columns: [{ items: [row], total: 1 }] }),
    { order: sort, options: { groupBy: 'phase', hidden: ['done', null], boardOrder: 'automatic' } })
  await screen.findByText('Acme')
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).query.sort).toEqual(sort)
  const second = { ...row, id: '98f585b1-f172-4d4a-8678-5aae34108f96' }
  expect(dropPosition(5, row, [row, second], 1)).toEqual({ boardVersion: 5, after: second.id })
  expect(dropPosition(5, second, [row, second], 0)).toEqual({ boardVersion: 5, before: id })
  expect(dropPosition(5, second, [], 0)).toEqual({ boardVersion: 5 })
})

it('scopes a manual board to the default pipeline, including older records without a selector', async () => {
  const model = { ...schema, fields: { ...schema.fields, route: { ...schema.fields.phase, attributes: [{ ...attribute, key: 'route' }] } },
    pipelines: ['retail', 'trade'].map(key => ({ key, label: key, selector: 'route', field: 'phase', stages: ['new'], start: 'new' })) }
  const { fetcher } = mount(Board, () => ({ scope, boardVersion: 7, columns: [{ items: [row], total: 1 }] }),
    { schema: model, order: [{ field: 'name' }], options: { groupBy: 'phase', boardOrder: 'manual', boardPipeline: 'retail' } })
  await screen.findByText('Acme')
  const body = JSON.parse(String(fetcher.mock.calls[0][1].body))
  expect(body.manual).toBe(true)
  expect(body.query.sort).toBeUndefined()
  expect(body.columns).toEqual([{ value: 'new' }])
  expect(body.query.filter).toEqual({ op: 'and', args: [criteria.filter, { op: 'or', args: [
    { field: 'route', op: 'eq', value: 'retail' }, { field: 'route', op: 'isNull' },
  ] }] })
})

it('loads required transition values from the full record, previews and commits the transition with its position', async () => {
  const edge = { from: 'new', to: 'done', kind: 'complete', required: ['name', 'reason'] }
  const state = { modelRevision: 'v1', version: 3, field: 'phase', stage: 'new', kind: 'start', transitions: [edge], history: [] }
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/transition-preview') && !JSON.parse(String(init.body)).values.reason) {
      return Response.json({ error: 'INVALID_RECORD', issues: [{ id, field: 'reason', code: 'required' }] }, { status: 400 })
    }
    return Response.json(url.endsWith('/pipeline') ? state : row)
  })
  vi.stubGlobal('fetch', calls)
  const screen = { ...props, schema: { ...schema, fields: { ...schema.fields, phase: { ...schema.fields.phase, update: false },
    reason: { ...schema.fields.name, attributes: [{ ...attribute, key: 'reason' }] } } } }
  const position = { boardVersion: 2 }
  const partial = { ...row, values: { phase: 'new' } }
  const pending = await moveCard(screen, partial, 'phase', 'done', position)
  expect(pending).toMatchObject({ required: ['reason'], detail: { ...row, object: 'Deal' } })
  expect(calls.mock.calls.every(([, options]) => !Object.hasOwn(options.headers ?? {}, 'Idempotency-Key'))).toBe(true)
  const values = { reason: 'Final' }
  await moveCard(screen, partial, 'phase', 'done', position, values)
  const [preview, commit] = calls.mock.calls.slice(-2)
  expect(preview[0]).toMatch(/\/transition-preview$/)
  expect(JSON.parse(String(preview[1].body))).toEqual({ modelRevision: 'v1', version: 3, to: 'done', values })
  expect(commit[0]).toMatch(/\/kanban\/move$/)
  expect(JSON.parse(String(commit[1].body))).toEqual({ object: 'Deal', id, version: 3, groupBy: 'phase', value: 'done',
    position: { boardVersion: 2, modelRevision: 'v1', values } })
  await moveCard(screen, partial, 'phase', 'new', position)
  expect(JSON.parse(String(calls.mock.calls.at(-1)?.[1].body)).position).toEqual(position)
})

it('groups on the server and uses its exact drilldown instead of sampling loaded rows', async () => {
  const drilldown = { ...criteria, filter: { op: 'and', args: [criteria.filter, { field: 'phase', op: 'eq', value: 'new' }] } }
  const { fetcher, open } = mount(Analytics, body => 'kind' in body && body.kind === 'records' ?
    { scope, records: { items: [row] } } : { scope, groups: [{ keys: ['new'], values: [173], drilldown }] })
  fireEvent.click(await screen.findByRole('button', { name: /New.*173/ }))
  await screen.findByText('Acme')
  const [first, detail] = fetcher.mock.calls
  expect(first[0]).toBe('/api/web/presentation/analytics')
  expect(JSON.parse(String(first[1].body))).toMatchObject({ kind: 'chart', query: criteria, groupBy: ['phase'], measures: [{ op: 'count' }] })
  expect(JSON.parse(String(detail[1].body))).toMatchObject({ kind: 'records', query: drilldown })
  fireEvent.click(screen.getByRole('cell', { name: 'Acme' }))
  expect(open).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('link', { name: 'Acme' }))
  await waitFor(() => expect(open).toHaveBeenCalledWith(id))
})

it('formats a system timestamp in the analytics caption but keeps the original instant in drilldown', async () => {
  const raw = '2026-12-14T22:25:59.677007Z'
  const drilldown = { filter: { field: 'createdAt', op: 'eq', value: raw } }
  const createdAt = { ...common, type: 'system', attributes: [{ ...attribute, key: 'createdAt', kind: 'datetime' }] }
  const { fetcher } = mount(Analytics, body => 'kind' in body && body.kind === 'records' ?
    { scope, records: { items: [row] } } : { scope, groups: [{ keys: [raw], values: [173], drilldown }] },
    { options: { analyticsBy: 'createdAt' }, schema: { ...schema, fields: { ...schema.fields, createdAt } } })
  fireEvent.click(await screen.findByRole('button', { name: /12\/15\/2026, 03:55.*173/ }))
  await screen.findByText('Acme')
  expect(JSON.parse(String(fetcher.mock.calls[1][1].body)).query).toMatchObject(drilldown)
})

it('keeps independent transition failures on untouched fields while correcting the first input', async () => {
  const model = { ...schema, fields: { ...schema.fields,
    reason: { ...common, type: 'short_text', attributes: [{ ...attribute, key: 'reason' }] } } }
  function Form() {
    const [error, setError] = useState<unknown>(new RecordRequestError(400, 'invalid_record', [
      { field: 'name', code: 'required' }, { field: 'reason', code: 'max_length', params: { maxLength: 10 } },
    ]))
    return <TransitionDialog {...props} schema={model} row={{ ...row, object: 'Deal' }} required={['name', 'reason']}
      title="Review" pending={false} error={error} close={vi.fn()} clear={() => setError(undefined)} submit={vi.fn()} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Form />
  </QueryClientProvider></I18nProvider>)
  const [name, reason] = await screen.findAllByRole('textbox')
  expect(reason).toHaveAccessibleDescription(/10/)
  await userEvent.type(name, 'A')
  expect(name).not.toHaveAttribute('aria-invalid', 'true')
  expect(reason).toHaveAccessibleDescription(/10/)
})
