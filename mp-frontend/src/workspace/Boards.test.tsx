import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Analytics, Board, canBoard } from './Boards'
import { moveCard } from './board-model'
import { colorPlan } from './record-colors'
import { shareableSettings } from './record-view-settings'
import { PreferencesContext, resolvePreferences } from './preferences'

afterEach(() => vi.unstubAllGlobals())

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
  const fetcher = vi.fn(async (_: string, init: RequestInit) => Response.json(handler(JSON.parse(String(init.body)))))
  vi.stubGlobal('fetch', fetcher)
  const open = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <PreferencesContext.Provider value={{ ...resolvePreferences(), timeZone: 'Asia/Colombo' }}>
      <View {...props} open={open} {...extra} />
    </PreferencesContext.Provider>
  </QueryClientProvider></I18nProvider>)
  return { fetcher, open }
}

it('uses the server totals, opens records and continues one column with unchanged criteria', async () => {
  expect(canBoard(schema)).toBe(true)
  expect(canBoard({ ...schema, fields: { name: schema.fields.name } })).toBe(false)
  const { fetcher, open } = mount(Board, body => JSON.stringify(body).includes('cursor') ?
    { scope, columns: [{ items: [{ ...row, id: '98f585b1-f172-4d4a-8678-5aae34108f96', values: { name: 'Second' } }], total: 25 }] } :
    { scope, columns: [{ items: [row], nextCursor: 'next', total: 25 }, { items: [], total: 0 }, { items: [], total: 0 }] })
  fireEvent.click(await screen.findByRole('button', { name: 'Acme' }))
  expect(open).toHaveBeenCalledWith(id)
  expect(screen.getByText('25')).toBeInTheDocument()
  expect(screen.queryByRole('combobox', { name: 'Group by' })).toBeNull()
  expect(screen.getByRole('region', { name: 'New' })).toHaveStyle({ width: '300px' })
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await screen.findByRole('button', { name: 'Second' })
  expect(screen.getByRole('button', { name: 'Acme' })).toBeInTheDocument()
  const [first, next] = fetcher.mock.calls
  expect(first[0]).toBe('/api/web/presentation/kanban')
  expect(JSON.parse(String(first[1].body))).toMatchObject({ object: 'Deal', groupBy: 'phase', query: criteria })
  expect(JSON.parse(String(next[1].body))).toMatchObject({ columns: [{ value: 'new', cursor: 'next' }], query: criteria })
})

it('applies the personal width and hides move affordances from readers while keeping the view settings available', async () => {
  const { open } = mount(Board, () => ({ scope, columns: [{ items: [row], total: 1 }, { items: [], total: 0 }, { items: [], total: 0 }] }),
    { kanbanWidth: 420, item: { object: schema.object, navigation: true, actions: ['read'] } })
  fireEvent.click(await screen.findByRole('button', { name: 'Acme' }))
  expect(open).toHaveBeenCalledWith(id)
  expect(screen.getByRole('region', { name: 'New' })).toHaveStyle({ width: '420px' })
  expect(screen.queryByRole('group', { name: /Move/ })).toBeNull()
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
  expect(screen.getByRole('region', { name: 'Done' })).toHaveTextContent('Sum · 0 EUR')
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
    { schema: model, decoration, options: { groupBy: 'phase', hidden: ['done', null],
      laneColors: [{ key: 'new', tone: { palette: 'amber', shade: '600' } }] } })
  const card = await screen.findByRole('article')
  expect(card).toHaveTextContent(id)
  expect(card).not.toHaveTextContent('Acme')
  expect(card).not.toHaveTextContent('urgent')
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).query.fields).toEqual(['name', 'phase', 'flag'])
})

it('moves ordinary cards by version and only commits a pipeline transition after permission and preview', async () => {
  const state = { modelRevision: 'v1', version: 3, field: 'phase', stage: 'new', kind: 'start',
    transitions: [{ from: 'new', to: 'done', kind: 'complete' }], history: [] }
  const calls = vi.fn(async (url: string, _: RequestInit) => Response.json(url.endsWith('/pipeline') ? state : row))
  vi.stubGlobal('fetch', calls)
  await moveCard(props, row, 'phase', 'done')
  expect(calls.mock.calls[0][0]).toBe('/api/web/presentation/kanban/move')
  expect(JSON.parse(String(calls.mock.calls[0][1].body))).toEqual({ object: 'Deal', id, version: 3, groupBy: 'phase', value: 'done' })
  const pipeline = { ...props, schema: { ...schema, fields: { ...schema.fields, phase: { ...schema.fields.phase, update: false } } } }
  await expect(moveCard(pipeline, row, 'phase', 'lost')).rejects.toMatchObject({ status: 403 })
  expect(calls).toHaveBeenCalledTimes(2)
  await moveCard(pipeline, row, 'phase', 'done')
  const [get, preview, move] = calls.mock.calls.slice(-3)
  expect(get[0]).toBe('/api/web/records/Deal/' + id + '/pipeline')
  expect(preview[0]).toMatch(/\/transition-preview$/)
  expect(move[0]).toMatch(/\/transition$/)
  expect(move[1].body).toBe(preview[1].body)
  expect(move[1].headers).toHaveProperty('Idempotency-Key')
  expect(preview[1].headers).not.toHaveProperty('Idempotency-Key')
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
  fireEvent.click(screen.getByText('Acme'))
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
