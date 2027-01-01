import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { createRecordPatcher, type RecordRow } from '../records'
import { FieldSet } from '../ui/field-presentation'
import { useLiveHighlight } from '../ui/live-highlight'
import { LiveRecordTable } from '../ui/records/LiveRecordTable'
import { LayoutActions, LayoutCommandsProvider, LayoutSettings } from './layout-commands'
import { CardLayout } from './CardLayout'
import { RecordList } from './RecordList'
import { listGroupFields, listGrouping, listProjection } from './list-model'
import { ListLine } from './ListLine'
import { cardEntry, recordOpening } from './card-navigation'
import { taskPlan } from './task-model'
import { useWorkspacePreferences, type WorkspaceSnapshot } from './preferences'
import { automaticTabs, columnTotal, galleryImage, mergeVisibleOrder, parentFields, publishedViewSettings, shareableSettings, tabOrder, tableMeasures,
  resolvePrimaryBoard, taskBoardViewKey, usePersonalDocument, useViewSettings } from './record-view-settings'
import { WorkspaceStorageContext, workspaceStorage } from './workspace-state'
import { cardSections } from './card-layout-model'
import { describeLayout, layoutFields, translateSchema, type Schema } from './schema'

const first = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const second = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
const personal = { id: first, name: 'Mine', editable: true, scope: 'personal', version: 1 }
const shared = { id: second, name: 'Team', editable: false, scope: 'shared', version: 2 }
const field = { type: 'short_text', create: true, update: true, multiple: false,
  attributes: [{ key: 'name', kind: 'text', role: 'value', sortable: true, operators: ['eq'] }] }
const parent = { ...field, relation: 'one', targets: ['Order'], attributes: [{ ...field.attributes[0], role: 'id' }] }
const schema: Schema = { object: 'Order', revision: 'r', maxHops: 2, fields: { name: field } }
const data = { canCreatePersonal: true, canCreateShared: false, items: [personal, shared],
  preferences: { version: 2, defaultId: first, favorites: [second] } }

afterEach(() => vi.unstubAllGlobals())

it('uses the target object policy for every direct entry and for linked records', () => {
  const target = { openCard: 'dialog', createCard: 'panel', openRelatedCard: 'panel', createRelatedCard: 'dialog' } as const
  for (const source of ['table', 'other', 'taskList', 'search', 'notification', 'direct'] as const) {
    expect(recordOpening(target, cardEntry(source), false)).toMatchObject({ mode: 'dialog', back: true })
    expect(recordOpening(target, cardEntry(source), true)).toMatchObject({ mode: 'panel', back: false })
  }
  expect(recordOpening(target, null, false)).toMatchObject({ mode: 'dialog', back: false })
  expect(recordOpening(target, cardEntry('relation'), false)).toMatchObject({ mode: 'panel', back: true })
  expect(recordOpening(target, cardEntry('relation'), true)).toMatchObject({ mode: 'dialog', back: true })
  expect(recordOpening(undefined, null, false).mode).toBe('panel')
  expect(recordOpening(undefined, null, true).mode).toBe('dialog')
  expect(recordOpening(undefined, cardEntry('relation'), false).mode).toBe('dialog')
  expect(recordOpening(undefined, cardEntry('relation'), true).mode).toBe('dialog')
})

it('selects the target calendar and Kanban rules independently of direct and linked cards', () => {
  for (const source of ['calendar', 'board'] as const) {
    expect(recordOpening(undefined, cardEntry(source), false)).toMatchObject({ mode: 'dialog', back: true })
    expect(recordOpening(undefined, cardEntry(source), true)).toMatchObject({ mode: 'dialog', back: true })
  }
  const target = {
    openCard: 'panel', createCard: 'panel', openRelatedCard: 'dialog', createRelatedCard: 'dialog',
    openCalendarCard: 'dialog', createCalendarCard: 'panel', openBoardCard: 'panel', createBoardCard: 'dialog',
  } as const
  expect(recordOpening(target, cardEntry('calendar'), false).mode).toBe('dialog')
  expect(recordOpening(target, cardEntry('calendar'), true).mode).toBe('panel')
  expect(recordOpening(target, cardEntry('board'), false).mode).toBe('panel')
  expect(recordOpening(target, cardEntry('board'), true).mode).toBe('dialog')
})

it('offers only scalar totals permitted by the current schema and preserves the logical column key', () => {
  const amount = { ...field, type: 'currency', attributes: [
    { ...field.attributes[0], kind: 'decimal', key: 'amountValue' },
    { ...field.attributes[0], role: 'currency', key: 'amountCurrency' },
  ] }
  const money = { ...amount, settings: { currency: 'EUR' } }
  const date = { ...field, type: 'expression', attributes: [{ ...field.attributes[0], key: 'due', kind: 'date' }] }
  const blocked = { ...field, attributes: [{ ...field.attributes[0], operators: undefined }] }
  const model = { ...schema, fields: { name: field, amount: money, due: date, blocked } }
  expect(columnTotal(amount)?.operations).toEqual(['count'])
  expect(columnTotal(money)?.operations).toEqual(['sum', 'avg', 'min', 'max', 'count'])
  expect(columnTotal(date)?.operations).toEqual(['min', 'max', 'count'])
  expect(columnTotal(field)?.operations).toEqual(['count'])
  expect(columnTotal({ ...field, multiple: true })).toBeUndefined()
  expect(columnTotal({ ...field, relation: 'one' })).toBeUndefined()
  expect(columnTotal({ ...field, settings: { presentation: { list: false } } })).toBeUndefined()
  expect(columnTotal(blocked)).toBeUndefined()
  expect(tableMeasures(model, ['name', 'amount', 'blocked'], { name: 'min', due: 'max', amount: 'avg', blocked: 'count' }))
    .toEqual([expect.objectContaining({ column: 'amount', field: 'amountValue', op: 'avg', unit: 'EUR' })])
  expect(shareableSettings(model, [], { totals: { amount: 'sum', name: 'count' } })).toBe(true)
  expect(shareableSettings(model, [], { totals: { due: 'sum' } })).toBe(false)
  expect(shareableSettings(model, [], { totals: { absent: 'count' } })).toBe(false)
})

it('retains the canonical order of favorites while ignoring vanished tabs and appending new modes', () => {
  expect(tabOrder(['table', 'list', 'board', first, second], [second, first], [first, 'gallery', 'table', second, 'table']))
    .toEqual([second, 'table', first, 'list', 'board'])
})

it('offers only a visible, singular and self-referencing parent with projected identity', () => {
  const model = { ...schema, fields: {
    parent, another: { ...parent, targets: ['User'] }, many: { ...parent, multiple: true },
    withoutType: { ...parent, relation: 'parent' }, hidden: { ...parent, settings: { presentation: { list: false } } },
    polymorphic: { ...parent, relation: 'parent', attributes: [...parent.attributes, { ...field.attributes[0], role: 'type' }] },
  } }
  expect(parentFields(model)).toEqual(['parent', 'polymorphic'])
})

async function open(views: object = data, model = schema, actions = ['read'], workflows: object[] = []) {
  const client = new QueryClient()
  const calls = vi.fn(async (_url: string, _init: RequestInit) => Response.json(views))
  const discovery = vi.fn(async () => Response.json({ items: workflows }))
  const onOpen = vi.fn()
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    url === '/api/web/actions' && init.method === 'GET' ? discovery() : calls(url, init))
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <MemoryRouter>
      <RecordList dark={false} schema={model} item={{ object: model.object, navigation: true, actions }}
        csrfToken="session" open={onOpen} refresh={vi.fn()} />
    </MemoryRouter>
  </QueryClientProvider></I18nProvider>)
  return { calls, client, discovery, onOpen, tabs: within(await screen.findByRole('tablist', { name: 'Views' })) }
}

it('uses one Shell tab bar for the table and real saved views, with the favorite first and default active', async () => {
  const { tabs, calls, discovery } = await open()
  expect(screen.getAllByRole('tablist')).toHaveLength(1)
  expect(tabs.getAllByRole('tab').map(tab => tab.getAttribute('aria-label'))).toEqual(['Table', 'Team', 'Mine'])
  expect(tabs.getByRole('tab', { selected: true })).toHaveAccessibleName('Mine')
  expect(screen.queryByRole('combobox', { name: 'View' })).toBeNull()
  expect(tabs.queryByRole('button')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Add view' })).toBeNull()
  const user = userEvent.setup()
  await user.click(tabs.getByRole('tab', { name: 'Mine' }))
  await user.keyboard('{ArrowLeft}')
  expect(tabs.getByRole('tab', { selected: true })).toHaveAccessibleName('Team')
  expect(tabs.getByRole('tab', { name: 'Team' })).toHaveFocus()
  expect(tabs.queryByRole('button')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'View options' }))
  expect(await screen.findByRole('menuitem', { name: 'Add' })).not.toHaveAttribute('aria-disabled', 'true')
  await screen.findByRole('menuitem', { name: 'Remove from favorite views' })
  expect(screen.queryByRole('menuitem', { name: 'Delete view' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
  expect(discovery).toHaveBeenCalledTimes(1)
})

const stage = { ...field, type: 'enum', settings: { options: ['new', 'done'], label: 'Stage' },
  attributes: [{ ...field.attributes[0], key: 'stage', operators: ['eq', 'isNull'] }] }
const starts = { ...field, type: 'datetime',
  attributes: [{ ...field.attributes[0], key: 'starts', kind: 'datetime', operators: ['lt', 'gte'] }] }
const pipeline = { key: 'sales', selector: 'route', label: 'Sales', field: 'stage', stages: ['new'], start: 'new' }
const boardPage = (count: number) => Response.json({
  scope: { cursor: 9, revision: schema.revision, acl: 2, objects: [schema.object] },
  columns: Array.from({ length: count }, () => ({ items: [], total: 0 })),
})

it('only adds enabled calendar and named pipeline tabs alongside saved views and respects creation rights', async () => {
  live()
  const model = translateSchema({ ...schema, fields: { name: field, starts,
    route: { ...stage, settings: { options: ['sales', { key: 'support', label: 'Customer service' }] },
      attributes: [{ ...stage.attributes[0], key: 'route' }] }, stage },
    views: { calendarEnabled: true },
    pipelines: [pipeline, { ...pipeline, key: 'support', label: 'Support', stages: ['done'], start: 'done' }] }, 'en')
  const { tabs, calls } = await open({ ...data, canCreatePersonal: false }, model)
  expect(tabs.getAllByRole('tab').map(tab => tab.getAttribute('aria-label')))
    .toEqual(['Table', 'Calendar', 'Sales', 'Customer service', 'Mine'])
  expect(tabs.getByRole('tab', { selected: true })).toHaveAccessibleName('Mine')
  expect(tabs.queryByRole('button')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Other views' }))
  const team = await screen.findByRole('menuitem', { name: 'Team' })
  expect(team.querySelector('svg')).toBeInTheDocument()
  await userEvent.click(team)
  expect(tabs.getByRole('tab', { selected: true })).toHaveAccessibleName('Team')
  expect(tabs.queryByRole('tab', { name: 'Mine' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await screen.findByRole('menu')
  expect(screen.queryByRole('menuitem', { name: 'Add' })).toBeNull()
  await userEvent.keyboard('{Escape}')
  calls.mockResolvedValueOnce(boardPage(1))
  await userEvent.click(tabs.getByRole('tab', { name: 'Customer service' }))
  await screen.findByRole('region', { name: 'Kanban' })
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toMatchObject({
    groupBy: 'stage', columns: [{ value: 'done' }], query: { filter: { field: 'route', op: 'eq', value: 'support' } },
  })
})

it('uses the pipeline name on its automatic board and localizes the missing legacy name', async () => {
  const { tabs } = await open(data, { ...schema, fields: { name: field, stage },
    pipelines: [{ ...pipeline, selector: undefined, key: 'main', label: '' }] })
  expect(tabs.getByRole('tab', { name: 'Main pipeline' })).toBeVisible()
})

it('toggles fields in the saved Kanban tab menu independently of the matching pipeline', async () => {
  live()
  const model = translateSchema({ ...schema, titleField: 'name', fields: {
    name: field, stage, starts: { ...starts, componentOnly: true },
  }, schedule: { start: 'starts' }, pipelines: [{ ...pipeline, selector: undefined }] }, 'en')
  const { tabs, calls } = await open(data, model)
  calls.mockImplementation(async () => boardPage(3))
  await option('Kanban · for me')
  await screen.findByRole('region', { name: 'Kanban' })
  const picker = await visibleFields()
  expect(picker.queryByRole('button', { name: /Stage|starts|name/ })).toBeNull()
  await userEvent.click(picker.getByRole('button', { name: 'Schedule', pressed: false }))
  await waitFor(() => expect(JSON.parse(String(calls.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
    groupBy: 'stage', query: { fields: ['name', 'stage', 'starts'] },
  }))
  expect(screen.queryByRole('dialog')).toBeNull()
  await userEvent.keyboard('{Escape}{Escape}')
  calls.mockImplementation(async () => boardPage(1))
  await userEvent.click(tabs.getByRole('tab', { name: 'Sales' }))
  expect((await visibleFields()).getByRole('button', { name: 'Schedule', pressed: false })).toBeVisible()
  await userEvent.keyboard('{Escape}{Escape}')
  calls.mockImplementation(async () => boardPage(3))
  await userEvent.click(tabs.getByRole('tab', { name: 'Mine' }))
  expect((await visibleFields()).getByRole('button', { name: 'Schedule', pressed: true })).toBeVisible()
})

it('retains the primary board when a second pipeline is added and prefers explicit settings', () => {
  const saved = { tabs: { 'pipeline:': { hidden: ['won'] } }, names: { 'pipeline:': 'Sales' }, order: ['pipeline:', 'table'] }
  const resolved = resolvePrimaryBoard(saved, 'main')
  expect(resolved).toEqual({ tabs: { 'pipeline:main': { hidden: ['won'] } }, names: { 'pipeline:main': 'Sales' },
    order: ['pipeline:main', 'table'] })
  expect(resolvePrimaryBoard({ ...saved, tabs: { ...saved.tabs, 'pipeline:main': { hidden: [] } },
    order: [...saved.order, 'pipeline:main'] }, 'main')).toEqual({
    ...resolved, tabs: { 'pipeline:main': { hidden: [] } }, order: ['table', 'pipeline:main'],
  })
})

it('keeps resource planning accessible without dates unless the calendar is explicitly disabled', () => {
  const resource = { ...schema, object: 'PlanningResource' }
  expect([...automaticTabs(resource, []).keys()]).toEqual(['table', 'calendar'])
  expect([...automaticTabs({ ...resource, views: { calendarEnabled: false } }, []).keys()]).toEqual(['table'])
})

it('keys automatic boards by graph, reusing an explicit legacy board without duplicating its stage grouping', () => {
  const single = { ...pipeline, key: '', selector: undefined, label: '' }
  const model = { ...schema, fields: { stage, starts }, pipelines: [single] }
  const board = { groupBy: 'stage' }
  expect([...automaticTabs(schema, ['stage'], board).keys()]).toEqual(['table', 'board'])
  const tabs = automaticTabs(model, ['stage'], board)
  expect([...tabs.keys()]).toEqual(['table', 'pipeline:'])
  expect(tabs.get('pipeline:')).toMatchObject({ mode: 'board', inheritBoard: true, pipeline: single })
  expect([...automaticTabs(model, ['stage'], { ...board, mode: 'board' }).keys()]).toEqual(['table', 'pipeline:'])
  const independent = automaticTabs(model, ['stage'], { ...board, standaloneBoard: true })
  expect([...independent.keys()]).toEqual(['table', 'board', 'pipeline:'])
  expect(independent.get('pipeline:')?.inheritBoard).toBe(false)
  expect([...automaticTabs(model, []).keys()]).toEqual(['table'])
  expect(automaticTabs({ ...model, views: { scheduleStartField: 'starts' } }, []).has('calendar')).toBe(true)
  expect(automaticTabs({ ...model, views: { scheduleStartField: 'starts', calendarEnabled: false } }, []).has('calendar')).toBe(false)
  const longest = 'a'.repeat(128)
  const imported = { tabs: { 'pipeline:': board, ['pipeline:' + longest]: { ...board, boardPipeline: longest } } }
  expect(publishedViewSettings.parse(imported)).toEqual(imported)
})

it('waits for explicit removal if an active quick filter disappears during a preferences refresh', async () => {
  const { calls } = await open({ ...data, items: [personal, { ...shared, smartFilter: false,
    filter: { field: 'name', op: 'eq', value: 'First' } }] })
  const bar = within(screen.getByRole('group', { name: 'Quick filters' }))
  await userEvent.click(bar.getByRole('button', { name: 'Team' }))
  expect(bar.getByRole('button', { name: 'Team', pressed: true })).toBeVisible()
  calls.mockResolvedValueOnce(Response.json({ version: 3, favorites: [] }))
    .mockResolvedValueOnce(Response.json({ ...data, items: [personal], preferences: { version: 3, favorites: [] } }))
  await option('Clear default')
  const reset = await screen.findByRole('button', { name: 'Remove quick filters' })
  expect(screen.queryByRole('columnheader')).toBeNull()
  expect(screen.queryByRole('tablist', { name: 'Views' })).toBeNull()
  await userEvent.click(reset)
  expect(screen.getByRole('tab', { selected: true })).toHaveAccessibleName('Mine')
  expect(screen.queryByRole('group', { name: 'Quick filters' })).toBeNull()
})

it('scopes local search to a tab and clears it without changing the view filter or asking for global matches', async () => {
  const connect = live()
  const filter = { field: 'name', op: 'eq', value: 'First' }
  const { tabs, calls } = await open({ ...data, items: [{ ...personal, filter }, shared] })
  await option('List · for me')
  const first = connect()
  first.page(1, 'First')
  const search = () => screen.getByRole('button', { name: 'Search' })
  const input = () => screen.getByRole('textbox', { name: 'Search' })
  await userEvent.click(search())
  fireEvent.change(input(), { target: { value: ' First ' } })
  await waitFor(() => expect(first.sent.at(-1)).toMatchObject({ query: { filter, search: 'First' } }))
  await userEvent.click(tabs.getByRole('tab', { name: 'Team' }))
  await option('List · for me')
  const team = connect()
  expect(team.sent[0]).not.toHaveProperty('query.search')
  await userEvent.click(search())
  fireEvent.change(input(), { target: { value: 'Second' } })
  await userEvent.click(tabs.getByRole('tab', { name: 'Mine' }))
  const restored = connect()
  expect(input()).toHaveValue(' First ')
  expect(restored.sent[0]).toMatchObject({ query: { filter, search: 'First' } })
  restored.page(1, 'First')
  await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
  await waitFor(() => expect(restored.sent.at(-1)).not.toHaveProperty('query.search'))
  expect(restored.sent.at(-1)).toMatchObject({ query: { filter } })
  expect(calls.mock.calls.map(([url]) => url)).toEqual(['/api/web/records/Order/views'])
})

it('rejects an overlong local query without broadening the live selection', async () => {
  const connect = live()
  await open()
  await option('List · for me')
  const socket = connect()
  socket.page(1, 'First')
  await userEvent.click(screen.getByRole('button', { name: 'Search' }))
  const input = screen.getByRole('textbox', { name: 'Search' })
  fireEvent.change(input, { target: { value: 'First' } })
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ query: { search: 'First' } }))
  socket.page(2, 'First')
  fireEvent.change(input, { target: { value: 'x'.repeat(257) } })
  expect(screen.getByText(/256 characters/)).toBeVisible()
  expect(input).toHaveValue('First')
  expect(socket.sent.at(-1)).toMatchObject({ query: { search: 'First' } })
  await userEvent.clear(input)
  expect(screen.queryByText(/256 characters/)).toBeNull()
})

it('keeps smart filters out of the tab order and applies them on top of the view filter', async () => {
  const connect = live()
  const filter = { field: 'name', op: 'eq', value: 'First' }
  const smart = { ...shared, smartFilter: true, filter: { field: 'name', op: 'eq', value: 'Second' } }
  const { tabs } = await open({ ...data, items: [{ ...personal, filter }, smart] })
  expect(tabs.queryByRole('tab', { name: 'Team' })).toBeNull()
  await option('List · for me')
  const socket = connect()
  expect(socket.sent[0]).toMatchObject({ query: { filter } })
  socket.page(1, 'First')
  const bar = within(screen.getByRole('group', { name: 'Quick filters' }))
  await userEvent.click(bar.getByRole('button', { name: 'Team' }))
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ query: { filter: { op: 'and', args: [filter, smart.filter] } } }))
  socket.page(2, 'Second')
  await userEvent.click(screen.getByRole('button', { name: 'Filters', description: 'Filter applied' }))
  await userEvent.click(within(await screen.findByRole('dialog', { name: 'Filter' })).getByRole('button', { name: 'Clear' }))
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ query: { filter } }))
  expect(bar.queryByRole('button', { name: /Remove/ })).toBeNull()
})

it('combines tags with AND even for a saved filter that used to replace the selection', async () => {
  const connect = live()
  const firstTag = { ...shared, smartFilter: true, filter: { field: 'name', op: 'eq', value: 'Studio' } }
  const secondTag = { ...personal, id: '1c575f49-85c3-493f-9539-f04e01f3cbac', name: 'Pending', smartFilter: true,
    replaceFilter: true, filter: { field: 'stage', op: 'eq', value: 'new' } }
  await open({ ...data, items: [personal, firstTag, secondTag],
    preferences: { ...data.preferences, favorites: [firstTag.id, secondTag.id] } }, { ...schema, fields: { name: field, stage } })
  await option('List · for me')
  const socket = connect()
  socket.page(1, 'Studio')
  const tags = within(screen.getByRole('group', { name: 'Quick filters' }))
  await userEvent.click(tags.getByRole('button', { name: 'Team' }))
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ query: { filter: firstTag.filter } }))
  socket.page(2, 'Studio')
  await userEvent.click(tags.getByRole('button', { name: 'Pending' }))
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({
    query: { filter: { op: 'and', args: [firstTag.filter, secondTag.filter] } },
  }))
  socket.page(3, 'Studio')
  await userEvent.click(tags.getByRole('button', { name: 'Team' }))
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ query: { filter: secondTag.filter } }))
})

it('keeps the manual condition and active tag when switching tabs with different view filters', async () => {
  const connect = live()
  const smart = { ...shared, smartFilter: true, filter: { field: 'stage', op: 'eq', value: 'new' } }
  const other = { ...personal, id: '1c575f49-85c3-493f-9539-f04e01f3cbac', name: 'Focused',
    filter: { field: 'name', op: 'eq', value: 'Base' } }
  const { tabs } = await open({ ...data, items: [personal, smart, other] }, { ...schema, fields: { name: field, stage } })
  await option('List · for me')
  const socket = connect()
  socket.page(1, 'Studio')
  await userEvent.click(screen.getByRole('button', { name: 'Filters' }))
  const form = within(await screen.findByRole('dialog', { name: 'Filter' }))
  await userEvent.type(form.getByRole('combobox', { name: 'Value' }), 'Studio')
  await userEvent.click(form.getByRole('button', { name: 'Apply' }))
  const manual = { field: 'name', op: 'eq', value: 'Studio' }
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ query: { filter: manual } }))
  socket.page(2, 'Studio')
  await userEvent.click(screen.getByRole('button', { name: 'Team' }))
  const selection = { op: 'and', args: [manual, smart.filter] }
  await waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ query: { filter: selection } }))
  await userEvent.click(tabs.getByRole('tab', { name: 'Focused' }))
  const tags = within(screen.getByRole('group', { name: 'Quick filters' }))
  expect(tags.getByRole('button', { name: 'Team', pressed: true })).toBeVisible()
  expect(tags.getByRole('button', { name: /Remove · .*Studio/ })).toBeVisible()
  await option('Gallery · for me')
  expect(connect().sent[0]).toMatchObject({ query: { filter: { op: 'and', args: [other.filter, selection] } } })
  await userEvent.click(tabs.getByRole('tab', { name: 'Mine' }))
  expect(connect().sent[0]).toMatchObject({ query: { filter: selection } })
})

it.each(['shared', 'personal'])('offers personal color filters only for a personal saved display (%s)', async scope => {
  live()
  const tab = { ...personal, scope, display: { mode: 'table' } }
  const other = { ...shared, scope: 'personal', filter: { field: 'name', op: 'eq', value: 'First' } }
  await open({ ...data, canCreateShared: true, items: [tab, other] })
  await option('Table colors')
  const editor = within(await screen.findByRole('dialog', { name: 'Table colors' }))
  await userEvent.click(editor.getByRole('combobox', { name: 'Row color' }))
  expect(!!screen.queryByRole('option', { name: 'By rules' })).toBe(scope === 'personal')
})

it.each(['Kanban', 'Calendar', 'Analytics'])('sends smart filter tags together with the base filter to %s', async mode => {
  live()
  const filter = { field: 'name', op: 'eq', value: 'First' }
  const smart = { ...shared, smartFilter: true, filter: { field: 'stage', op: 'eq', value: 'new' } }
  const model = { ...schema, titleField: 'name', fields: { name: field, starts, stage }, views: { scheduleStartField: 'starts' } }
  const { calls } = await open({ ...data, items: [{ ...personal, filter }, smart] }, model)
  const scope = { cursor: 9, revision: schema.revision, acl: 2, objects: [schema.object] }
  const queries: object[] = []
  calls.mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('calendar')) {
      queries.push(body.sources[0].query)
      return Response.json({ scope, items: [], sources: [{}] })
    }
    queries.push(body.query)
    if (url.endsWith('analytics')) return Response.json({ scope, groups: [] })
    return boardPage(body.columns.length)
  })
  await option(mode + ' · for me')
  await waitFor(() => expect(queries.at(-1)).toMatchObject({ filter }))
  const tags = within(screen.getByRole('group', { name: 'Quick filters' }))
  await userEvent.click(tags.getByRole('button', { name: 'Team' }))
  await waitFor(() => expect(queries.at(-1)).toMatchObject({ filter: { op: 'and', args: [filter, smart.filter] } }))
  await userEvent.click(tags.getByRole('button', { name: 'Team' }))
  await waitFor(() => expect(queries.at(-1)).toMatchObject({ filter }))
  if (mode === 'Analytics') {
    await option('Configure')
    const dialog = within(await screen.findByRole('dialog', { name: 'Configure' }))
    expect(dialog.getByRole('button', { name: 'View filter' })).toBeVisible()
  }
})

it.each(['Apply', 'Clear'])('updates the base filter separately from the active quick filters and stored view layout with %s', async action => {
  const connect = live()
  const named = { ...personal, filter: { field: 'name', op: 'eq', value: 'First' },
    columns: [{ field: 'name', width: 290, pinned: 'left' }], sort: [{ field: 'name' }] }
  const smart = { ...shared, smartFilter: true, filter: { field: 'name', op: 'eq', value: 'Second' } }
  const { calls } = await open({ ...data, items: [named, smart] })
  await option('List · for me')
  const socket = connect()
  socket.page(1, 'First')
  await userEvent.click(screen.getByRole('button', { name: 'Team' }))
  await option('Configure')
  const settings = within(await screen.findByRole('dialog', { name: 'Configure' }))
  await userEvent.click(settings.getByRole('button', { name: 'View filter' }))
  const form = within(await screen.findByRole('dialog', { name: 'View filter' }))
  expect(form.queryByRole('region', { name: 'Smart filters' })).toBeNull()
  expect(form.queryByRole('combobox', { name: 'Smart filters' })).toBeNull()
  const input = form.getByRole('combobox', { name: 'Value' })
  expect(input).toHaveValue('First')
  const filter = action === 'Apply' ? { ...named.filter, value: 'Reviewed' } : undefined
  if (filter) {
    await userEvent.clear(input)
    await userEvent.type(input, filter.value)
    await userEvent.keyboard('{Escape}{Escape}')
    expect(input).toBeVisible()
    await userEvent.click(form.getByRole('button', { name: /^Close$/ }))
    expect(await screen.findByRole('alertdialog', { name: 'Save changes?' })).toBeVisible()
    await userEvent.keyboard('{Escape}')
    expect(input).toHaveValue(filter.value)
  }
  const updated = { ...named, version: 2, filter }
  calls.mockResolvedValueOnce(Response.json(updated)).mockResolvedValueOnce(Response.json({ ...data, items: [updated, smart] }))
  await userEvent.click(form.getByRole('button', { name: action }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'View filter' })).toBeNull())
  await userEvent.click(settings.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(calls.mock.calls[1][0]).toBe('/api/web/records/Order/views/' + first)
  expect(calls.mock.calls[1][1].method).toBe('PUT')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    name: named.name, scope: named.scope, version: 1, sort: named.sort, columns: named.columns, ...filter && { filter },
  })
  expect(connect().sent.at(-1)).toMatchObject({ query: { filter: filter ? { op: 'and', args: [filter, smart.filter] } : smart.filter } })
})

it('imports a legacy reference as the tab’s own versioned predicate without publishing it in the appearance', async () => {
  const filter = { field: 'name', op: 'eq', value: 'First' }
  const smart = { ...shared, smartFilter: true, filter }
  const { calls } = openWithFilterSettings({ ...data, items: [smart], preferences: { version: 1, favorites: [] } },
    { tabs: { table: { filterId: second }, calendar: { filterId: second } } })
  await waitFor(() => expect(calls.mock.calls.some(([url, init]) => url.endsWith('/views') && init.method === 'POST')).toBe(true))
  const writes = calls.mock.calls.filter(([url, init]) => url.endsWith('/views') && init.method === 'POST')
  expect(writes.map(([, init]) => JSON.parse(String(init.body)))).toEqual([{ name: 'Table', builtin: 'table', scope: 'personal', filter }])
  await screen.findByRole('button', { name: 'View filter' })
  expect(screen.getAllByRole('tab')).toHaveLength(1)
  expect(publishedViewSettings.safeParse({ tabs: { table: { filter } } }).success).toBe(false)
})

it('does not follow changes to a legacy preset when the first save fails', async () => {
  const smart = { ...shared, smartFilter: true, filter: { field: 'name', op: 'eq', value: 'First' } }
  const views = { ...data, items: [smart], preferences: { version: 1, favorites: [] } }
  const { client } = openWithFilterSettings(views, { tabs: { table: { filterId: second } } }, true)
  await screen.findByRole('alert')
  expect(screen.getByRole('button', { name: 'View filter' })).toBeVisible()
  act(() => {
    client.setQueriesData({ queryKey: ['crm', 'views'] }, { ...views, items: [{ ...smart, version: smart.version + 1,
      filter: { ...smart.filter, value: 'Changed elsewhere' } }] })
  })
  await screen.findByText(/The view filter is unavailable/)
  expect(screen.queryByRole('table')).toBeNull()
})

function openWithFilterSettings(views: object, settings: object, failSnapshot = false, failRead = false) {
  const workspace = { workspace: { formatVersion: 1, revision: 1, values: {} }, canManage: false,
    personal: { revision: 1, values: { 'recordViews.Order': settings } } }
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/workspace') && failRead) {
      failRead = false
      return Response.json({ error: 'unavailable' }, { status: 503 })
    }
    if (url.endsWith('/views') && init.method === 'POST') {
      if (failSnapshot) return Response.json({ error: 'unavailable' }, { status: 503 })
      return Response.json({ ...personal, id: '99873890-ccc6-41c7-b5ec-8979ff3d578b', ...JSON.parse(String(init.body)) })
    }
    if (url.endsWith('/views')) return Response.json(views)
    if (url.endsWith('/actions')) return Response.json({ items: [] })
    if (url.endsWith('/workspace/preferences') && init.method === 'PUT') {
      workspace.personal = { revision: workspace.personal.revision + 1, values: JSON.parse(String(init.body)).values }
    }
    return Response.json(workspace)
  })
  vi.stubGlobal('fetch', calls)
  function List() {
    const preferences = useWorkspacePreferences('tester', 'session')
    return <RecordList dark={false} schema={schema} item={{ object: schema.object, navigation: true, actions: ['read'] }}
      csrfToken="session" open={vi.fn()} refresh={vi.fn()} preferences={preferences} />
  }
  const client = new QueryClient()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}><List /></QueryClientProvider></I18nProvider>)
  return { calls, workspace, client }
}

it('requires an explicit choice after losing access to an automatic tab filter', async () => {
  const { calls } = openWithFilterSettings({ ...data, items: [personal], preferences: { version: 1, favorites: [] } },
    { tabs: { table: { filterId: second } } })
  await screen.findByText(/The view filter is unavailable/)
  expect(screen.queryByRole('table')).toBeNull()
  await userEvent.click(screen.getByRole('tab', { name: 'Mine' }))
  await userEvent.click(screen.getByRole('tab', { name: 'Table' }))
  await screen.findByText(/The view filter is unavailable/)
  await userEvent.click(screen.getByRole('button', { name: 'View filter' }))
  const form = within(await screen.findByRole('dialog', { name: 'View filter' }))
  expect(form.queryByRole('region', { name: 'Smart filters' })).toBeNull()
  await userEvent.click(form.getByRole('button', { name: 'Clear' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.queryByText(/The view filter is unavailable/)).toBeNull()
  const write = calls.mock.calls.find(([url, init]) => url.endsWith('/views') && init.method === 'POST')
  expect(JSON.parse(String(write?.[1].body))).toEqual({ name: 'Table', scope: 'personal', builtin: 'table' })
})

it('saves a favorite from Filters only for the current tab while retaining global favorites', async () => {
  const local = { ...shared, smartFilter: true, filter: { field: 'name', op: 'eq', value: 'First' } }
  const global = { ...local, id: '1c575f49-85c3-493f-9539-f04e01f3cbac', name: 'Everywhere', filter: { ...local.filter, value: 'Second' } }
  const { calls, workspace } = openWithFilterSettings({
    ...data, items: [personal, local, global], preferences: { ...data.preferences, favorites: [global.id] },
  }, { tabs: { [first]: { lines: 'twoLines' } } })
  const mine = await screen.findByRole('tab', { selected: true, name: 'Mine' })
  const tags = () => within(screen.getByRole('group', { name: 'Quick filters' }))
  expect(tags().getByRole('button', { name: 'Everywhere' })).toBeVisible()
  expect(tags().queryByRole('button', { name: 'Team' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Filters' }))
  const form = within(await screen.findByRole('dialog', { name: 'Filter' }))
  const panel = within(form.getByRole('region', { name: 'Smart filters' }))
  await userEvent.click(panel.getByRole('button', { name: 'Team' }))
  await userEvent.click(form.getByRole('button', { name: 'Pin to this tab' }))
  expect(await form.findByRole('button', { name: 'Unpin from this tab' })).toBeVisible()
  await waitFor(() => expect(workspace.personal.values['recordViews.Order']).toEqual({
    tabs: { [first]: { lines: 'twoLines', filterFavorites: [local.id] } },
  }))
  await userEvent.click(form.getByRole('button', { name: 'Close' }))
  expect(tags().getByRole('button', { name: 'Team' })).toBeVisible()
  expect(tags().getByRole('button', { name: 'Everywhere' })).toBeVisible()
  await userEvent.click(tags().getByRole('button', { name: 'Team' }))
  expect(tags().getByRole('button', { name: 'Team', pressed: true })).toBeVisible()
  await userEvent.click(screen.getByRole('tab', { name: 'Table' }))
  expect(tags().queryByRole('button', { name: 'Team' })).toBeNull()
  expect(tags().queryByRole('button', { name: 'Team', pressed: true })).toBeNull()
  expect(tags().getByRole('button', { name: 'Everywhere' })).toBeVisible()
  await userEvent.click(mine)
  expect(tags().getByRole('button', { name: 'Team', pressed: true })).toBeVisible()
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT').map(([url]) => url)).toEqual(['/api/web/workspace/preferences'])
})

it('keeps a smart filter favorite when the favorite tabs are reordered', async () => {
  const id = '1c575f49-85c3-493f-9539-f04e01f3cbac'
  const smart = { ...shared, id, name: 'Quick', smartFilter: true, filter: { field: 'name', op: 'eq', value: 'First' } }
  const views = { ...data, items: [personal, smart, shared], preferences: { ...data.preferences, favorites: [first, id, second] } }
  const { calls, tabs } = await open(views)
  const preferences = { ...data.preferences, favorites: [second, id, first] }
  calls.mockResolvedValueOnce(Response.json({ ...preferences, version: 3 }))
    .mockResolvedValueOnce(Response.json({ ...views, preferences: { ...preferences, version: 3 } }))
  await userEvent.click(tabs.getByRole('tab', { name: 'Mine' }))
  await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}')
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(3))
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual(preferences)
  expect(screen.getByRole('button', { name: 'Quick' })).toBeVisible()
})

it('creates an independent shared smart filter from scratch without changing the open view', async () => {
  const views = { ...data, canCreateShared: true, items: [personal], preferences: { ...data.preferences, favorites: [] } }
  const { calls, tabs } = await open(views)
  await userEvent.click(screen.getByRole('button', { name: 'Filters' }))
  const editor = within(await screen.findByRole('dialog', { name: 'Filter' }))
  const panel = within(editor.getByRole('region', { name: 'Smart filters' }))
  await userEvent.click(panel.getByRole('button', { name: 'New smart filter' }))
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  await userEvent.type(editor.getByRole('textbox', { name: 'Filter name' }), 'New')
  await userEvent.click(editor.getByRole('combobox', { name: 'Visibility' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Shared' }))
  expect(editor.getByRole('button', { name: 'Save filter' })).toBeDisabled()
  await userEvent.type(editor.getByRole('combobox', { name: 'Value' }), 'Studio')
  const body = { name: 'New', scope: 'shared', smartFilter: true, filter: { field: 'name', op: 'eq', value: 'Studio' } }
  const result = { ...body, editable: true, version: 1, id: second }
  calls.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json({ ...views, items: [personal, result] }))
  await userEvent.click(editor.getByRole('button', { name: 'Save filter' }))
  expect(await panel.findByRole('button', { name: 'New' })).toBeVisible()
  expect(panel.getByText('Shared')).toBeVisible()
  expect(calls.mock.calls[1][0]).toBe('/api/web/records/Order/views')
  expect(calls.mock.calls[1][1].method).toBe('POST')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual(body)
  expect(editor.queryByRole('button', { name: /Send a copy/ })).toBeNull()
  expect(editor.getByRole('button', { name: 'Delete filter · New' })).toBeVisible()
  await userEvent.click(editor.getByRole('button', { name: 'Close' }))
  expect(tabs.queryByRole('tab', { name: 'New' })).toBeNull()
  expect(tabs.getByRole('tab', { selected: true })).toHaveAccessibleName('Mine')
})

it('retains the manual draft while editing and deleting an active smart filter at its saved version', async () => {
  const filter = { field: 'name', op: 'eq', value: 'Studio' }
  const smart = { ...shared, editable: true, scope: 'personal', smartFilter: true, filter }
  const views = { ...data, items: [personal, smart] }
  const { calls } = await open(views)
  await userEvent.click(screen.getByRole('button', { name: 'Team' }))
  await userEvent.click(screen.getByRole('button', { name: 'Filters', description: 'Filter applied' }))
  const editor = within(await screen.findByRole('dialog', { name: 'Filter' }))
  const panel = within(editor.getByRole('region', { name: 'Smart filters' }))
  expect(panel.getByText('Mine')).toBeVisible()
  await userEvent.click(editor.getByRole('button', { name: 'Condition' }))
  await userEvent.type(editor.getByRole('combobox', { name: 'Value' }), 'Draft')
  await userEvent.click(panel.getByRole('button', { name: 'Team' }))
  expect(editor.getByRole('combobox', { name: 'Value' })).toHaveValue('Studio')
  expect(editor.getByRole('button', { name: 'Send a copy · Team' })).toBeVisible()
  expect(editor.queryByRole('switch', { name: 'Add to current filters' })).toBeNull()
  await userEvent.type(editor.getByRole('textbox', { name: 'Filter name' }), ' two')
  const result = { ...smart, name: 'Team two', version: 3 }
  calls.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json({ ...views, items: [personal, result] }))
  await userEvent.click(editor.getByRole('button', { name: 'Save filter' }))
  expect(await panel.findByRole('button', { name: 'Team two' })).toBeVisible()
  expect(calls.mock.calls[1][0]).toBe('/api/web/records/Order/views/' + second)
  expect(calls.mock.calls[1][1].method).toBe('PUT')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    name: 'Team two', scope: 'personal', smartFilter: true, version: 2, filter,
  })
  await userEvent.click(panel.getByRole('button', { name: 'Current filter' }))
  expect(editor.getByRole('combobox', { name: 'Value' })).toHaveValue('Draft')
  expect(editor.getByRole('button', { name: 'Team two', pressed: true })).toBeVisible()
  await userEvent.click(panel.getByRole('button', { name: 'Team two' }))
  await userEvent.click(editor.getByRole('button', { name: 'Delete filter · Team two' }))
  calls.mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ ...data, items: [personal], preferences: { ...data.preferences, version: 3, favorites: [] } }))
  const confirmation = within(await screen.findByRole('alertdialog', { name: 'Delete filter' }))
  await userEvent.click(confirmation.getByRole('button', { name: 'Delete filter' }))
  await waitFor(() => expect(panel.queryByRole('button', { name: 'Team two' })).toBeNull())
  expect(calls.mock.calls[3][0]).toBe('/api/web/records/Order/views/' + second + '?version=3')
  expect(calls.mock.calls[3][1].method).toBe('DELETE')
  expect(editor.getByRole('combobox', { name: 'Value' })).toHaveValue('Draft')
  expect(editor.queryByRole('button', { name: 'Team two', pressed: true })).toBeNull()
  await userEvent.click(editor.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('group', { name: 'Quick filters' })).toBeNull()
})

it('groups commands, shows a single leading icon and renames a saved view without applying draft filters', async () => {
  const filter = { field: 'name', op: 'eq', value: 'First' }
  const columns = [{ field: 'name', width: 246 }]
  const sort = [{ field: 'name', desc: true }]
  const source = { ...personal, columns, sort, filter }
  const legacy = { ...shared, smartFilter: false, filter: { ...filter, value: 'Second' } }
  const { calls, tabs } = await open({ ...data, items: [source, legacy] })
  expect(tabs.getByRole('tab', { name: 'Team' }).querySelectorAll('svg')).toHaveLength(1)
  await userEvent.click(screen.getByRole('button', { name: 'Team' }))
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  const commands = await screen.findAllByRole('menuitem')
  expect(commands[0]).toHaveAccessibleName('Add')
  expect(commands[0]).toHaveAttribute('aria-haspopup', 'menu')
  expect(commands[1]).toHaveAccessibleName('Rename')
  expect(within(screen.getByRole('menu')).getAllByRole('separator').length).toBeGreaterThan(2)
  await userEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
  const editor = await tabs.findByRole('textbox', { name: 'View name' })
  expect(screen.queryByRole('dialog')).toBeNull()
  await waitFor(() => expect(editor).toHaveFocus())
  const updated = { ...source, name: 'Named', version: 2 }
  calls.mockResolvedValueOnce(Response.json(updated)).mockResolvedValueOnce(Response.json({ ...data, items: [updated, legacy] }))
  await userEvent.clear(editor)
  await userEvent.keyboard('{Enter}')
  expect(editor).toHaveFocus()
  expect(calls).toHaveBeenCalledTimes(1)
  await userEvent.keyboard('Named{Enter}')
  await screen.findByRole('tab', { name: 'Named', selected: true })
  expect(screen.getByRole('button', { name: 'Team', pressed: true })).toBeVisible()
  const [url, init] = calls.mock.calls[1]
  expect(url).toBe('/api/web/records/Order/views/' + personal.id)
  expect(init.method).toBe('PUT')
  expect(JSON.parse(String(init.body))).toEqual({ name: 'Named', scope: 'personal', version: 1, filter, columns, sort })
})

it('changes the scope of one tab at its displayed version without capturing a temporary search', async () => {
  const mine = { ...personal, filter: { field: 'name', op: 'eq', value: 'Open' }, sort: [{ field: 'name' }] }
  const current = { ...data, canCreateShared: true, items: [mine] }
  const { calls, tabs } = await open(current)
  await userEvent.click(screen.getByRole('button', { name: 'Search' }))
  await userEvent.type(await screen.findByRole('textbox', { name: 'Search' }), 'temporary')
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  const toggle = await screen.findByRole('menuitemcheckbox', { name: 'Shared', checked: false })
  for (const name of ['Save view', 'Update view', 'Reset', 'Set for everyone']) {
    expect(screen.queryByRole('menuitem', { name })).toBeNull()
  }
  const next = { ...mine, scope: 'shared', version: 2, display: { mode: 'table' } }
  calls.mockResolvedValueOnce(Response.json(next)).mockResolvedValueOnce(Response.json({ ...current, items: [next] }))
  await userEvent.click(toggle)
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(3))
  expect(calls.mock.calls[1][0]).toBe('/api/web/records/Order/views/' + mine.id)
  expect(calls.mock.calls[1][1].method).toBe('PUT')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    name: mine.name, scope: 'shared', version: 1, sort: mine.sort, filter: mine.filter, display: next.display,
  })
  expect(tabs.getAllByRole('tab').map(tab => tab.getAttribute('aria-label'))).toEqual(['Table', 'Mine'])
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  expect(await screen.findByRole('menuitemcheckbox', { name: 'Shared', checked: true })).toBeVisible()
  expect(screen.getByRole('menuitem', { name: 'List' })).toBeVisible()
})

it('keeps failed shared settings for correction and saves the corrected display against the stored version', async () => {
  live()
  const team = { ...shared, editable: true, display: { mode: 'list', layout: 'twoLines' } }
  const current = { ...data, canCreateShared: true, items: [team], preferences: { ...data.preferences, defaultId: team.id } }
  const { calls } = await open(current, { ...schema, fields: { name: field, parent } })
  const apply = async (key: string) => {
    await option('Configure')
    const dialog = within(await screen.findByRole('dialog', { name: 'Configure' }))
    await userEvent.click(dialog.getByRole('combobox', { name: 'Parent field' }))
    await userEvent.click(await screen.findByRole('option', { name: key }))
    await userEvent.click(dialog.getByRole('button', { name: 'Apply' }))
  }
  calls.mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }))
  await apply('parent')
  expect(await screen.findByText(/display changes have not been saved/)).toBeVisible()
  const next = { ...team, version: 3 }
  calls.mockResolvedValueOnce(Response.json(next))
  await apply('Flat list')
  await waitFor(() => expect(screen.queryByText(/display changes have not been saved/)).toBeNull())
  expect(calls.mock.calls[2][0]).toBe('/api/web/records/Order/views/' + team.id)
  expect(JSON.parse(String(calls.mock.calls[2][1].body))).toEqual({
    name: team.name, scope: 'shared', version: team.version, display: { ...team.display, parentField: null },
  })
})

it('lets the owner correct a rejected tab name without losing the entered text', async () => {
  const { calls } = await open()
  calls.mockResolvedValueOnce(Response.json({ error: 'invalid_record' }, { status: 400 }))
  await option('Rename')
  await userEvent.keyboard('Rejected{Enter}')
  await screen.findByRole('alert')
  await option('Rename')
  const editor = await screen.findByRole('textbox', { name: 'View name' })
  expect(editor).toHaveValue('Rejected')
  const updated = { ...personal, name: 'Corrected', version: 2 }
  calls.mockResolvedValueOnce(Response.json(updated)).mockResolvedValueOnce(Response.json({ ...data, items: [updated] }))
  await userEvent.clear(editor)
  await userEvent.keyboard('Corrected{Enter}')
  await screen.findByRole('tab', { name: 'Corrected', selected: true })
})

it('autosaves a changed sort on a shared tab without publishing a quick filter', async () => {
  const team = { ...shared, editable: true, display: { mode: 'table' } }
  const quick = { ...personal, smartFilter: true, filter: { field: 'name', op: 'eq', value: 'First' } }
  const { calls } = await open({ ...data, canCreateShared: true, items: [team, quick],
    preferences: { ...data.preferences, favorites: [first], defaultId: team.id } })
  await userEvent.click(screen.getByRole('button', { name: 'Mine' }))
  await option('Sort order')
  const dialog = within(await screen.findByRole('dialog', { name: 'Sort order' }))
  await userEvent.click(dialog.getByRole('button', { name: 'Add field' }))
  const sort = [{ field: 'name' }]
  calls.mockResolvedValueOnce(Response.json({ ...team, version: 3, sort }))
  await userEvent.click(dialog.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2))
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    name: team.name, scope: 'shared', version: 2, sort, display: team.display,
  })
})

it('allows a personal name on an automatic tab and lists a configured calendar for quick creation', async () => {
  const { calls } = await open({ ...data, items: [] }, { ...schema, fields: { name: field, starts },
    views: { scheduleStartField: 'starts' } })
  await option('Rename')
  const input = screen.getByRole('textbox', { name: 'View name' })
  await userEvent.clear(input)
  await userEvent.keyboard('Ignored{Escape}')
  expect(screen.getByRole('tab', { name: 'Table', selected: true })).toHaveFocus()
  await option('Rename')
  await userEvent.clear(screen.getByRole('textbox', { name: 'View name' }))
  await userEvent.keyboard(' Table A {Tab}')
  await screen.findByRole('tab', { name: 'Table A', selected: true })
  expect(calls).toHaveBeenCalledTimes(1)
  await option('Add')
  expect(await screen.findByRole('menuitem', { name: 'Calendar' })).toBeVisible()
})

it('offers a manual board by any eligible field without a pipeline, and no calendar just because a date exists', async () => {
  live()
  const { calls, tabs } = await open({ ...data, items: [] }, { ...schema, views: { kanbanEnabled: false },
    fields: { name: field, starts, stage, priority: { ...stage, settings: { options: ['low', 'high'], allowCustomOptions: true },
      attributes: [{ ...stage.attributes[0], key: 'priority' }] } } })
  expect(tabs.getAllByRole('tab').map(tab => tab.getAttribute('aria-label'))).toEqual(['Table'])
  await option('Add')
  expect(await screen.findByRole('menuitem', { name: 'Kanban' })).toBeVisible()
  expect(screen.queryByRole('menuitem', { name: 'Calendar' })).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Kanban' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Create a Kanban board' }))
  expect(dialog.getByRole('button', { name: 'Add' })).toBeDisabled()
  await userEvent.click(dialog.getByRole('combobox', { name: 'Group by' }))
  await userEvent.click(await screen.findByRole('option', { name: 'priority' }))
  expect(dialog.getByRole('combobox', { name: 'Group by' })).toHaveTextContent('priority')
  expect(calls).toHaveBeenCalledTimes(1)
  await userEvent.clear(dialog.getByRole('textbox'))
  await userEvent.type(dialog.getByRole('textbox'), 'Urgency')
  const created = { ...personal, name: 'Urgency' }
  calls.mockResolvedValueOnce(Response.json(created)).mockResolvedValueOnce(Response.json({ ...data, items: [created] }))
    .mockResolvedValueOnce(boardPage(3))
  await userEvent.click(dialog.getByRole('button', { name: 'Add' }))
  await screen.findByRole('tab', { name: 'Urgency', selected: true })
  await screen.findByRole('region', { name: 'Kanban' })
  expect(JSON.parse(String(calls.mock.calls[3][1].body))).toMatchObject({
    groupBy: 'priority', columns: [{ value: 'low' }, { value: 'high' }, { value: null }],
  })
})

it('creates independent list tabs, reopens the last one on reload and recovers the default when it vanishes', async () => {
  live()
  const subject = 'view-creator'
  const storageKey = 'records.Order.view'
  const snapshot: WorkspaceSnapshot = { workspace: { formatVersion: 1, revision: 1, values: {} },
    personal: { revision: 0, values: {} }, canManage: false }
  const catalog = { ...data, items: [shared], preferences: { ...data.preferences, defaultId: second } }
  const ids = [first, '5dfc2886-e10a-465b-8a4c-e6e302701057']
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/actions')) return Response.json({ items: [] })
    if (url.endsWith('/workspace/preferences')) {
      snapshot.personal = { revision: snapshot.personal.revision + 1, values: JSON.parse(String(init.body)).values }
      return Response.json(snapshot)
    }
    if (url.endsWith('/workspace')) return Response.json(snapshot)
    if (init.method === 'POST') {
      const item = { ...personal, id: ids[catalog.items.length - 1], ...JSON.parse(String(init.body)) }
      catalog.items.push(item)
      return Response.json(item)
    }
    return Response.json(catalog)
  })
  function List() {
    const preferences = useWorkspacePreferences(subject, 'session')
    return <RecordList dark={false} schema={schema} item={{ object: schema.object, navigation: true, actions: ['read'] }}
      csrfToken="session" open={vi.fn()} refresh={vi.fn()} preferences={preferences} />
  }
  const mount = () => render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <WorkspaceStorageContext.Provider value={workspaceStorage(subject)}><List /></WorkspaceStorageContext.Provider>
  </QueryClientProvider></I18nProvider>)
  const firstVisit = mount()
  await screen.findByRole('tab', { selected: true, name: 'Team' })
  for (const name of ['List', 'List 2']) {
    await option('Add')
    await userEvent.click(await screen.findByRole('menuitem', { name: 'List' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await screen.findByRole('tab', { selected: true, name })
  }
  await waitFor(() => expect(snapshot.personal.values['recordViews.Order']).toEqual({ tabs: {
    [ids[0]]: { mode: 'list' }, [ids[1]]: { mode: 'list' },
  } }))
  firstVisit.unmount()
  const reload = mount()
  await screen.findByRole('tab', { selected: true, name: 'List 2' })
  reload.unmount()
  catalog.items.pop()
  mount()
  await screen.findByRole('tab', { selected: true, name: 'Team' })
  workspaceStorage(subject).write(storageKey, undefined)
})

it('does not offer writes when the saved view API is in read-only mode', async () => {
  await open({ ...data, canCreatePersonal: false, items: [shared],
    preferences: { ...data.preferences, defaultId: second } })
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await screen.findByRole('menuitem', { name: 'Visible fields' })
  for (const name of ['Add', 'Rename', 'Configure', 'View filter', 'Clear default', 'Save view', 'Delete view', 'Remove from favorite views']) {
    expect(screen.queryByRole('menuitem', { name })).toBeNull()
  }
})

it('keeps the active view and reloads preference versions when the default is cleared', async () => {
  const { tabs, calls } = await open()
  calls.mockResolvedValueOnce(Response.json({ version: 3, favorites: [second] }))
    .mockResolvedValueOnce(Response.json({ ...data, preferences: { version: 3, favorites: [second] } }))
  await option('Clear default')
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await screen.findByRole('menuitem', { name: 'Set as default' })
  expect(tabs.getByRole('tab', { selected: true })).toHaveAccessibleName('Mine')
  expect(calls).toHaveBeenCalledTimes(3)
})

async function option(name: string) {
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await userEvent.click(await screen.findByRole('menuitem', { name }))
}

async function visibleFields() {
  await option('Visible fields')
  const picker = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  expect(picker.queryByRole('menuitem', { name: 'Column settings' })).toBeNull()
  return picker
}

async function visibleOrder() {
  const picker = await visibleFields()
  return picker.getAllByRole('button', { pressed: true }).map(node => node.textContent)
}

function columnPreferences(delayed = false) {
  let resume!: () => void
  const delay = new Promise<void>(resolve => { resume = resolve })
  const model = { ...schema, titleField: 'name', fields: { code: field, name: field, extra: field } }
  const table = { columns: [{ field: 'code', width: 290 }, { field: 'retired' }], totals: { extra: 'count' } }
  const workspace = { formatVersion: 1, revision: 3, values: { 'recordViews.Order': { tabs: { table } } } }
  const other = { order: ['table', 'list'], tabs: { list: { layout: 'singleLine' }, table: { lines: 'twoLines' } } }
  const people: Record<string, WorkspaceSnapshot['personal']> = {
    admin: { revision: 9, values: { 'recordViews.Order': other, taskDayStart: '09:00' } },
    reader: { revision: 2, values: { 'recordViews.Order': { tabs: { table: { columns: [{ field: 'code', width: 190 }] } } } } },
  }
  let user = 'admin'
  const snapshot = () => ({ workspace, personal: people[user], canManage: user === 'admin' })
  const saved = { ...data, preferences: { version: 1, favorites: [] }, items: [
    { ...shared, columns: [{ field: 'code', width: 230, pinned: 'right' }], filter: { field: 'code', op: 'eq', value: 'private' } },
    { ...personal, columns: [{ field: 'extra' }] },
  ] }
  const write = vi.fn(async (url: string, init: RequestInit) => {
    if (delayed) await delay
    const body = JSON.parse(String(init.body))
    if (url === '/api/web/admin/workspace') {
      expect(user).toBe('admin')
      expect(body).toMatchObject({ formatVersion: 1, revision: workspace.revision })
      workspace.revision++
      workspace.values = body.values
    } else {
      expect(url).toBe('/api/web/workspace/preferences')
      if (body.workspaceRevision !== workspace.revision || body.revision !== people[user].revision) {
        return Response.json({ error: 'workspace_conflict' }, { status: 409 })
      }
      people[user] = { revision: body.revision + 1, values: body.values }
    }
    return Response.json(snapshot())
  })
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => init.method === 'PUT' ? write(url, init) :
    Response.json(url.endsWith('/workspace') ? snapshot() : url.endsWith('/actions') ? { items: [] } : saved))
  function List() {
    const preferences = useWorkspacePreferences(user, 'session')
    return <RecordList dark={false} schema={model} item={{ object: model.object, navigation: true, actions: ['read'] }}
      csrfToken="session" open={vi.fn()} refresh={vi.fn()} preferences={preferences} admin={user === 'admin'} />
  }
  function mount(subject = 'admin') {
    user = subject
    return render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
      <List />
    </QueryClientProvider></I18nProvider>)
  }
  return { mount, workspace, people, write, other, table, resume }
}

it('shares column visibility and keeps separate orders and widths after revisiting an imported table', async () => {
  const { mount, workspace, people, write, other, table } = columnPreferences()
  const adminSettings = { ...other, columnLayouts: { table: [
    { field: 'code', width: 290 }, { field: 'name', width: 310 }, { field: 'extra', width: 270 },
  ] } }
  const readerSettings = { columnLayouts: { table: [
    { field: 'name', width: 420 }, { field: 'extra', width: 150 }, { field: 'code', width: 190 },
  ] } }
  people.admin.values['recordViews.Order'] = adminSettings
  people.reader.values['recordViews.Order'] = readerSettings
  const firstVisit = mount()
  await screen.findByRole('tab', { name: 'Table', selected: true })
  const picker = await visibleFields()
  expect(picker.queryByRole('button', { name: 'retired' })).toBeNull()
  await userEvent.click(picker.getByRole('button', { name: 'extra', pressed: false }))
  await waitFor(() => expect(write).toHaveBeenCalledOnce())
  expect(workspace.values['recordViews.Order']).toEqual({ tabs: { table: { ...table, visibleFields: ['name', 'code', 'extra'] } } })
  expect(people.admin.values).toEqual({ taskDayStart: '09:00', 'recordViews.Order': adminSettings })
  firstVisit.unmount()

  const reader = mount('reader')
  await screen.findByRole('tab', { name: 'Table', selected: true })
  const assigned = (await visibleFields()).getAllByRole('button', { pressed: true })
  expect(assigned.map(node => node.textContent)).toEqual(['name', 'extra', 'code'])
  for (const button of assigned) expect(button).toBeDisabled()
  expect(people.reader.values['recordViews.Order']).toEqual(readerSettings)
  expect(workspace.revision).toBe(4)
  reader.unmount()

  mount()
  await screen.findByRole('tab', { name: 'Table', selected: true })
  expect(await visibleOrder()).toEqual(['code', 'name', 'extra'])
  expect(write).toHaveBeenCalledOnce()
})

it('finishes saving shared visibility when leaving the table before the administrator save responds', async () => {
  const { mount, workspace, people, write, table, resume } = columnPreferences(true)
  const firstVisit = mount()
  await screen.findByRole('tab', { name: 'Table', selected: true })
  const picker = await visibleFields()
  await userEvent.click(picker.getByRole('button', { name: 'name', pressed: true }))
  await waitFor(() => expect(write).toHaveBeenCalledOnce())
  firstVisit.unmount()
  resume()
  await waitFor(() => expect(workspace.revision).toBe(4))
  expect(workspace.values['recordViews.Order']).toEqual({ tabs: { table: { ...table, visibleFields: ['code'] } } })
  expect(people.admin.revision).toBe(9)
  mount('reader')
  await screen.findByRole('tab', { name: 'Table', selected: true })
  const fields = await visibleFields()
  expect(fields.queryByRole('button', { name: 'name' })).toBeNull()
  expect(fields.getByRole('button', { name: 'code', pressed: true })).toBeDisabled()
  expect(fields.queryByRole('button', { name: 'extra' })).toBeNull()
})

it('keeps the fields for each aggregate task board separate from its list, named boards and shared defaults', async () => {
  const { people } = columnPreferences()
  const stored = {
    board: { extra: ['priority'] }, [first]: { layout: 'singleLine' }, [second]: { extra: ['take'] },
    'task:inbox': { layout: 'twoLines' }, 'task:crm-Deal': { layout: 'singleLine' },
  }
  people.admin.values['recordViews.Task'] = { tabs: stored }
  function visit() {
    const client = new QueryClient()
    return renderHook(() => useViewSettings('Task', useWorkspacePreferences('admin', 'session')), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    })
  }
  const current = visit()
  await waitFor(() => expect(current.result.current.tabs).toEqual(stored))
  const fields: Record<string, string> = { [first]: 'brief', 'crm-Deal': 'price', inbox: 'reference' }
  for (const [scope, field] of Object.entries(fields)) {
    act(() => current.result.current.update(taskBoardViewKey(scope), { extra: [field] }))
    await waitFor(() => expect(current.result.current.busy).toBe(false))
    expect(current.result.current.failure).toBeFalsy()
  }
  act(() => current.result.current.update('task:assignee:' + first, { extra: ['assignee'] }))
  await waitFor(() => expect(current.result.current.busy).toBe(false))
  expect(current.result.current.failure).toBeFalsy()
  act(() => current.result.current.update('task:week:' + first, { extra: ['deadline'] }))
  await waitFor(() => expect(current.result.current.busy).toBe(false))
  expect(current.result.current.failure).toBeFalsy()
  const filters = ['all', 'mine', 'unassigned', 'today', 'week', 'overdue']
  for (const scope of filters) {
    act(() => current.result.current.update(taskBoardViewKey(scope), { groupBy: 'assignee' }))
    await waitFor(() => expect(current.result.current.busy).toBe(false))
    expect(current.result.current.failure).toBeFalsy()
  }
  current.unmount()
  const next = visit()
  await waitFor(() => expect(next.result.current.tabs).toEqual({
    ...stored, ['task:boards:' + first]: { extra: ['brief'] }, 'task:boards:crm-Deal': { extra: ['price'] },
    'task:boards:inbox': { extra: ['reference'] }, ['task:assignee:' + first]: { extra: ['assignee'] },
    ['task:week:' + first]: { extra: ['deadline'] },
    ...Object.fromEntries(filters.map(scope => ['task:boards:' + scope, { groupBy: 'assignee' }])),
  }))
  expect(taskBoardViewKey(first, second)).toBe(second)
  expect(taskBoardViewKey('all')).toBe('task:boards:all')
  expect(publishedViewSettings.safeParse({ tabs: next.result.current.tabs }).success).toBe(false)
})

it('lets a user correct their rejected personal display at the original revision', async () => {
  const { write, people } = columnPreferences()
  const client = new QueryClient()
  const { result } = renderHook(() => useViewSettings('Order', useWorkspacePreferences('admin', 'session')), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await waitFor(() => expect(result.current.defaults?.table).toBeDefined())
  write.mockResolvedValueOnce(Response.json({ error: 'invalid_record' }, { status: 400 }))
  act(() => result.current.rename('table', 'Rejected'))
  await waitFor(() => expect(result.current.failure).toMatchObject({ status: 400 }))
  expect(result.current.names.table).toBe('Rejected')
  act(() => result.current.rename('table', 'Corrected'))
  await waitFor(() => expect(people.admin.values['recordViews.Order']).toMatchObject({ names: { table: 'Corrected' } }))
  expect(result.current.failure).toBeFalsy()
})

it('keeps personal names separate from published appearance and supports restoring the system name', async () => {
  const { people, workspace } = columnPreferences()
  const client = new QueryClient()
  const { result } = renderHook(() => useViewSettings('Order', useWorkspacePreferences('admin', 'session')), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await waitFor(() => expect(result.current.defaults?.table).toBeDefined())
  act(() => result.current.rename('table', '  My orders  '))
  await waitFor(() => expect(result.current.busy).toBe(false))
  const names = { table: 'My orders' }
  expect(result.current.names).toEqual(names)
  expect(people.admin.values['recordViews.Order']).toMatchObject({ names })
  expect(publishedViewSettings.safeParse({ names }).success).toBe(false)
  await act(async () => { await result.current.publish('table', { image: 'none' }) })
  await waitFor(() => expect(result.current.defaults?.table.image).toBe('none'))
  expect(workspace.values['recordViews.Order']).toEqual({ tabs: { table: { image: 'none' } } })
  act(() => result.current.rename('table', undefined))
  await waitFor(() => expect(people.admin.values['recordViews.Order']).not.toHaveProperty('names'))
  expect(result.current.names).toEqual({})
})

it.each([false, true])('drains rapid resizes alongside section preferences after leaving (setting defaults: %s)', async sharedWrite => {
  const { people, write, resume } = columnPreferences(true)
  const client = new QueryClient()
  const { result, unmount } = renderHook(() => {
    const prefs = useWorkspacePreferences('admin', 'session')
    return { views: useViewSettings('Order', prefs), sections: usePersonalDocument('cardSections', cardSections, prefs) }
  }, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
  await waitFor(() => expect(result.current.views.own?.table).toBeDefined())
  const sections = { Order: { version: 1, open: { notes: true } } }
  act(() => {
    if (sharedWrite) void result.current.views.publish('table', { ...result.current.views.defaults?.table, lines: 'twoLines' })
    result.current.views.update('table', {}, [{ field: 'name', width: 300 }])
    result.current.sections.setDraft(sections)
    result.current.views.update('table', {}, [{ field: 'name', width: 310 }])
    result.current.views.update('table', {}, [{ field: 'name', width: 320 }])
  })
  await waitFor(() => expect(write).toHaveBeenCalledOnce())
  unmount()
  resume()
  await waitFor(() => expect(people.admin.revision).toBe(sharedWrite ? 11 : 12))
  expect(people.admin.values).toMatchObject({ cardSections: sections, taskDayStart: '09:00',
    'recordViews.Order': { columnLayouts: { table: [{ field: 'name', width: 320 }] } } })
  expect(write.mock.calls.map(([url]) => url)).toEqual([
    sharedWrite ? '/api/web/admin/workspace' : '/api/web/workspace/preferences',
    '/api/web/workspace/preferences', '/api/web/workspace/preferences',
  ])
})

it.each(['Contact', 'Order'])('uses fresh revisions only for disjoint changes after leaving Order for %s', async object => {
  const { people, write, resume } = columnPreferences(true)
  const client = new QueryClient()
  function visit(name: string) {
    return renderHook(() => useViewSettings(name, useWorkspacePreferences('admin', 'session')), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    })
  }
  const firstVisit = visit('Order')
  await waitFor(() => expect(firstVisit.result.current.defaults?.table).toBeDefined())
  act(() => { void firstVisit.result.current.publish('table', { visibleFields: ['code'] }) })
  await waitFor(() => expect(write).toHaveBeenCalledOnce())
  firstVisit.unmount()
  const next = visit(object)
  const width = [{ field: 'name', width: 320 }]
  act(() => next.result.current.update('table', {}, width))
  resume()
  await waitFor(() => expect(write).toHaveBeenCalledTimes(2))
  const body = JSON.parse(String(write.mock.calls[1][1].body))
  if (object === 'Contact') {
    expect(body.workspaceRevision).toBe(4)
    await waitFor(() => expect(people.admin.values['recordViews.Contact']).toEqual({ columnLayouts: { table: width } }))
  } else {
    expect(body.workspaceRevision).toBe(3)
    await waitFor(() => expect(next.result.current.failure).toMatchObject({ status: 409 }))
    expect(people.admin.revision).toBe(9)
  }
})

it('keeps personal widths and ordering when shared field visibility changes', async () => {
  const { mount, people, workspace, write, other, table } = columnPreferences()
  const settings = { ...other, columnLayouts: {
    [second]: [{ field: 'name', width: 290, pinned: 'left' }, { field: 'code', width: 230, pinned: 'right' }],
  } }
  people.admin.values['recordViews.Order'] = settings
  const firstVisit = mount()
  await userEvent.click(await screen.findByRole('tab', { name: 'Team' }))
  const picker = await visibleFields()
  await userEvent.click(picker.getByRole('button', { name: 'name', pressed: false }))
  await waitFor(() => expect(write).toHaveBeenCalledOnce())
  expect(people.admin.values['recordViews.Order']).toEqual(settings)
  expect(workspace.values['recordViews.Order']).toEqual({ tabs: { table, [second]: { visibleFields: ['name', 'code'] } } })
  firstVisit.unmount()
  mount()
  await userEvent.click(await screen.findByRole('tab', { name: 'Team' }))
  expect(await visibleOrder()).toEqual(['name', 'code'])
  await userEvent.keyboard('{Escape}{Escape}')
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await screen.findByRole('menuitem', { name: 'Visible fields' })
  expect(screen.queryByRole('menuitem', { name: 'Reset' })).toBeNull()
  expect(people.admin.values['recordViews.Order']).toEqual(settings)
})

it('remembers a private tab selection immediately without publishing it', async () => {
  const { mount, people, workspace, write } = columnPreferences()
  const firstVisit = mount('reader')
  await userEvent.click(await screen.findByRole('tab', { name: 'Mine' }))
  const picker = await visibleFields()
  await userEvent.click(picker.getByRole('button', { name: 'name', pressed: false }))
  await waitFor(() => expect(write).toHaveBeenCalledOnce())
  expect(people.reader.values['recordViews.Order']).toMatchObject({ tabs: {
    [first]: { visibleFields: ['name', 'extra'] }, table: { columns: [{ field: 'code', width: 190 }] },
  } })
  expect(workspace.revision).toBe(3)
  firstVisit.unmount()
  mount('reader')
  await userEvent.click(await screen.findByRole('tab', { name: 'Mine' }))
  const fields = await visibleFields()
  expect(fields.getByRole('button', { name: 'name', pressed: true })).toBeVisible()
  expect(fields.getByRole('button', { name: 'code', pressed: false })).toBeVisible()
})

async function delegatedFilter(extra: object) {
  const workspace = { workspace: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { sharedFilters: ['update'] } }
  const item = { ...shared, editable: true, ...extra }
  const saved = { ...data, preferences: { ...data.preferences, defaultId: second }, items: [item] }
  const write = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'DELETE') {
      saved.items = []
      return new Response(null, { status: 204 })
    }
    const updated = { id: init.method === 'POST' ? first : second, editable: true, ...JSON.parse(String(init.body)),
      version: init.method === 'POST' ? 1 : 3 }
    saved.items = init.method === 'POST' ? [item, updated] : [updated]
    return Response.json(updated)
  })
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/workspace') || url.endsWith('/workspace/preferences')) return Response.json(workspace)
    if (url.endsWith('/actions')) return Response.json({ items: [] })
    return init.method === 'GET' ? Response.json(saved) : write(url, init)
  })
  function List() {
    const preferences = useWorkspacePreferences('tester', 'session')
    return <RecordList dark={false} schema={schema} item={{ object: schema.object, navigation: true, actions: ['read'] }}
      csrfToken="session" open={vi.fn()} refresh={vi.fn()} preferences={preferences} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}><List /></QueryClientProvider></I18nProvider>)
  await screen.findByRole('tab', { selected: true, name: 'Team' })
  return write
}

it('does not let a shared filter delegate publish a tab with a predicate, columns and sorting', async () => {
  const filter = { field: 'name', op: 'eq', value: 'First' }
  const write = await delegatedFilter({ filter, columns: [{ field: 'name' }], sort: [{ field: 'name' }] })
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await screen.findByRole('menuitem', { name: 'Visible fields' })
  for (const name of ['Rename', 'Update view', 'Delete view', 'Set for everyone']) expect(screen.queryByRole('menuitem', { name })).toBeNull()
  expect(screen.queryByRole('menuitemcheckbox', { name: 'Shared' })).toBeNull()
  expect(write).not.toHaveBeenCalled()
})

it('selects the preceding favorite only after a successful deletion of the active view', async () => {
  const { calls, tabs } = await open()
  const remove = async () => {
    await option('Delete view')
    await userEvent.click(screen.getByRole('button', { name: 'Delete view' }))
  }
  calls.mockResolvedValueOnce(Response.json({ error: 'conflict' }, { status: 409 }))
  await remove()
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(3))
  expect(tabs.getByRole('tab', { selected: true })).toHaveAccessibleName('Mine')
  calls.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(Response.json({
    ...data, items: [shared], preferences: { version: 3, favorites: [second] },
  }))
  await remove()
  expect(await tabs.findByRole('tab', { selected: true, name: 'Team' })).toBeVisible()
  await waitFor(() => expect(tabs.queryByRole('tab', { name: 'Mine' })).toBeNull())
})

it('lets a delegate update or delete an editable shared filter at the displayed version', async () => {
  const filter = { field: 'name', op: 'eq', value: 'First' }
  const write = await delegatedFilter({ filter })
  await option('Rename')
  await userEvent.keyboard('{End} two{Enter}')
  await screen.findByRole('tab', { selected: true, name: 'Team two' })
  const [url, init] = write.mock.calls[0]
  expect(url).toBe('/api/web/records/Order/views/' + second)
  expect(init.method).toBe('PUT')
  expect(JSON.parse(String(init.body))).toEqual({ name: 'Team two', version: 2, scope: 'shared', filter })
  await option('Delete view')
  await userEvent.click(screen.getByRole('button', { name: 'Delete view' }))
  await waitFor(() => expect(write).toHaveBeenCalledTimes(2))
  expect(write.mock.calls[1][0]).toBe(url + '?version=3')
  expect(write.mock.calls[1][1].method).toBe('DELETE')
})

it('keeps new views personal when the shared filter delegate has no active predicate', async () => {
  await delegatedFilter({})
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await screen.findByRole('menuitem', { name: 'Add' })
  expect(screen.queryByRole('menuitemcheckbox', { name: 'Shared' })).toBeNull()
  expect(screen.queryByRole('menuitem', { name: 'Delete view' })).toBeNull()
})

it('preserves the full shared view editor for administrators', async () => {
  const columns = [{ field: 'name', width: 240 }, { field: 'code', width: 308 }]
  const item = { ...shared, columns, editable: true, filter: { field: 'name', op: 'eq', value: 'First' }, sort: [{ field: 'name' }] }
  const views = { ...data, canCreateShared: true, items: [item], preferences: { ...data.preferences, defaultId: second } }
  const { calls } = await open(views, { ...schema, fields: { name: field, code: field } })
  expect(await visibleOrder()).toEqual(['name', 'code'])
  await userEvent.keyboard('{Escape}{Escape}')
  await option('Rename')
  const updated = { ...item, version: 3, name: 'Team A' }
  calls.mockResolvedValueOnce(Response.json(updated)).mockResolvedValueOnce(Response.json({ ...views, items: [updated] }))
  await userEvent.keyboard('{End} A{Enter}')
  await screen.findByRole('tab', { name: 'Team A', selected: true })
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    name: 'Team A', version: 2, scope: 'shared', columns, sort: item.sort, filter: item.filter,
  })
})

function adminView(manage = true, privateRule = false) {
  const key = 'recordViews.Order'
  const rule = { view: privateRule ? first : second, tone: { palette: 'amber', shade: '400' } }
  const common = { formatVersion: 1, revision: 3, values: { accentColor: 'blue',
    [key]: { tabs: { [second]: { mode: 'table', lines: 'twoLines' }, gallery: { image: 'cover' } } } } }
  const mine = { revision: 9, values: { taskDayStart: '09:00', [key]: { order: [first, second],
    columnLayouts: { [second]: [{ field: 'name', width: 308 }] },
    tabs: { [second]: { columns: [{ field: 'name', width: 210 }], tableColors: { mode: 'rules', rules: [rule] } },
      [first]: { mode: 'list', ...privateRule && { tableColors: { mode: 'rules', rules: [rule] } } } } } } }
  const snapshot = { canManage: manage, workspace: common, personal: mine }
  const saved = { ...data, canCreateShared: true, preferences: { ...data.preferences, defaultId: second },
    items: [shared, personal].map(item => ({ ...item, editable: true, filter: { field: 'name', op: 'eq', value: 'secret criterion' } })) }
  const write = vi.fn(async (_url: string, _init: RequestInit) => Response.json(snapshot))
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => init.method === 'PUT' ? write(url, init) :
    Response.json(url.endsWith('/workspace') ? snapshot : url.endsWith('/actions') ? { items: [] } : saved))
  function List() {
    const preferences = useWorkspacePreferences('tester', 'session')
    return preferences.read.data && <RecordList dark={false} schema={schema} item={{ object: schema.object, navigation: true, actions: ['read'] }}
      csrfToken="session" open={vi.fn()} refresh={vi.fn()} preferences={preferences} admin />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}><List /></QueryClientProvider></I18nProvider>)
  return { write, key, rule, common }
}

it('publishes only the named tab without personal order, column layout or neighboring IDs', async () => {
  const { write } = adminView()
  await userEvent.click(await screen.findByRole('tab', { name: 'Mine' }))
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await userEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Shared', checked: false }))
  await waitFor(() => expect(write).toHaveBeenCalledOnce())
  const [url, init] = write.mock.calls[0]
  expect(url).toBe('/api/web/records/Order/views/' + first)
  expect(JSON.parse(String(init.body))).toEqual({
    name: 'Mine', scope: 'shared', version: 1, filter: { field: 'name', op: 'eq', value: 'secret criterion' },
    display: { mode: 'list' },
  })
})

it('keeps color rules tied to personal filters out of the shared tab', async () => {
  const { write } = adminView(true, true)
  await userEvent.click(await screen.findByRole('tab', { name: 'Mine' }))
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await userEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Shared' }))
  expect(await screen.findByText(/only shared filters/)).toBeVisible()
  expect(write).not.toHaveBeenCalled()
})

it('prioritizes available identity fields and retains the explicit order of a saved view', async () => {
  const connect = live()
  const fields = { createdAt: field, groups: field, name: field, login: field, roles: field,
    email: { ...field, settings: { presentation: { list: false } } } }
  const { tabs } = await open({ ...data, items: [{ ...personal, columns: [{ field: 'groups' }, { field: 'name' }] }, shared] },
    { ...schema, object: 'User', fields })
  await option('Gallery · for me')
  expect(connect().sent[0]).toMatchObject({ object: 'User', query: { fields: ['groups', 'name'] } })
  await userEvent.click(tabs.getByRole('tab', { name: 'Team' }))
  await option('Gallery · for me')
  expect(connect().sent[0]).toMatchObject({ object: 'User', query: { fields: ['name', 'login', 'roles', 'groups', 'createdAt'] } })
})

it('keeps record actions outside the view menu and hides forbidden operations', async () => {
  await open()
  expect(screen.queryByRole('textbox', { name: 'Search' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Columns' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Search' }))
  const search = await screen.findByRole('textbox', { name: 'Search' })
  await userEvent.type(search, 'current')
  await userEvent.tab()
  expect(search).toHaveValue('current')
  expect(screen.getByRole('button', { name: 'Clear search' })).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  expect(await screen.findByRole('menuitem', { name: 'Add' })).toHaveAttribute('aria-disabled', 'true')
  expect(screen.getByRole('menuitem', { name: 'Sort order' })).toBeVisible()
  for (const name of ['Search records', 'Clear search', 'Filters', 'Columns', 'Select records', 'Bulk operations', 'Export', 'Import']) {
    expect(screen.queryByRole('menuitem', { name })).toBeNull()
  }
  await userEvent.keyboard('{Escape}')
  const download = screen.getByRole('button', { name: 'Export' })
  expect(download).toHaveTextContent('Export')
  await userEvent.click(download)
  await screen.findByRole('button', { name: 'Start export' })
  expect(screen.queryByRole('button', { name: 'Import' })).toBeNull()
})

it('replaces only an editable view and retains column settings, hidden fields, sort and unknown conditions', async () => {
  const definition = { scope: 'personal', version: 1, filter: { fx: 'name != ""' }, sort: [{ field: 'name', desc: true }],
    columns: [{ field: 'name', width: 400, pinned: 'left' }, { field: 'extra', width: 200, hidden: true }] }
  const mine = { ...personal, ...definition }
  const { calls } = await open({ ...data, items: [mine] }, { ...schema, fields: { name: field, extra: field } })
  const updated = { ...mine, name: 'Renamed', version: 2 }
  calls.mockResolvedValueOnce(Response.json(updated)).mockResolvedValueOnce(Response.json({ ...data, items: [updated] }))
  await option('Rename')
  await userEvent.clear(screen.getByRole('textbox', { name: 'View name' }))
  await userEvent.keyboard('Renamed{Enter}')
  expect(await screen.findByRole('tab', { name: 'Renamed' })).toHaveAttribute('aria-selected', 'true')
  expect(calls.mock.calls[1][0]).toBe('/api/web/records/Order/views/' + first)
  expect(calls.mock.calls[1][1].method).toBe('PUT')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({ ...definition, name: 'Renamed' })
})

it('retains widths, pins, hidden fields and filters and keeps related fields out of saved view columns', async () => {
  const filter = { op: 'not', args: [{ fx: 'name != ""' }] }
  const hidden = { field: 'extra', width: 220, hidden: true, pinned: 'right' }
  const name = { field: 'name', width: 345, pinned: 'left' }
  const mine = { ...personal, columns: [name, hidden], filter }
  const model = { ...schema, fields: { name: field, extra: field, code: field, parent } }
  const { calls } = await open({ ...data, items: [mine] }, model)
  const picker = await visibleFields()
  expect(picker.getByRole('button', { name: 'name', pressed: true })).toBeDisabled()
  expect(picker.getByRole('button', { name: 'extra', pressed: false })).toBeVisible()
  await userEvent.click(picker.getByRole('button', { name: 'code', pressed: false }))
  await userEvent.click(picker.getByRole('menuitem', { name: 'parent' }))
  const related = within(await screen.findByRole('menu', { name: 'parent' }))
  await userEvent.click(related.getByRole('button', { name: 'name', pressed: false }))
  expect(related.getByRole('button', { name: 'name', pressed: true })).toBeVisible()
  expect(picker.getAllByRole('button', { pressed: true }).map(node => node.textContent)).toEqual(['name', 'code', 'parent.name'])
  await userEvent.keyboard('{Escape}{Escape}{Escape}')
  await option('Rename')
  calls.mockResolvedValueOnce(Response.json({ ...mine, version: 2, name: 'Updated' }))
  await userEvent.clear(screen.getByRole('textbox', { name: 'View name' }))
  await userEvent.keyboard('Updated{Enter}')
  await waitFor(() => expect(calls.mock.calls.length).toBeGreaterThan(1))
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    name: 'Updated', scope: 'personal', version: 1, columns: [name, hidden], filter,
  })
})

it('sends only an independent copy of the stored personal view, with an explicit recipient and version', async () => {
  const { calls } = await open()
  calls.mockResolvedValueOnce(Response.json({ items: [{ id: second, version: 1, values: { name: 'Robin' } }] }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  await option('Send a copy')
  const form = within(await screen.findByRole('dialog', { name: 'Send a copy' }))
  expect(form.getByRole('button', { name: 'Send a copy' })).toBeDisabled()
  await userEvent.click(await form.findByRole('combobox', { name: 'Recipient' }))
  await userEvent.click(await screen.findByRole('option', { name: /Robin/ }))
  await userEvent.click(form.getByRole('button', { name: 'Send a copy' }))
  await form.findByText('Copy sent')
  expect(calls.mock.calls[1][0]).toBe('/api/web/records/User/query')
  expect(calls.mock.calls[2][0]).toBe('/api/web/records/Order/views/' + first + '/share')
  expect(JSON.parse(String(calls.mock.calls[2][1].body))).toEqual({ version: 1, recipientId: second })
})

function live() {
  const connected: Socket[] = []
  class Socket {
    onopen?: () => void
    onmessage?: (message: { data: string }) => void
    frames: { stream: number; csrfToken?: string }[] = []
    get stream() { return this.frames.filter(frame => frame.csrfToken).at(-1)!.stream }
    get sent() { return this.frames.filter(frame => frame.stream === this.stream) }
    close = vi.fn()
    constructor() { connected.push(this) }
    send(text: string) { this.frames.push(JSON.parse(text)) }
    private publish(selection: number, version: number, page: object) {
      const frame = { stream: this.stream, type: selection === 1 && version === 1 ? 'ready' : 'update', selection, cursor: selection + version, page }
      act(() => this.onmessage?.({ data: JSON.stringify(frame) }))
    }
    page(selection: number, title: string, nextCursor = '', version = 1, data?: Partial<Pick<RecordRow, 'avatar' | 'cover' | 'ruleStates' | 'values'>>) {
      const row = { version, id: first, values: { name: title }, ...data }
      this.publish(selection, version, { order: [first], items: [row], total: 2, nextCursor })
    }
    window(selection: number, offset: number, count: number, total: number, version = 1) {
      const items = Array.from({ length: count }, (_, index) => {
        const n = offset + index + 1
        return { version, id: '439d64f1-2432-4453-a3ba-' + String(n).padStart(12, '0'), values: { name: 'Order ' + n } }
      })
      this.publish(selection, version, { order: items.map(item => item.id), items, total, nextCursor: offset + count < total ? 'next' : '' })
    }
  }
  vi.stubGlobal('WebSocket', Socket)
  return () => {
    const socket = connected.at(-1)!
    if (!socket.frames.length) socket.onopen?.()
    return socket
  }
}

it('keeps a confirmed field quiet when the socket batches it with a later change from another writer', async ({ onTestFinished }) => {
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500)
  onTestFinished(() => height.mockRestore())
  const connect = live()
  const object = 'Order'
  const csrfToken = 'session'
  render(<LiveRecordTable object={object} csrfToken={csrfToken} label="Orders" emptyLabel="Empty"
    columns={[{ id: 'name', header: 'Name', accessorFn: row => row.values.name }]}
    viewport={{ height: 500 }} pageSize={50} />)
  const socket = connect()
  socket.page(1, 'Initial')
  const saved = { id: first, version: 2, values: { name: 'Mine' } }
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json(saved)))
  await createRecordPatcher({ id: first, object, csrfToken, version: 1 })(saved.values)
  await act(async () => { socket.page(1, 'Mine', '', 3) })
  expect(screen.getByText('Mine')).not.toHaveAttribute('data-crm-highlight')
  socket.page(1, 'Remote', '', 4)
  expect(screen.getByText('Remote')).toHaveAttribute('data-crm-highlight')
})

it('excludes several local saves from one linked section refresh and detects a different changed member', async () => {
  const row = { id: 'order', version: 1, values: { people: [first, second].map(id => ({ id, canOpen: true })) } }
  function Section({ cursor, other }: { cursor: number; other: number }) {
    const live = { status: 'ready' as const, rows: [row], relationCursors: new Map([['people', cursor]]) }
    const reads = Promise.resolve(new Map([[first, { before: 1, after: cursor }], [second, { before: 1, after: other }]]))
    const highlight = useLiveHighlight(live, 'Order', reads)
    return <section ref={highlight(row, 'people')}>Contacts</section>
  }
  const { rerender } = render(<Section cursor={1} other={1} />)
  async function save(version: number) {
    const values = { name: 'Mine ' + version }
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ id: first, version: version + 1, values })))
    await createRecordPatcher({ id: first, object: 'Person', csrfToken: 'session', version })(values)
  }
  await save(1)
  await save(2)
  await act(async () => rerender(<Section cursor={3} other={1} />))
  expect(screen.getByText('Contacts')).not.toHaveAttribute('data-crm-highlight')
  await save(3)
  await act(async () => rerender(<Section cursor={4} other={2} />))
  expect(screen.getByText('Contacts')).toHaveAttribute('data-crm-highlight')
})

it('distinguishes a task plan confirmation from a conflicting change while a write is pending', async ({ onTestFinished }) => {
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500)
  onTestFinished(() => height.mockRestore())
  const connect = live()
  render(<LiveRecordTable object="Task" csrfToken="session" label="Tasks" emptyLabel="Empty"
    columns={[{ id: 'name', header: 'Name', accessorFn: row => row.values.name }]}
    viewport={{ height: 500 }} pageSize={50} />)
  const socket = connect()
  socket.page(1, 'Initial')
  let respond!: (response: Response) => void
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => { respond = resolve }))
  const apply = (version: number) => taskPlan([{ id: first, version, values: { name: 'Mine' } }], 'session', crypto.randomUUID())
  const ok = apply(1)
  socket.page(1, 'Mine', '', 2)
  expect(screen.getByText('Mine')).not.toHaveAttribute('data-crm-highlight')
  respond(Response.json({ items: [{ id: first, version: 2, values: { name: 'Mine' } }] }))
  await ok
  expect(screen.getByText('Mine')).not.toHaveAttribute('data-crm-highlight')
  const conflict = apply(2)
  socket.page(1, 'Remote', '', 3)
  respond(Response.json({ error: 'conflict' }, { status: 409 }))
  await expect(conflict).rejects.toMatchObject({ status: 409 })
  await waitFor(() => expect(screen.getByText('Remote')).toHaveAttribute('data-crm-highlight'))
})

it('pages the live table at actual response boundaries without changing the displayed count while waiting', async () => {
  const connect = live()
  render(<LiveRecordTable object="Order" csrfToken="session" label="Orders" emptyLabel="Empty"
    columns={[{ id: 'name', header: 'Name', accessorFn: row => row.values.name, sortAttribute: 'name' }]}
    viewport={{ height: 500 }} pageSize={50} />)
  const table = connect()
  expect(table.sent[0]).toMatchObject({ query: { offset: 0, limit: 50, includeTotal: true } })
  table.page(1, 'First', 'next')
  const pager = await screen.findByRole('navigation', { name: 'Страницы записей' })
  const next = within(pager).getByRole('button', { name: 'Следующая страница' })
  expect(pager).toHaveTextContent('Всего записей 2')
  await userEvent.click(next)
  expect(next).toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(next)
  expect(table.sent).toHaveLength(2)
  expect(pager).toHaveTextContent('1–1')
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 1, limit: 49, includeTotal: true } })
  table.page(2, 'Second')
  expect(pager).toHaveTextContent('2–2')
  expect(next).toBeDisabled()
  await userEvent.click(within(pager).getByRole('button', { name: 'Предыдущая страница' }))
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 0 } })
  table.page(3, 'First', 'next')
  expect(pager).toHaveTextContent('1–1')
  expect(next).toBeEnabled()
})

it('jumps to numbered windows, waits for confirmation and keeps short responses inside their page', async () => {
  const connect = live()
  const changed = vi.fn()
  const resize = vi.fn()
  const view = (size: number, search?: string) =>
    <LiveRecordTable object="Order" csrfToken="session" label="Orders" emptyLabel="Empty"
      columns={[{ id: 'name', header: 'Name', accessorFn: row => row.values.name, sortAttribute: 'name' }]}
      viewport={{ height: 500 }} pageSize={size} onPageSizeChange={resize} query={{ search }} onPagesChange={changed} />
  const { rerender } = render(view(50))
  const table = connect()
  table.window(1, 0, 50, 201)
  const nav = await screen.findByRole('navigation', { name: 'Страницы записей' })
  const button = (name: string) => within(nav).getByRole('button', { name })
  const selector = within(nav).getByRole('combobox', { name: 'Записей на странице' })
  const previous = button('Предыдущая страница')
  const next = button('Следующая страница')
  await userEvent.click(button('Страница 5'))
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 200, limit: 50 } })
  expect(changed).toHaveBeenLastCalledWith([0])
  expect(button('Страница 1')).toHaveAttribute('aria-current', 'page')
  expect(button('Страница 5')).toHaveFocus()
  expect(button('Страница 2')).toHaveAttribute('aria-disabled', 'true')
  expect(selector).toBeDisabled()
  expect(next).toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(button('Страница 2'))
  fireEvent.click(next)
  table.window(2, 200, 1, 201)
  expect(table.sent).toHaveLength(2)
  expect(changed).toHaveBeenLastCalledWith([0, 200])
  expect(button('Страница 5')).toHaveAttribute('aria-current', 'page')
  expect(button('Страница 5')).toHaveFocus()
  expect(next).toBeDisabled()
  await userEvent.click(previous)
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 150, limit: 50 } })
  table.window(3, 150, 7, 201)
  expect(nav).toHaveTextContent('151–157')
  await userEvent.click(next)
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 157, limit: 43 } })
  table.window(4, 157, 43, 201)
  expect(button('Страница 4')).toHaveAttribute('aria-current', 'page')
  expect(nav).toHaveTextContent('158–200')
  // Choosing the adjacent number should preserve the last fragment for Back, too.
  await userEvent.click(button('Страница 5'))
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 200, limit: 50 } })
  table.window(5, 200, 1, 201)
  await userEvent.click(previous)
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 157, limit: 43 } })
  table.window(6, 157, 43, 201)
  await userEvent.click(selector)
  await userEvent.click(await screen.findByRole('option', { name: '100' }))
  expect(resize).toHaveBeenCalledWith(100)
  rerender(view(100))
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 0, limit: 100 } })
  expect(selector).toBeDisabled()
  expect(button('Страница 4')).toHaveAttribute('aria-current', 'page')
  expect(nav).toHaveTextContent('158–200')
  table.window(7, 0, 100, 201)
  expect(changed).toHaveBeenLastCalledWith([0])
  expect(button('Страница 1')).toHaveAttribute('aria-current', 'page')
  expect(nav).not.toHaveTextContent('158–200')
  await userEvent.click(button('Страница 3'))
  table.window(8, 200, 1, 201)
  rerender(view(100, 'new'))
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 0, limit: 100, search: 'new' } })
  expect(previous).toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(previous)
  table.window(9, 0, 1, 1)
  expect(changed).toHaveBeenLastCalledWith([0])
  expect(table.sent).toHaveLength(9)
  expect(table.close).not.toHaveBeenCalled()
})

it('returns a vanished restored page to the last surviving page and follows further live deletions', () => {
  const connect = live()
  const changed = vi.fn()
  render(<LiveRecordTable object="Order" csrfToken="session" label="Orders" emptyLabel="Empty"
    columns={[{ id: 'name', header: 'Name', accessorFn: row => row.values.name }]}
    viewport={{ height: 500 }} pageSize={50} initialPages={[0, 200]} onPagesChange={changed} />)
  const table = connect()
  expect(table.sent[0]).toMatchObject({ query: { offset: 200, limit: 50 } })
  table.window(1, 200, 0, 117)
  expect(changed).not.toHaveBeenCalled()
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 100, limit: 50 } })
  table.window(2, 100, 17, 117)
  expect(changed).toHaveBeenLastCalledWith([0, 100])
  table.window(2, 100, 0, 0, 2)
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 0, limit: 50 } })
  table.window(3, 0, 0, 0)
  expect(changed).toHaveBeenLastCalledWith([0])
  expect(screen.getByRole('navigation')).toHaveTextContent('Всего записей 0')
  expect(table.sent).toHaveLength(3)
})

it('keeps the sliding window unnumbered when a short response fits entirely in the viewport', async () => {
  const connect = live()
  render(<LiveRecordTable object="Order" csrfToken="session" label="Orders" emptyLabel="Empty"
    columns={[{ id: 'name', header: 'Name', accessorFn: row => row.values.name }]} viewport={{ height: 300 }} />)
  const table = connect()
  table.window(1, 0, 3, 73)
  const nav = within(screen.getByRole('navigation'))
  expect(nav.queryByRole('combobox')).toBeNull()
  expect(nav.queryByRole('button', { name: 'Страница 1' })).toBeNull()
  await userEvent.click(nav.getByRole('button', { name: 'Следующая страница' }))
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 3, limit: 50 } })
  table.window(2, 3, 50, 73)
  await userEvent.click(nav.getByRole('button', { name: 'Предыдущая страница' }))
  expect(table.sent.at(-1)).toMatchObject({ query: { offset: 0, limit: 50 } })
})

it('blocks both next controls if the following page would exceed the live offset limit', () => {
  const connect = live()
  render(<LiveRecordTable object="Order" csrfToken="session" label="Orders" emptyLabel="Empty"
    columns={[{ id: 'name', header: 'Name', accessorFn: row => row.values.name }]}
    viewport={{ height: 500 }} pageSize={50} initialPages={[0, 2147483600]} />)
  const table = connect()
  table.window(1, 2147483600, 50, 2147483700)
  const nav = within(screen.getByRole('navigation'))
  expect(nav.getByRole('button', { name: 'Страница 42949674' })).toBeDisabled()
  expect(nav.getByRole('button', { name: 'Следующая страница' })).toBeDisabled()
  expect(nav.getByRole('button', { name: 'Предыдущая страница' })).toBeEnabled()
})

it('groups list rows by accessible single choices even without board filters or a visible slot', () => {
  const choice = (key: string) => ({
    ...field, type: 'enum', attributes: [{ ...field.attributes[0], key }],
    settings: { options: [{ key: 'z', label: 'New', active: true }, { key: 'a', label: 'Done', active: false }] },
  })
  const model = { ...schema, fields: {
    name: field, stage: choice('stage'), tags: { ...choice('tags'), multiple: true },
    hidden: { ...choice('hidden'), settings: { ...choice('hidden').settings, presentation: { list: false } } },
    empty: { ...choice('empty'), settings: { options: [] } }, private: { ...choice('private'), settings: {} },
    'person.stage': choice('person.stage'),
  } }
  expect(listGroupFields(model)).toEqual(['stage'])
  expect(listProjection(model, { listGroupBy: 'stage', layout: 'singleLine' })).toEqual(['name', 'stage'])
  expect(listProjection(model, { listGroupBy: 'stage', listFields: { top: ['stage'], bottom: [] } })).toEqual(['name', 'stage'])
  expect(listProjection(model, { listGroupBy: 'hidden' })).toEqual(['name'])
  expect(shareableSettings(model, [], { listGroupBy: 'hidden' })).toBe(false)
  expect(shareableSettings(model, [], { listGroupBy: 'stage' })).toBe(true)
  expect(shareableSettings(model, [], { listGroupBy: null })).toBe(true)
  const group = listGrouping(model, 'stage', 'None', 'Unavailable')!
  const row = (stage: string | null) => ({ id: first, version: 1, values: { stage } })
  const hidden = { ...row('z'), ruleStates: { stage: { visible: false } } }
  expect(group.key(hidden)).toBe(group.key(row(null)))
  expect([row('a'), row(null), row('z'), row('deleted'), hidden].sort(group.compare).map(group.heading))
    .toEqual(['New', 'Done', 'None', 'None', 'Unavailable'])
  expect(listGrouping(model, 'hidden', 'None', 'Unavailable')).toBeUndefined()
})

it('preserves the exact group sum of visible values and drops unavailable or mixed currency totals', () => {
  const amount = { ...field, type: 'currency', settings: { currency: 'EUR' }, attributes: [
    { ...field.attributes[0], kind: 'decimal', key: 'amountValue' },
    { ...field.attributes[0], key: 'amountCurrency', role: 'currency' },
  ] }
  const stage = { ...field, type: 'enum', settings: { options: ['open'] }, attributes: [{ ...field.attributes[0], key: 'stage' }] }
  const model = { ...schema, fields: { name: field, stage, amount } }
  const view = { listGroupBy: 'stage', listGroupSum: 'amount' }
  expect(publishedViewSettings.parse({ tabs: { list: view } })).toEqual({ tabs: { list: view } })
  expect(shareableSettings(model, [], view)).toBe(true)
  expect(listProjection(model, view)).toEqual(['name', 'stage', 'amount'])
  expect(listProjection(model, { ...view, listGroupBy: null })).toEqual(['name'])
  const sum = listGrouping(model, 'stage', 'None', 'Unavailable', { field: 'amount', locale: 'en' })!.summary!
  const large = { id: first, version: 1, values: { stage: 'open', amountCurrency: 'EUR', amountValue: '9007199254740993.1' } }
  const refund = { id: second, version: 1, values: { stage: 'open', amountCurrency: 'EUR', amountValue: '-0.11' } }
  expect(sum([large, refund])).toBe('9,007,199,254,740,992.99 EUR')
  expect(sum([refund, { ...large, ruleStates: { amount: { visible: false } } }])).toBe('-0.11 EUR')
  expect(sum([large, { ...refund, values: { ...refund.values, amountCurrency: 'USD' } }])).toBeUndefined()
  for (const settings of [undefined, { currency: 'USD', presentation: { list: false } }]) {
    const restricted = { ...schema, fields: { stage, name: field, amount: { ...amount, settings } } }
    expect(listProjection(restricted, view)).toEqual(['name', 'stage'])
    expect(shareableSettings(restricted, [], view)).toBe(false)
    expect(listGrouping(restricted, 'stage', 'None', 'Unavailable', { field: 'amount', locale: 'en' })!.summary).toBeUndefined()
  }
})

it('keeps legacy detail and badge settings without requesting them in lists', () => {
  const dropdown = (key: string) => ({ ...field, type: 'enum', attributes: [{ ...field.attributes[0], key }] })
  const model = { ...schema, fields: {
    name: field, detail: field, state: dropdown('state'), rank: dropdown('rank'),
    photos: { ...field, type: 'image' }, many: { ...dropdown('many'), multiple: true },
  } }
  const listFields = { top: [], bottom: [], detail: 'detail', badge: 'rank', endBadge: 'state' }
  const view = { listFields }
  expect(publishedViewSettings.parse({ tabs: { list: view } })).toEqual({ tabs: { list: view } })
  expect(listProjection(model, view)).toEqual(['name'])
  expect(shareableSettings(model, [], view)).toBe(true)
  const stale = { listFields: { ...listFields, detail: 'photos', badge: 'many', endBadge: 'detail' } }
  expect(listProjection(model, stale)).toEqual(['name'])
  expect(shareableSettings(model, [], stale)).toBe(false)
  const restricted = { ...model, fields: { name: field, state: dropdown('state') } }
  expect(listProjection(restricted, view)).toEqual(['name'])
  expect(shareableSettings(restricted, [], view)).toBe(false)
})

it('shows only the title and tags regardless of legacy list slots, priority, pipeline or table columns', async () => {
  const phase = { ...field, type: 'enum', attributes: [{ ...field.attributes[0], key: 'phase' }] }
  const hidden = { ...field, settings: { presentation: { list: false } } }
  const tags = { ...hidden, type: 'multi_enum', multiple: true }
  const model = { ...schema, tagField: 'tags', views: { priorityEnabled: true, priorityField: 'priority' },
    fields: { phase, priority: { ...phase, attributes: [{ ...field.attributes[0], key: 'priority' }] }, name: field, tags, hidden, owner: field } }
  expect(listProjection({ ...model, views: { ...model.views, priorityEnabled: false } }, {})).toEqual(['name', 'tags'])
  expect(listProjection(model, {})).toEqual(['name', 'tags'])
  const pipeline = { ...model, pipelines: [{ field: 'phase', key: 'orders', start: 'new', stages: ['new'], label: 'Orders' }] }
  expect(listProjection(pipeline, { layout: 'singleLine', listFields: { top: ['owner'], bottom: ['priority'] } }))
    .toEqual(['name', 'tags'])
  expect(listProjection(pipeline, { listFields: { top: ['hidden', 'phase'], bottom: ['owner'] } }))
    .toEqual(['name', 'tags'])
  expect(shareableSettings(model, [], { listFields: { top: ['owner'], bottom: ['hidden'] } })).toBe(false)
  const connect = live()
  await open({ ...data, items: [{ ...personal, sort: [{ field: 'name' }] }] }, { ...pipeline, fields: { ...pipeline.fields, parent } })
  await option('List · for me')
  const list = connect()
  expect(list.sent[0]).toMatchObject({ query: { fields: ['name', 'tags'] } })
  list.page(1, 'First')
  expect(await screen.findByRole('listitem', { name: 'Move record First' })).toHaveAttribute('tabindex', '0')
  expect(screen.queryByText('Normal')).toBeNull()
  list.page(1, 'First', '', 2, { values: { name: 'First', priority: null } })
  expect(screen.queryByText('Normal')).toBeNull()
  await option('Configure')
  const dialog = within(await screen.findByRole('dialog', { name: 'Configure' }))
  expect(dialog.queryByRole('button', { name: 'Visible fields' })).toBeNull()
  expect(dialog.queryByRole('group', { name: 'Top row' })).toBeNull()
  await userEvent.click(dialog.getByRole('button', { name: 'Apply' }))
  expect(list.sent.at(-1)).toMatchObject({ query: { fields: ['name', 'tags'] } })
})

it('edits tags in a list with the current row grant and sends only the tag keys at the accepted version', async () => {
  const tags = { ...field, type: 'multi_enum', multiple: true, attributes: [{ ...field.attributes[0], key: 'tags' }] }
  const model = { ...schema, tagField: 'tags', fields: { ...schema.fields, tags } }
  const row = { id: first, version: 3, values: { name: 'Order', tags: [] } }
  const client = new QueryClient()
  const i18n = createI18n(['en'])
  const patch = vi.fn()
  const onOpen = vi.fn()
  const items = [{ key: 'red', label: 'Red', color: '#ff0000', active: true }]
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/tags' && init.method === 'GET') return Response.json({ version: 1, items })
    if (url === '/api/web/tags' && init.method === 'POST') {
      const body = JSON.parse(String(init.body))
      expect(body).toEqual({ label: 'Blue', locale: 'en', object: 'Order', id: first })
      items.push({ key: 'blue', label: 'Blue', color: '#0000ff', active: true })
      return Response.json({ key: 'blue', version: 2, items })
    }
    expect(init.method).toBe('PATCH')
    expect(url).toBe('/api/web/records/Order/' + first)
    const body = JSON.parse(String(init.body))
    patch(body)
    return Response.json({ ...row, version: body.version + 1, values: body.values })
  })
  function line(access: 'granted' | 'denied', visible = true) {
    return <I18nProvider i18n={i18n}><QueryClientProvider client={client}>
      <ListLine row={{ ...row, ruleStates: { tags: { visible } } }} dark={false} title="Order" schema={model} layout="twoLines"
        onOpen={onOpen} csrfToken="session" access={access} />
    </QueryClientProvider></I18nProvider>
  }
  const { rerender } = render(line('granted'))
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'Add tag' }))
  await user.keyboard('Red{Enter}')
  await waitFor(() => expect(patch).toHaveBeenLastCalledWith({ version: 3, values: { tags: ['red'] } }))
  expect(screen.getByRole('combobox')).toHaveFocus()
  await user.keyboard('Blue{Enter}')
  await waitFor(() => expect(patch).toHaveBeenLastCalledWith({ version: 4, values: { tags: ['red', 'blue'] } }))
  await user.click(screen.getByRole('button', { name: 'Remove tag Red' }))
  await waitFor(() => expect(patch).toHaveBeenLastCalledWith({ version: 5, values: { tags: ['blue'] } }))
  expect(onOpen).not.toHaveBeenCalled()
  rerender(line('denied'))
  expect(screen.queryByRole('button', { name: /Add tag|Remove tag/ })).toBeNull()
  rerender(line('granted', false))
  expect(screen.queryByRole('group', { name: 'Tags' })).toBeNull()
})

it('requires a visible card image field with an enabled mode before offering a gallery preview', () => {
  const preview = (mode: string, presentation: Record<string, boolean> = {}) => galleryImage({ ...schema, fields: {
    photo: { ...field, type: 'image', settings: { mode, presentation } },
  } })
  expect(galleryImage(schema)).toBeUndefined()
  expect(preview('none')).toBeUndefined()
  expect(preview('avatar', { list: false })).toBeUndefined()
  expect(preview('cover', { compact: false, detail: false })).toBeUndefined()
  expect(preview('avatar', { detail: false })).toEqual({ field: 'photo', mode: 'avatar' })
  expect(preview('cover', { compact: false })).toBeUndefined()
})

const compactPath = '/api/web/records/Order/layouts/compact'
const photo = { ...field, type: 'image', attributes: [{ ...field.attributes[0], key: 'photo', kind: 'json' }] }
const withPhoto = { ...schema, titleField: 'name', fields: { name: field, photo: { ...photo, settings: { mode: 'avatar' } } } }

it('omits legacy list images and does not request the compact layout', async () => {
  const connect = live()
  const { calls } = await open(data, withPhoto)
  await option('List · for me')
  const list = connect()
  expect(list.sent.at(-1)).toMatchObject({ query: { fields: ['name'], includeAvatar: false } })
  list.page(1, 'First')
  await option('Configure')
  const dialog = within(await screen.findByRole('dialog', { name: 'Configure' }))
  expect(dialog.queryByRole('combobox', { name: 'Row image' })).toBeNull()
  expect(calls.mock.calls.map(([path]) => path)).not.toContain(compactPath)
})

it.each(['avatar', 'cover'])('shows only authorized gallery %ss, dropping the projection while hidden', async mode => {
  const connect = live()
  const { calls } = await open(data, { ...schema, fields: { name: field, photo: { ...photo, settings: { mode } } } })
  expect(calls).toHaveBeenCalledOnce()
  calls.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await option('Gallery · for me')
  await waitFor(() => expect(calls.mock.calls[1]?.[0]).toBe(compactPath))
  const gallery = await waitFor(connect)
  const shown = { fields: ['name', 'photo'], includeAvatar: mode === 'avatar', includeCover: mode === 'cover' }
  const variant = { id: second, width: 100, height: 100 }
  const image = mode === 'avatar' ? { avatar: variant } : { cover: variant }
  expect(gallery.sent.at(-1)).toMatchObject({ query: shown })
  gallery.page(1, 'First', '', 1, image)
  const card = await screen.findByRole('article')
  expect(card.querySelector('[data-image-mode]')).toHaveAttribute('data-image-mode', mode)
  expect(card.querySelector('dl')).toBeNull()
  gallery.page(1, 'First', '', 2, { ...image, ruleStates: { photo: { visible: false } } })
  expect(card.querySelector('[data-image-mode]')).toBeNull()
  await option('Hide ' + mode + 's')
  expect(gallery.sent.at(-1)).toMatchObject({ query: { fields: ['name'], includeAvatar: false, includeCover: false } })
  gallery.page(2, 'First', '', 2, image)
  expect((await screen.findByRole('article')).querySelector('[data-image-mode]')).toBeNull()
  await option('Show ' + mode + 's')
  expect(gallery.sent.at(-1)).toMatchObject({ query: shown })
  gallery.page(3, 'First', '', 2)
  expect((await screen.findByRole('article')).querySelector('[data-image-mode]')).toBeNull()
  expect(gallery.close).not.toHaveBeenCalled()
  expect(calls).toHaveBeenCalledTimes(2)
})

it.each(['omitted', 'denied'])('reuses the list socket without requesting a gallery image when the compact placement is %s', async reason => {
  const connect = live()
  const { calls } = await open(data, withPhoto)
  await option('List · for me')
  const socket = connect()
  socket.page(1, 'First')
  let resolve!: (response: Response) => void
  calls.mockReturnValueOnce(new Promise<Response>(ready => { resolve = ready }))
  await option('Gallery · for me')
  expect(calls.mock.calls[1][0]).toBe(compactPath)
  expect(socket.close).not.toHaveBeenCalled()
  expect(socket.sent).toHaveLength(1)
  expect(screen.queryByText('First')).toBeNull()
  const content = describeLayout({ ...withPhoto, fields: { name: field } })
  resolve(reason === 'denied' ? new Response(null, { status: 403 }) : Response.json({
    schema: withPhoto, layout: { revision: schema.revision, version: 1, content, fields: layoutFields(content) },
  }))
  const card = await screen.findByRole('article')
  expect(card).toHaveTextContent('First')
  expect(card.querySelector('[data-image-mode]')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  expect(screen.queryByRole('menuitem', { name: /avatars|covers/ })).toBeNull()
  expect(socket.close).not.toHaveBeenCalled()
  expect(socket.sent).toHaveLength(1)
})

it('drops gallery thumbnails after the side card publishes a layout without its image', async () => {
  const connect = live()
  const { calls, client } = await open(data, withPhoto)
  calls.mockImplementation(async (url, init) => {
    if (url.endsWith('/comments')) return Response.json({ canComment: true, canAttach: true, items: [] })
    if (init.method === 'PUT') return Response.json({ ...JSON.parse(String(init.body)), version: 1 })
    return new Response(null, { status: 404 })
  })
  await option('Gallery · for me')
  const gallery = await waitFor(connect)
  const image = { avatar: { id: second, width: 100, height: 100 } }
  gallery.page(1, 'First', '', 1, image)
  expect((await screen.findByRole('article')).querySelector('[data-image-mode]')).toBeInTheDocument()
  function Editor() {
    const [editing, configure] = useState(false)
    return <CardLayout dark={false} schema={withPhoto} admin csrfToken="session" version={1}
      row={{ object: schema.object, id: first, values: { name: 'First', photo: null } }}
      editing={editing} configure={configure} writable={false} issues={[]} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <FieldSet locale="en" usage="card"><LayoutCommandsProvider><LayoutSettings /><LayoutActions dark={false} /><Editor /></LayoutCommandsProvider></FieldSet>
  </QueryClientProvider></I18nProvider>)
  const click = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))
  await click('Layout settings')
  await click('Main block')
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Visible fields' }))
  await userEvent.click(await screen.findByRole('button', { name: 'photo', pressed: true }))
  await userEvent.keyboard('{Escape}{Escape}')
  expect(gallery.sent).toHaveLength(1)
  await click('Save')
  await waitFor(() => expect(gallery.sent).toHaveLength(2))
  expect(gallery.sent[1]).toMatchObject({ query: { fields: ['name'], includeAvatar: false, includeCover: false } })
  gallery.page(2, 'First', '', 2, image)
  expect((await screen.findByRole('article')).querySelector('[data-image-mode]')).toBeNull()
  expect(gallery.close).not.toHaveBeenCalled()
})

it('continues a live list by cursor while Gallery still uses actual short-page offsets', async () => {
  const connect = live()
  const filter = { field: 'name', op: 'eq', value: 'First' }
  const sort = [{ field: 'name' }]
  const { onOpen, calls } = await open({ ...data, items: [{ ...personal, filter, sort }] }, schema, ['read', 'update'])
  await option('List · for me')
  const list = connect()
  expect(list.sent[0]).toMatchObject({ object: 'Order', query: { fields: ['name'], offset: 0, filter, sort } })
  expect(list.sent[0]).not.toHaveProperty('query.includeTotal')
  list.page(1, 'First', 'next')
  expect(await screen.findByRole('listitem')).toHaveTextContent('First')
  expect(screen.queryByRole('button', { name: 'Next' })).toBeNull()
  calls.mockResolvedValueOnce(Response.json({ items: [{ id: second, version: 1, values: { name: 'Second' } }] }))
  const viewport = document.querySelector('[data-list-scroll]')!
  Object.defineProperty(viewport, 'clientHeight', { value: 320 })
  fireEvent.scroll(viewport)
  fireEvent.scroll(viewport)
  await screen.findByText('Second')
  expect(screen.getByText('First')).toBeVisible()
  expect(calls).toHaveBeenCalledTimes(2)
  expect(calls.mock.calls[1][0]).toBe('/api/web/records/Order/query')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    fields: ['name'], limit: 50, includeAvatar: false, includeCover: false, includeRuleStates: true, cursor: 'next', filter, sort,
  })
  await option('Gallery · for me')
  expect(list.close).not.toHaveBeenCalled()
  expect(list.sent.at(-1)).toMatchObject({ query: { fields: ['name'], includeAvatar: false, includeCover: false, offset: 0, filter, sort } })
  expect(list.sent.at(-1)).not.toHaveProperty('query.includeTotal')
  expect(list.sent).toHaveLength(1)
  await userEvent.click(await screen.findByRole('button', { name: 'Next' }))
  expect(list.sent.at(-1)).toMatchObject({ query: { offset: 1, filter, sort } })
  expect(screen.queryByText('First')).toBeNull()
  list.page(2, 'Second')
  await userEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(list.sent.at(-1)).toMatchObject({ query: { offset: 0 } })
  list.page(3, 'First', 'next')
  const article = await screen.findByRole('article')
  expect(article.querySelector('[data-image-mode]')).toBeNull()
  const card = within(article)
  await userEvent.click(card.getByRole('button', { name: 'First' }))
  expect(onOpen).toHaveBeenCalledWith(first)
  calls.mockResolvedValueOnce(Response.json({ count: 1, token: second }))
  await option('Bulk operations')
  await screen.findByRole('dialog', { name: 'Bulk operations' })
  await waitFor(() => expect(calls.mock.calls[2][0]).toBe('/api/web/records/Order/selections'))
  expect(JSON.parse(String(calls.mock.calls[2][1].body))).toEqual({ filter })
})

it('cancels a pending continuation when Gallery reuses the live first page', async () => {
  const connect = live()
  const { calls } = await open()
  await option('List · for me')
  const socket = connect()
  socket.page(1, 'First', 'pending')
  let finish!: (response: Response) => void
  calls.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const viewport = document.querySelector('[data-list-scroll]')!
  Object.defineProperty(viewport, 'clientHeight', { value: 320 })
  fireEvent.scroll(viewport)
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2))
  const signal = calls.mock.calls[1][1].signal
  expect(signal?.aborted).toBe(false)
  await option('Gallery · for me')
  expect(signal?.aborted).toBe(true)
  finish(Response.json({ items: [{ id: second, version: 1, values: { name: 'Late' } }] }))
  expect(await screen.findByRole('article')).toHaveTextContent('First')
  expect(screen.queryByText('Late')).toBeNull()
  expect(socket.close).not.toHaveBeenCalled()
})

it('rebuilds later list pages from a changed live boundary and drops them on revocation', async () => {
  const connect = live()
  const { calls } = await open()
  await option('List · for me')
  const socket = connect()
  socket.page(1, 'First', 'after-first')
  const third = 'ad3058a5-f919-4724-ba4a-fadc3551cf11'
  const next = { id: second, version: 1, values: { name: 'Second' } }
  const last = { id: third, version: 1, values: { name: 'Third' } }
  calls.mockResolvedValueOnce(Response.json({ items: [next, last] }))
  const viewport = document.querySelector('[data-list-scroll]')!
  Object.defineProperty(viewport, 'clientHeight', { value: 320 })
  fireEvent.scroll(viewport)
  await screen.findByText('Third')
  const frame = (data: object) => act(() => socket.onmessage?.({ data: JSON.stringify({ ...data, stream: socket.stream }) }))
  calls.mockResolvedValueOnce(Response.json({ items: [last] }))
  frame({ type: 'update', cursor: 3, selection: 1,
    page: { items: [next], order: [first, second], nextCursor: 'after-second' } })
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(3))
  expect(JSON.parse(String(calls.mock.calls[2][1].body))).toMatchObject({ cursor: 'after-second' })
  const titles = () => screen.getAllByRole('listitem').map(row => row.textContent)
  expect(titles()).toEqual(['First', 'Second', 'Third'])
  calls.mockResolvedValueOnce(Response.json({ items: [{ ...last, version: 2, values: { name: 'Updated' } }] }))
  frame({ type: 'update', cursor: 4, selection: 1, page: { items: [], nextCursor: 'after-second' } })
  await screen.findByText('Updated')
  expect(titles()).toEqual(['First', 'Second', 'Updated'])
  frame({ type: 'revoked' })
  expect(screen.queryAllByRole('listitem')).toHaveLength(0)
})

it('leaves rows available for a continuation retry but clears them after lost read access', async () => {
  const connect = live()
  const { calls } = await open()
  await option('List · for me')
  const socket = connect()
  socket.page(1, 'First', 'retry-here')
  calls.mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 403 }))
  const viewport = document.querySelector('[data-list-scroll]')!
  Object.defineProperty(viewport, 'clientHeight', { value: 320 })
  fireEvent.scroll(viewport)
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(screen.getByRole('listitem')).toHaveTextContent('First')
  await userEvent.click(retry)
  await waitFor(() => expect(screen.queryByText('First')).toBeNull())
  expect(calls.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init.body)).cursor)).toEqual(['retry-here', 'retry-here'])
})

function listLaunch(withForm = false) {
  const client = new QueryClient()
  const i18n = createI18n(['en'])
  const action = { object: 'Order', key: 'day', label: 'Process day', scope: 'object', placements: ['button'], version: 3,
    parameters: withForm ? { title: { label: 'Job name', kind: 'text', required: true } } : undefined }
  let allowed = true
  const requests: RequestInit[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/actions')) return Response.json({ items: allowed ? [action] : [] })
    if (!url.endsWith('/day/run')) return Response.json(data)
    requests.push(init)
    if (requests.length === 1) throw new TypeError('lost')
    if (requests.length === 2) return Response.json({ error: 'record_forbidden' }, { status: 403 })
    return Response.json({ id: second, version: 3 }, { status: 202 })
  })
  const view = (revision: string, csrfToken = 'session') => <I18nProvider i18n={i18n}><QueryClientProvider client={client}>
    <MemoryRouter>
      <RecordList dark={false} schema={{ ...schema, revision }} catalogRevision={revision}
        item={{ object: 'Order', navigation: true, actions: ['read'] }} csrfToken={csrfToken} open={vi.fn()} refresh={vi.fn()} />
    </MemoryRouter>
  </QueryClientProvider></I18nProvider>
  const list = render(view('original'))
  const launch = async () => userEvent.click(await screen.findByRole('button', { name: 'Process day' }))
  async function publish(create: boolean) {
    allowed = create
    await act(async () => { await client.refetchQueries() })
    list.rerender(view(create ? 'restored' : 'revoked'))
  }
  return { list, view, launch, requests, publish }
}

it('retries a direct list launch after a catalog refresh denies its receipt', async () => {
  const { launch, requests, publish } = listLaunch()
  await launch()
  await screen.findByText(/Launch result unknown/)
  await launch()
  await waitFor(() => expect(requests).toHaveLength(2))
  await publish(false)
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Process day' })).toBeNull())
  await publish(true)
  await launch()
  await screen.findByText('Process started')
  const keys = requests.map(req => new Headers(req.headers).get('Idempotency-Key'))
  expect(keys[0]).toBeTruthy()
  expect(keys).toEqual([keys[0], keys[0], keys[0]])
  expect(requests.map(req => req.body)).toEqual(['{}', '{}', '{}'])
})

it('retains typed input and the pending list launch while create access is suspended', async () => {
  const { launch, requests, publish } = listLaunch(true)
  await launch()
  await userEvent.type(await screen.findByLabelText('Job name'), 'Orders')
  const run = () => userEvent.click(screen.getByRole('button', { name: 'Run' }))
  await run()
  await screen.findByText(/Launch result unknown/)
  await run()
  await waitFor(() => expect(requests).toHaveLength(2))
  await publish(false)
  expect(await screen.findByText('This action is no longer available.')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Run' })).toBeNull()
  await publish(true)
  expect(await screen.findByLabelText('Job name')).toHaveValue('Orders')
  await run()
  await screen.findByText('Process started')
  const keys = requests.map(req => new Headers(req.headers).get('Idempotency-Key'))
  expect(keys[0]).toBeTruthy()
  expect(keys).toEqual([keys[0], keys[0], keys[0]])
  expect(requests.map(req => req.body)).toEqual(Array(3).fill('{"values":{"title":"Orders"}}'))
})

it('never carries an uncertain list launch into a new session', async () => {
  const { list, view, launch, requests } = listLaunch(true)
  await launch()
  await userEvent.type(await screen.findByLabelText('Job name'), 'Private')
  await userEvent.click(screen.getByRole('button', { name: 'Run' }))
  await screen.findByText(/Launch result unknown/)
  list.rerender(view('original', 'other-session'))
  expect(screen.queryByRole('dialog')).toBeNull()
  await launch()
  expect(await screen.findByLabelText('Job name')).toHaveValue('')
  expect(requests).toHaveLength(1)
})

it('launches only a published button for the active object or an explicit selection of rows', async () => {
  const connect = live()
  const base = { object: 'Order', scope: 'object', placements: ['button'], version: 3 }
  const { calls } = await open(data, schema, ['read'], [
    { ...base, key: 'day', label: 'Process day' },
    { ...base, key: 'ship', label: 'Ship orders', scope: 'selection', button: { label: 'Ship now', icon: 'send' } },
    { ...base, key: 'card', label: 'Process order', scope: 'record' },
    { ...base, key: 'hidden', label: 'Private', placements: ['api'] },
    { ...base, key: 'other', label: 'Other', object: 'Invoice' },
  ])
  await option('List · for me')
  const list = connect()
  list.page(1, 'First')
  expect(await screen.findByRole('button', { name: 'Process day' })).toBeVisible()
  for (const name of ['Ship now', 'Process order', 'Private', 'Other']) expect(screen.queryByRole('button', { name })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Select records' }))
  expect(screen.queryByRole('button', { name: 'Process day' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Ship now' })).toBeDisabled()
  await userEvent.click(screen.getByRole('checkbox', { name: 'First' }))
  expect(screen.getByRole('button', { name: 'Process order' })).toBeEnabled()
  calls.mockResolvedValueOnce(Response.json({ id: second, version: 3 }))
  await userEvent.click(screen.getByRole('button', { name: 'Ship now' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Ship now' }))
  expect(dialog.queryByRole('combobox')).toBeNull()
  await dialog.findByText('Process started')
  expect(calls.mock.calls.slice(1).map(([url]) => url)).toEqual(['/api/web/actions/ship/run'])
  for (const [, init] of calls.mock.calls.slice(1)) {
    expect(JSON.parse(String(init.body))).toEqual({ ids: [first] })
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('session')
  }
  expect(new Headers(calls.mock.calls[1][1].headers).get('Idempotency-Key')).toBeTruthy()
})

it('keeps reviewed versions for checked rows through updates and never broadens an empty selection', async () => {
  const connect = live()
  const { calls } = await open(data, schema, ['read', 'update'])
  await option('List · for me')
  const list = connect()
  list.page(1, 'First')
  await userEvent.click(screen.getByRole('button', { name: 'Select records' }))
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  expect(await screen.findByRole('menuitem', { name: 'Bulk operations' })).toHaveAttribute('aria-disabled', 'true')
  await userEvent.keyboard('{Escape}')
  await userEvent.click(screen.getByRole('checkbox', { name: 'First' }))
  list.page(1, 'Edited by another user', '', 2)
  expect(screen.getByRole('checkbox', { name: 'Edited by another user' })).toBeChecked()
  await option('Bulk operations')
  const form = within(await screen.findByRole('dialog', { name: 'Bulk operations' }))
  await userEvent.click(await form.findByRole('combobox', { name: 'Field' }))
  await userEvent.click(await screen.findByRole('option', { name: 'name' }))
  await userEvent.type(form.getByRole('textbox', { name: /name/ }), 'Replacement')
  await userEvent.click(form.getByRole('button', { name: 'Confirm' }))
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2))
  expect(calls.mock.calls[1][0]).toBe('/api/web/records/Order/bulk')
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    mode: 'atomic', action: 'update', items: [{ id: first, version: 1 }], values: { name: 'Replacement' },
  })
})

it('does not request suppressed list fields, including fields in an older saved view', async () => {
  const connect = live()
  const hidden = { ...field, settings: { presentation: { list: false } } }
  await open({ ...data, items: [{ ...personal, columns: [{ field: 'name' }, { field: 'private' }] }] },
    { ...schema, fields: { name: field, private: hidden } })
  await option('Gallery · for me')
  expect(connect().sent[0]).toMatchObject({ query: { fields: ['name'] } })
  await option('Visible fields')
  expect(await screen.findByRole('button', { name: 'name', pressed: true })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'private' })).toBeNull()
  expect(screen.queryByRole('menuitem', { name: 'Column settings' })).toBeNull()
})

it('reorders only visible rows without losing personal positions outside the current window', () => {
  expect(mergeVisibleOrder(['a', 'b', 'c', 'd'], ['d', 'a', 'e'])).toEqual(['d', 'b', 'c', 'a', 'e'])
  expect(mergeVisibleOrder(['a', 'a', 'c'], ['c', 'a'])).toEqual(['c', 'a'])
})

it.each(['selected', 'default'])('blocks a %s filtered tab after a reload if it loses field access', async mode => {
  const storage = workspaceStorage('filtered-views-' + mode)
  let views: object = { ...data, items: [{ ...personal, filter: { field: 'name', op: 'eq', value: 'First' } }],
    preferences: { version: 1, favorites: [], defaultId: mode === 'default' ? personal.id : undefined } }
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/views') ? views : { items: [] }))
  const mount = () => render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <WorkspaceStorageContext value={storage}>
      <RecordList dark={false} schema={schema} item={{ object: schema.object, navigation: true, actions: ['read'] }}
        csrfToken="session" open={vi.fn()} refresh={vi.fn()} />
    </WorkspaceStorageContext>
  </QueryClientProvider></I18nProvider>)
  const firstVisit = mount()
  if (mode === 'selected') await userEvent.click(await screen.findByRole('tab', { name: 'Mine' }))
  expect(await screen.findByRole('button', { name: 'View filter' })).toBeVisible()
  firstVisit.unmount()
  views = { ...data, items: [], preferences: { version: 1, favorites: [] } }
  mount()
  await screen.findByRole('tab', { selected: true, name: 'View unavailable. Select another view.' })
  expect(screen.getByRole('alert')).toHaveTextContent('404')
  expect(screen.getByRole('heading', { name: 'View unavailable. Select another view.' })).toBeVisible()
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.queryByText('First')).toBeNull()
  await userEvent.click(screen.getByRole('tab', { name: 'Table' }))
  expect(await screen.findByRole('tab', { selected: true, name: 'Table' })).toBeVisible()
  storage.write('records.Order.view', undefined)
})

it('waits for legacy workspace filter references when the first workspace read fails', async () => {
  const filter = { field: 'name', op: 'eq', value: 'First' }
  const smart = { ...shared, smartFilter: true, filter }
  openWithFilterSettings({ ...data, items: [smart], preferences: { version: 1, favorites: [] } },
    { tabs: { table: { filterId: second } } }, false, true)
  await screen.findByRole('alert')
  expect(screen.queryByRole('table')).toBeNull()
  await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  await screen.findByRole('button', { name: 'View filter' })
})

it('guards navigation while a view display is pending and after a failed save', async () => {
  const team = { ...shared, editable: true, display: { mode: 'table' } }
  const { calls } = await open({ ...data, canCreateShared: true, items: [team],
    preferences: { ...data.preferences, favorites: [], defaultId: team.id } })
  let finish!: (value: Response) => void
  calls.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
  await option('Sort order')
  const dialog = within(await screen.findByRole('dialog', { name: 'Sort order' }))
  await userEvent.click(dialog.getByRole('button', { name: 'Add field' }))
  await userEvent.click(dialog.getByRole('button', { name: 'Apply' }))
  const guarded = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  expect(guarded()).toBe(true)
  finish(Response.json({ error: 'unavailable' }, { status: 503 }))
  await screen.findByRole('alert')
  expect(guarded()).toBe(true)
})
