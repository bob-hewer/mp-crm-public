import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { RecordRequestError } from '../records'
import { FieldSet } from '../ui/field-presentation'
import { BookingDialog } from './BookingDialog'
import { Calendar, WorkspaceCalendar } from './Calendar'
import { useViewData } from './useViewData'
import { Planning } from './Planning'
import { resolvePreferences, useWorkspacePreferences, workspaceSnapshot } from './preferences'
import { useCalendarFilters } from './useCalendarFilters'
import { translateSchema } from './schema'
import { workspaceStorage, WorkspaceStorageContext } from './workspace-state'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const taskId = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const props = { dark: false, csrfToken: 'csrf' }
const booking = { ...props, day: new Date(2026, 5, 1),
  resources: [{ id, version: 3, values: { name: 'Room' } }], close: vi.fn() }

function mount(child: ReactNode, locale: 'ru' | 'en' = 'en') {
  return render(<I18nProvider i18n={createI18n([locale])}><QueryClientProvider client={new QueryClient()}>
    <FieldSet locale={locale} usage="admin">{child}</FieldSet>
  </QueryClientProvider></I18nProvider>)
}
afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

it('uses a single valid workspace timing pair even with personal calendar overrides', () => {
  const timing = (calendarTiming: unknown) => resolvePreferences(workspaceSnapshot.parse({
    workspace: { formatVersion: 1, revision: 1, values: { calendarTiming } },
    personal: { revision: 1, values: { calendarTiming: [5, 5] } }, canManage: false,
  })).calendarTiming
  expect(resolvePreferences().calendarTiming).toEqual([15, 30])
  for (const value of [[5, 5], [10, 50], [15, 45], [30, 60], [30, 210], [5, 240]]) {
    expect(timing(value)).toEqual(value)
  }
  for (const value of [[20, 60], [10, 45], [15, 75], [5, 0], [5, 270], [15], '15,30']) {
    expect(timing(value)).toEqual([15, 30])
  }
})

it('inherits the first day from the workspace and keeps explicit legacy task week preferences', () => {
  const snapshot = (values: object) => workspaceSnapshot.parse({
    workspace: { formatVersion: 1, revision: 5, values: { firstDayOfWeek: 'sunday' } },
    personal: { revision: 7, values }, canManage: false,
  })
  expect(resolvePreferences().firstDayOfWeek).toBe('monday')
  expect(resolvePreferences(snapshot({})).firstDayOfWeek).toBe('sunday')
  const crm = { 'crm-Deal': { label: 'Projects' } }
  const calendar = snapshot({ taskNavigation: { weekStart: 'monday', crm } })
  expect(resolvePreferences(calendar).firstDayOfWeek).toBe('monday')
  expect(calendar.personal.values.taskNavigation).toEqual({ weekStart: 'calendar', crm })
  const rolling = snapshot({ taskNavigation: { weekStart: 'today' } })
  expect(resolvePreferences(rolling).firstDayOfWeek).toBe('sunday')
  expect(rolling.personal.values.taskNavigation).toEqual({ weekStart: 'today' })
  expect(resolvePreferences(snapshot({ firstDayOfWeek: 'sunday', taskNavigation: { weekStart: 'monday' } })).firstDayOfWeek).toBe('sunday')
})

it('offers the global booking backlog only with read access to each required object', async () => {
  const objects = ['Booking', 'Occupancy', 'PlanningResource', 'Task', 'TaskBoard']
  for (const denied of [...objects, undefined]) {
    const catalog = objects.map(object => ({ object, navigation: false, actions: object === denied ? [] : ['read'] }))
    const view = mount(<WorkspaceCalendar {...props} catalog={catalog} settings={{}} available={[]}
      open={vi.fn()} update={vi.fn()} failure={null} reload={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Calendar actions' }))
    expect(!!screen.queryByRole('menuitem', { name: 'Arrange events' })).toBe(!denied)
    await userEvent.keyboard('{Escape}')
    view.unmount()
  }
})

it('restores the global calendar week, layout and date without carrying it to another user', async () => {
  const show = (subject: string) => mount(<WorkspaceStorageContext value={workspaceStorage(subject)}>
    <WorkspaceCalendar {...props} catalog={[]} settings={{}} available={[]} open={vi.fn()} update={vi.fn()} failure={null} reload={vi.fn()} />
  </WorkspaceStorageContext>)
  const first = show(id)
  const user = userEvent.setup()
  const period = () => screen.getByRole('combobox', { name: 'Calendar range' })
  const view = () => screen.getByRole('combobox', { name: 'Calendar view' })
  const navigation = within(screen.getByRole('group', { name: 'Calendar' }))
  expect(navigation.getAllByRole('button').map(node => node.getAttribute('aria-label')))
    .toEqual(['Previous month', 'Today', 'Next month'])
  await user.click(view())
  expect(screen.queryByRole('option', { name: 'By hour' })).toBeNull()
  await user.keyboard('{Escape}')
  await user.click(period())
  await user.click(screen.getByRole('option', { name: 'Week' }))
  await user.click(view())
  expect(screen.getByRole('option', { name: 'By hour', selected: true })).toBeVisible()
  await user.click(screen.getByRole('option', { name: 'Schedule' }))
  const title = () => screen.getByRole('heading', { level: 2 }).textContent
  const previous = title()
  await user.click(screen.getByRole('button', { name: 'Next week' }))
  await waitFor(() => expect(title()).not.toBe(previous))
  const next = title()
  first.unmount()
  const restored = show(id)
  await user.click(period())
  expect(screen.getByRole('option', { name: 'Week', selected: true })).toBeVisible()
  await user.keyboard('{Escape}')
  await user.click(view())
  expect(screen.getByRole('option', { name: 'Schedule', selected: true })).toBeVisible()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(title()).toBe(next))
  restored.unmount()
  show(taskId)
  await user.click(period())
  expect(screen.getByRole('option', { name: 'Month', selected: true })).toBeVisible()
})

it('restores queued calendar filters over a partial save but leaves a different server selection intact', async () => {
  function show(hidden: string[]) {
    const client = new QueryClient()
    client.setQueryData(['web', 'workspace', id], { canManage: false,
      workspace: { revision: 1, formatVersion: 1, values: {} },
      personal: { revision: 1, values: { calendar: { hidden, colorByObject: false } } },
    })
    const storage = workspaceStorage(id)
    return renderHook(() => useCalendarFilters(useWorkspacePreferences(id, 'csrf')), {
      wrapper: ({ children }) => <WorkspaceStorageContext value={storage}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </WorkspaceStorageContext>,
    })
  }
  const send = vi.fn(() => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', send)
  const selected = show([])
  act(() => selected.result.current.setDraft({ hidden: [taskId] }))
  act(() => selected.result.current.setDraft({ hidden: [taskId, 'crm-Order', 'Order'] }))
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  selected.unmount()
  const partial = show([taskId])
  expect(partial.result.current.current).toEqual({ hidden: [taskId, 'crm-Order', 'Order'], colorByObject: false })
  partial.unmount()
  const changed = show(['Contact'])
  expect(changed.result.current.current?.hidden).toEqual(['Contact'])
  expect(send).toHaveBeenCalledTimes(1)
})

it('opens CRM tasks in the calendar without expanding the scope to all tasks', async () => {
  const field = (key: string, type = 'datetime') => ({
    type, multiple: false, create: true, update: true,
    attributes: [{ key, kind: type, role: 'value', sortable: true }],
  })
  const schema = { object: 'Task', revision: 'v1', maxHops: 2,
    fields: { start: field('start'), end: field('end'), name: field('name', 'text') } }
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json({ revision: 'v1', items: [{ id, version: 1, actions: ['read'] }] })
    const { from } = JSON.parse(String(init.body))
    return Response.json({ items: [{ id, version: 1, values: { name: 'Check order', start: from } }] })
  })
  vi.stubGlobal('fetch', fetcher)
  mount(<Calendar {...props} schema={schema} taskScope="crm-Order" open={vi.fn()} />)
  await waitFor(() => expect(document.querySelector('.crm-calendar')).toHaveTextContent('Check order'))
  const [[request, init], [grants, access]] = fetcher.mock.calls
  expect(request).toBe('/api/web/tasks/query')
  expect(JSON.parse(String(init.body))).toMatchObject({ scope: 'crm', object: 'Order', offset: 0, limit: 200,
    fields: ['start', 'end', 'name'], from: expect.stringMatching(/T.*Z$/), to: expect.stringMatching(/T.*Z$/) })
  expect(grants).toBe('/api/web/records/Task/capabilities')
  expect(JSON.parse(String(access.body))).toEqual({ ids: [id] })
  expect(screen.queryByRole('button', { name: 'Planning' })).toBeNull()
})

it('keeps early hours available when opening the day view for a timed field', async () => {
  const start = { type: 'datetime', multiple: false, create: true, update: false,
    attributes: [{ key: 'start', kind: 'datetime', role: 'value', sortable: true, operators: ['lt', 'gte'] }] }
  const schema = { object: 'Order', revision: 'v1', fields: { start }, maxHops: 2 }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    scope: { objects: [], revision: 'v1', acl: 1, cursor: 1 }, items: [], sources: [{}],
  })))
  mount(<Calendar {...props} schema={schema} open={vi.fn()} />)
  await userEvent.click(await screen.findByRole('combobox', { name: 'Calendar range' }))
  await userEvent.click(screen.getByRole('option', { name: 'Day' }))
  await waitFor(() => expect(document.querySelector('.calendar-hour-label')).toBeTruthy())
  expect(document.querySelector('.crm-calendar')).toHaveTextContent('02:00')
})

it('projects only readable sort fields and shows related calendar events in the selected order', async () => {
  const field = (key: string, type: string, kind = type) => ({
    type, multiple: false, create: true, update: false,
    attributes: [{ key, kind, role: 'value', sortable: true, operators: ['lt', 'gte'] }],
  })
  const fields = { start: field('start', 'date'), name: field('name', 'text'), fee: field('feeValue', 'currency', 'decimal'),
    hidden: { ...field('hidden', 'text'), settings: { presentation: { list: false } } } }
  const schema = { object: 'Order', revision: 'v1', fields, maxHops: 2 }
  const membersOf = { object: 'Account', id, version: 1, field: 'orders' }
  const order = [{ field: 'removed' }, { field: 'hidden' }, { field: 'feeValue', desc: true }]
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const { from: start } = JSON.parse(String(init.body))
    const items = [{ id, name: 'Lower', feeValue: '5.1' }, { id: taskId, name: 'Higher', feeValue: '10' }]
      .map(({ id, ...values }) => ({ source: 0, allDay: true, row: { id, version: 1, values: { ...values, start } } }))
    return Response.json({ scope: { objects: [], revision: 'v1', acl: 1, cursor: 1 }, items, sources: [{}] })
  })
  vi.stubGlobal('fetch', fetcher)
  mount(<Calendar {...props} schema={schema} open={vi.fn()} membersOf={membersOf} order={order} />)
  await waitFor(() => expect(document.querySelector('.crm-calendar')).toHaveTextContent(/Higher.*Lower/))
  const [request] = JSON.parse(String(fetcher.mock.calls[0][1].body)).sources
  expect(request).toMatchObject({ membersOf, query: { fields: ['fee'] } })
  expect(request.query).not.toHaveProperty('sort')
  expect(document.querySelector('.crm-calendar')).not.toHaveTextContent('5.1')
})

it('keeps the calendar mapping on physical dates while displaying the combined schedule once', async () => {
  const date = (key: string) => ({ type: 'date', componentOnly: true, multiple: false, create: true, update: false,
    attributes: [{ key, kind: 'date', role: 'value', sortable: true, operators: ['lt', 'gte', 'gt', 'isNull'] }] })
  const schema = translateSchema({ object: 'Order', revision: 'v1', maxHops: 2, schedule: { start: 'start', end: 'end' },
    fields: { start: date('start'), end: date('end') } }, 'en')
  const membersOf = { object: 'Account', id, version: 1, field: 'orders' }
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const { from: start } = JSON.parse(String(init.body))
    const end = new Date(Date.parse(start) + 2 * 86400000).toISOString().slice(0, 10)
    const items = [{ source: 0, allDay: true, row: { id, version: 1, values: { start, end } } }]
    return Response.json({ scope: { objects: [], revision: 'v1', acl: 1, cursor: 1 }, items, sources: [{}] })
  })
  vi.stubGlobal('fetch', fetcher)
  mount(<Calendar {...props} schema={schema} open={vi.fn()} membersOf={membersOf} options={{ extra: ['end'] }} />)
  await waitFor(() => expect(document.querySelector('.crm-calendar')).toHaveTextContent(/Order · \d\d\/\d\d\/\d\d\d\d/))
  const [request] = JSON.parse(String(fetcher.mock.calls[0][1].body)).sources
  expect(request).toMatchObject({ startField: 'start', endField: 'end', query: { fields: ['start', 'end'] } })
})

it('never restores calendar data invalidated by lost access or a changed scope on a later network failure', () => {
  const data = { pages: [{ items: [booking.resources[0]] }] }
  const { result, rerender } = renderHook((status: number) => useViewData({
    data, error: status ? new RecordRequestError(status) : null,
  }), { initialProps: 0 })
  for (const status of [401, 403, 404, 409]) {
    rerender(503)
    expect(result.current).toBe(data)
    rerender(status)
    expect(result.current).toBeUndefined()
    rerender(503)
    expect(result.current).toBeUndefined()
    rerender(0)
    expect(result.current).toBe(data)
  }
})

it('recovers the saved resource selection and its occupancy range independently after failed reads', async () => {
  const calls: string[] = []
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    calls.push(url)
    if (calls.length === 1 || calls.length === 3) return Response.json({ error: 'unavailable' }, { status: 503 })
    if (url.endsWith('/query')) return Response.json({ items: booking.resources })
    expect(JSON.parse(String(init.body)).resourceIds).toEqual([id])
    return Response.json({ items: [] })
  })
  vi.stubGlobal('fetch', fetcher)
  const pick = vi.fn()
  mount(<Planning {...props} resources={[id]} pickResources={pick} />)
  const retry = async () => within(await screen.findByRole('alert')).getByRole('button', { name: 'Refresh' })
  await userEvent.click(await retry())
  await waitFor(() => expect(calls).toHaveLength(3))
  await userEvent.click(await retry())
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  expect(calls).toEqual(['/api/web/records/PlanningResource/query', '/api/web/records/PlanningResource/query',
    '/api/web/planning/calendar', '/api/web/planning/calendar'])
  expect(fetcher.mock.calls[3][1].body).toEqual(fetcher.mock.calls[2][1].body)
  expect(pick).not.toHaveBeenCalled()
})

it('keeps an unavailable saved resource out of the calendar and requires an explicit selection before booking', async () => {
  const pickResources = vi.fn()
  const fetcher = vi.fn(async (url: string, _init: RequestInit) => {
    if (url.endsWith('/query')) return Response.json({ items: booking.resources })
    if (url.includes(taskId)) return Response.json({ error: 'not_found' }, { status: 404 })
    return Response.json({ items: [] })
  })
  vi.stubGlobal('fetch', fetcher)
  mount(<Planning {...props} resources={[taskId, id]} pickResources={pickResources}
    schema={{ object: 'Task', revision: 'v1', fields: {}, maxHops: 2 }} />)
  const confirm = await screen.findByRole('button', { name: 'Keep available resources' })
  expect(screen.getByRole('button', { name: 'New booking' })).toBeDisabled()
  expect(fetcher.mock.calls.every(([path]) => !path.endsWith('/calendar'))).toBe(true)
  expect(pickResources).not.toHaveBeenCalled()
  await userEvent.click(confirm)
  expect(pickResources).toHaveBeenCalledWith([id])
})

it('keeps a requested slot in the resource queue after a conflict and books it only after confirmation', async () => {
  const board = 'ce9100b6-47f4-4d37-b6ee-000000000002'
  const dates = { start: '2026-06-02T10:00:00.000Z', end: '2026-06-02T11:30:00.000Z' }
  const task = { id: taskId, version: 4, values: { boardId: board, name: 'Rehearsal', status: 'open', ...dates },
    relationAccess: { board: { canOpen: true } } }
  const category = { id: 'ce9100b6-47f4-4d37-b6ee-000000000003', version: 1, values: { name: 'Rooms' } }
  const mic = { id: 'ce9100b6-47f4-4d37-b6ee-000000000004', version: 1, values: { name: 'Microphone' } }
  const room = { ...booking.resources[0], values: { name: 'Room', sectionId: category.id }, relationAccess: { section: { canOpen: true } } }
  const client = new QueryClient()
  client.setQueryData(['crm', 'catalog', undefined], { revision: 'r', items: ['Task', 'TaskBoard', 'PlanningResource', 'Booking', 'Occupancy']
    .map(object => ({ object, navigation: false, actions: ['read', 'update'] })) })
  let attempts = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('ResourceSection/query')) return Response.json({ items: [category] })
    if (url.endsWith('PlanningResource/query')) return Response.json({ items: [room, mic] })
    if (url.endsWith('TaskBoard/query')) return Response.json({ items: [{ id: board, version: 1,
      values: { resources: [{ id, canOpen: true }, { id: mic.id, canOpen: true }], autoBooking: false } }] })
    if (url.endsWith('/planning/calendar')) return Response.json({ items: [] })
    if (url.endsWith('/planning/backlog')) return Response.json({ items: attempts > 1 ? [] : [task] })
    if (url.endsWith('/planning/availability')) {
      expect(body).toMatchObject({ start: dates.start, durationSeconds: 5400, requirements: [{ resourceId: id, quantity: 1 }] })
      return Response.json([{ start: body.start, end: body.end }])
    }
    expect(url).toBe('/api/web/planning/reservations/create')
    expect(body).toMatchObject({ ...dates, name: 'Practice', taskId, taskVersion: 4,
      allocations: [{ resourceId: id, resourceVersion: 3, quantity: 1 }] })
    if (++attempts === 1) return Response.json({ error: 'conflict' }, { status: 409 })
    return Response.json({ id, version: 1, values: {} }, { status: 201 })
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <FieldSet locale="en" usage="admin"><Planning {...props} scope={{ category, resources: [room] }} /></FieldSet>
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(await screen.findByRole('button', { name: 'Calendar actions' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Arrange bookings' }))
  const queue = within(await screen.findByRole('complementary', { name: 'Arrange bookings' }))
  for (const previous of [0, 1]) {
    await userEvent.click(await queue.findByRole('button', { name: 'Rehearsal' }))
    const form = within(await screen.findByRole('dialog'))
    await userEvent.click(form.getByRole('combobox', { name: 'Resources' }))
    expect(await screen.findByRole('option', { name: 'Microphone' })).toBeVisible()
    await userEvent.keyboard('{Escape}')
    fireEvent.change(form.getByRole('textbox', { name: 'Booking name' }), { target: { value: 'Practice' } })
    const check = form.getByRole('button', { name: 'Check availability' })
    await waitFor(() => expect(check).toBeEnabled())
    await userEvent.click(check)
    const submit = form.getByRole('button', { name: 'Reserve' })
    await waitFor(() => expect(submit).toBeEnabled())
    expect(attempts).toBe(previous)
    await userEvent.click(submit)
    if (!previous) await userEvent.click(await form.findByRole('button', { name: 'Keep in backlog' }))
  }
  await waitFor(() => expect(queue.queryByText('Rehearsal')).toBeNull())
  expect(attempts).toBe(2)
})

it('requires a new availability check after changing units and reports invalid quantities', async () => {
  const request = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/records')) return Response.json({ revision: 'r', items: [] })
    if (url.endsWith('backlog')) return Response.json({ items: [] })
    const body = JSON.parse(String(init.body))
    return Response.json([{ start: body.start, end: body.end }])
  })
  vi.stubGlobal('fetch', request)
  mount(<BookingDialog {...booking} done={vi.fn()} />)
  const name = screen.getByRole('textbox', { name: 'Booking name' })
  const units = screen.getByRole('textbox', { name: 'Units per resource' })
  const check = screen.getByRole('button', { name: 'Check availability' })
  const reserve = screen.getByRole('button', { name: 'Reserve' })
  expect(units.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  expect(reserve).toHaveClass('h-control-md')
  fireEvent.change(name, { target: { value: 'Studio' } })
  expect(reserve).toBeDisabled()
  await userEvent.click(check)
  await waitFor(() => expect(reserve).toBeEnabled())
  fireEvent.change(units, { target: { value: '2' } })
  expect(reserve).toBeDisabled()
  expect(check).toBeEnabled()
  fireEvent.change(units, { target: { value: '0' } })
  expect(check).toBeDisabled()
  expect(request.mock.calls.some(([path]) => path.endsWith('/planning/backlog'))).toBe(false)
  expect(units).toHaveAttribute('aria-invalid', 'true')
})

it('draws a category timeline from its visible resources without loading the general catalog or another category', async () => {
  const category = { id: taskId, version: 1, values: { name: 'Studio', kind: 'person', requiresPresence: true } }
  const role = (sectionId: string, label: string) => ({
    id: sectionId === taskId ? id : taskId, version: 3, values: { kind: 'person', name: label, sectionId },
    relationAccess: { section: { canOpen: true } },
  })
  const fetcher = vi.fn(async () => Response.json({ items: [] }))
  vi.stubGlobal('fetch', fetcher)
  mount(<Planning {...props} timeline scope={{ category, resources: [role(taskId, 'Alex'), role(id, 'Other')] }}
    schema={{ object: 'PlanningResource', revision: 'v1', fields: {}, maxHops: 2 }} />, 'ru')
  await waitFor(() => expect(document.querySelector('.crm-calendar')).toHaveTextContent('Studio · Alex'))
  expect(document.querySelector('.crm-calendar')).toHaveTextContent('Ресурсы')
  expect(document.querySelector('.crm-calendar')).not.toHaveTextContent('Other')
  expect(fetcher.mock.calls.length).toBeGreaterThan(0)
  for (const [url, init] of vi.mocked(fetch).mock.calls) {
    expect(url).toBe('/api/web/planning/calendar')
    expect(JSON.parse(String(init?.body)).resourceIds).toEqual([id])
  }
})

it('releases a booking against both current versions and safely repeats a lost reply', async () => {
  const done = vi.fn()
  const keys: (string | null)[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('Occupancy/query')) return Response.json({ items: [] })
    if (url.endsWith('Booking/' + id)) return Response.json({ id, version: 7, bookingActions: ['delete'], values: { name: 'Studio', taskId },
      relationAccess: { task: { canOpen: true } } })
    if (url.endsWith('Task/' + taskId)) return Response.json({ id: taskId, version: 12, values: {} })
    expect(url).toBe('/api/web/planning/reservations/release')
    expect(JSON.parse(String(init.body))).toEqual({ id, version: 7, taskVersion: 12 })
    keys.push(new Headers(init.headers).get('Idempotency-Key'))
    if (keys.length === 1) throw new TypeError('reply lost')
    return new Response(null, { status: 204 })
  }))
  mount(<BookingDialog {...booking} bookingId={id} done={done} />)
  await screen.findByRole('dialog', { name: 'Booking details' })
  expect(screen.queryByText('Release this booking for all its resources?')).toBeNull()
  await userEvent.click(await screen.findByRole('button', { name: 'Release booking' }))
  expect(keys).toEqual([])
  await screen.findByText('Release this booking for all its resources?')
  const release = await screen.findByRole('button', { name: 'Release booking' })
  await waitFor(() => expect(release).toBeEnabled())
  await userEvent.click(release)
  await screen.findByRole('alert')
  await userEvent.click(release)
  await waitFor(() => expect(done).toHaveBeenCalledWith('releaseDone'))
  expect(keys[0]).toBeTruthy()
  expect(keys[1]).toBe(keys[0])
})

it('keeps the dates when releasing a closed task and does not offer a conflicting schedule change', async () => {
  const done = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('Occupancy/query')) return Response.json({ items: [] })
    if (url.endsWith('Booking/' + id)) return Response.json({ id, version: 7, bookingActions: ['delete'], values: {
      name: 'Studio', taskId, performerId: null, start: '2026-03-01T10:00:00Z', end: '2026-03-01T11:00:00Z',
    }, relationAccess: { task: { canOpen: true } } })
    if (url.endsWith('Task/' + taskId)) return Response.json({ id: taskId, version: 12, values: { status: 'completed' } })
    expect(url).toBe('/api/web/planning/reservations/release')
    expect(JSON.parse(String(init.body))).toEqual({ id, version: 7, taskVersion: 12 })
    return new Response(null, { status: 204 })
  }))
  mount(<BookingDialog {...booking} bookingId={id} done={done} />)
  await screen.findByText('Studio')
  expect(screen.queryByRole('button', { name: 'Edit booking' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Release booking' }))
  expect(screen.getByRole('heading', { name: 'Release this booking for all its resources?' })).toBeVisible()
  expect(screen.queryByText('The closed task keeps its schedule.')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Release booking' }))
  await waitFor(() => expect(done).toHaveBeenCalledWith('releaseDone'))
})

it('checks every automatic resource and keeps the proposed interval without reserving a partial set', async () => {
  const board = 'ce9100b6-47f4-4d37-b6ee-000000000002'
  const mic = { id: 'ce9100b6-47f4-4d37-b6ee-000000000004', version: 1, values: { name: 'Mic' } }
  const task = { id: taskId, version: 4, values: { boardId: board, name: 'Practice', status: 'open' },
    relationAccess: { board: { canOpen: true } } }
  const dates = { start: '2026-06-02T10:00:00.000Z', end: '2026-06-02T11:30:00.000Z' }
  const proposed = { start: new Date(dates.start), end: new Date(dates.end) }
  const done = vi.fn()
  const writes: object[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('TaskBoard/query')) return Response.json({ items: [{ id: board, version: 1,
      values: { resources: [{ id, canOpen: true }, { id: mic.id, canOpen: true }], autoBooking: true } }] })
    if (url.endsWith('/planning/availability')) {
      expect(body.requirements).toEqual([{ resourceId: id, quantity: 1 }, { resourceId: mic.id, quantity: 1 }])
      return Response.json([])
    }
    writes.push({ url, body })
    return Response.json({ items: [{ ...task, version: 5 }] })
  })
  mount(<BookingDialog {...booking} task={task} choices={[mic]} proposed={proposed} done={done} />)
  await screen.findByRole('group', { name: 'Mic' })
  await userEvent.click(screen.getByRole('button', { name: 'Check availability' }))
  const keep = await screen.findByRole('button', { name: 'Keep in backlog' })
  expect(writes).toHaveLength(0)
  expect(screen.getByRole('button', { name: 'Reserve' })).toBeDisabled()
  await userEvent.click(keep)
  await waitFor(() => expect(done).toHaveBeenCalledWith('backlogSaved'))
  expect(writes).toEqual([{ url: '/api/web/tasks/apply', body: { changes: [{
    id: taskId, version: 4, bookingBacklog: true, values: { ...dates, duration: 5400 },
  }] } }])
})
