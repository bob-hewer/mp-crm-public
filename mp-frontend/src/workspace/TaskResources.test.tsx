import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { BookingDialog } from './BookingDialog'
import { describeLayout, parseLayout, type Schema } from './schema'
import TaskResources from './TaskResources'
import { usePlanningResources } from './usePlanningResources'

const task = '280648f2-e41b-4275-9531-0098db8e50f1'
const studio = 'df2f17b8-74a1-40c5-b035-a7bcf7184ab6'
const role = '280648f2-e41b-4275-9531-0098db8e50f2'
const backlogObjects = ['Task', 'TaskBoard'].map(object => ({ object, navigation: false, actions: ['read', 'update'] }))
const hidden = '280648f2-e41b-4275-9531-0098db8e50f3'

afterEach(() => vi.unstubAllGlobals())

it('skips ongoing work and hidden calendar defaults, allowing explicit selection of an off-calendar resource', async () => {
  const department = '280648f2-e41b-4275-9531-0098db8e50f4'
  const category = '280648f2-e41b-4275-9531-0098db8e50f5'
  const second = '280648f2-e41b-4275-9531-0098db8e50f6'
  const fetch = vi.fn(async (path: string) => {
    if (path.endsWith('/ResourceSection/query')) return Response.json({ items: [
      { id: department, version: 1, values: { name: 'Projects', requiresPresence: false } },
      { id: category, version: 1, values: { name: 'Sessions', requiresPresence: true } },
    ] })
    if (path.endsWith('/PlanningResource/query')) return Response.json({ items: [
      { id: studio, version: 1, bookingRestricted: true, values: { name: 'Restricted' } },
      { id: hidden, version: 2, values: { name: 'Equipment', kind: 'equipment', showInCalendar: false } },
      { id: role, version: 1, values: { name: 'Arranger', kind: 'person', sectionId: department }, relationAccess: { section: { canOpen: true } } },
      { id: second, version: 3, values: { name: 'Engineer', kind: 'person', sectionId: category }, relationAccess: { section: { canOpen: true } } },
    ] })
    throw new Error(path)
  })
  vi.stubGlobal('fetch', fetch)
  function Host({ ids }: { ids?: string[] }) {
    const result = usePlanningResources('csrf', ids)
    if (result.loading) return null
    return <p>{result.selected.map(row => row.values.name).join(',')}</p>
  }
  const client = new QueryClient()
  const { rerender } = render(<QueryClientProvider client={client}><Host /></QueryClientProvider>)
  expect(await screen.findByText('Engineer')).toBeVisible()
  rerender(<QueryClientProvider client={client}><Host ids={[role, hidden, studio]} /></QueryClientProvider>)
  expect(await screen.findByText('Equipment')).toBeVisible()
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/records/PlanningResource/query', '/api/web/records/ResourceSection/query'])
})

it('reserves the resource widget for tasks and keeps the request controls together in the default layout', () => {
  const field = { type: 'relation_many', relation: 'many', create: true, update: true, multiple: true, attributes: [] }
  const model: Schema = { object: 'Task', revision: 'r', maxHops: 2, fields: {
    requestedPerformers: field, requestedResources: field,
  } }
  const layout = describeLayout(model)
  const requests = ['requestedPerformers', 'requestedResources']
  expect(layout[0].groups.flatMap(group => group.rows)).toEqual([['@crm']])
  const resources = layout[1]
  expect(resources.groups).toMatchObject([
    { widget: 'fields', rows: [requests] },
    { widget: 'resources', rows: [] },
  ])
  expect(parseLayout(layout, requests, model)).toBeDefined()
  // Isolate this tab so other task-only placements cannot cause the rejection.
  expect(parseLayout([resources], requests, model)).toBeDefined()
  expect(parseLayout([resources], requests, { ...model, object: 'Project' })).toBeUndefined()
})

function mount(objects: string[], assignments = async () => Response.json({ items: [] }), status = 'open') {
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/web/records') return Response.json({ revision: 'r', items: objects.map(object => ({
      object, navigation: true, actions: ['read'],
    })) })
    if (url.endsWith('/TaskBoard/query')) return Response.json({ items: [{ id: studio, version: 1, values: {
      resources: [{ id: role, name: 'Engineer', canOpen: true }],
    } }] })
    if (url.endsWith('planning/assignments')) {
      expect(JSON.parse(String(init.body))).toEqual({ taskId: task })
      return assignments()
    }
    if (url.endsWith('/PlanningResource/query')) return Response.json({ items: [
      { id: role, version: 3, values: { name: 'Engineer' } },
      { id: hidden, version: 1, values: { name: 'Technician' } },
    ] })
    if (url.endsWith('/Occupancy/query')) return Response.json({ items: [] })
    throw new Error(url)
  })
  vi.stubGlobal('fetch', fetch)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <TaskResources dark={false} csrfToken="csrf" writable task={{ id: task, version: 7, object: 'Task',
      relationAccess: { board: { canOpen: true } }, values: { name: 'Session', boardId: studio, status, requestedPerformers: [
        { id: role, name: 'Engineer', canOpen: true }, { id: hidden, name: 'Technician', canOpen: false },
      ] } }} />
  </QueryClientProvider></I18nProvider>)
  return fetch
}

it('preselects only openable requests, locks the task and never loads the generic backlog', async () => {
  const fetch = mount(['Booking', 'Occupancy', 'PlanningResource'])
  await userEvent.click(await screen.findByRole('button', { name: 'New booking' }))
  expect(await screen.findByRole('group', { name: 'Engineer' })).toBeVisible()
  expect(screen.queryByRole('group', { name: 'Technician' })).toBeNull()
  expect(screen.getByText('Session')).toBeVisible()
  expect(fetch.mock.calls.map(([url]) => url)).not.toContain('/api/web/planning/backlog')
})

it('does not request assignments or candidate resources without read access', async () => {
  const fetch = mount([])
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(fetch.mock.calls[0][0]).toBe('/api/web/records')
  expect(screen.queryByRole('button', { name: 'New booking' })).toBeNull()
})

it('waits for a successful empty assignment page before offering a new booking', async () => {
  let respond!: (result: Response) => void
  const pending = new Promise<Response>(resolve => { respond = resolve })
  const assignments = vi.fn().mockReturnValueOnce(pending)
    .mockResolvedValueOnce(Response.json({ items: [{ id: role, version: 1, values: { name: 'Booked', taskId: task },
      relationAccess: { task: { canOpen: true } } }] }))
    .mockResolvedValueOnce(Response.json({ items: [] }))
  mount(['Booking', 'Occupancy', 'PlanningResource'], assignments)
  const refresh = await screen.findByRole('button', { name: 'Refresh' })
  expect(refresh).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'New booking' })).toBeNull()
  respond(new Response(null, { status: 500 }))
  await screen.findByRole('alert')
  expect(screen.queryByRole('button', { name: 'New booking' })).toBeNull()
  await userEvent.click(refresh)
  expect(await screen.findByRole('button', { name: 'Edit or release' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'New booking' })).toBeNull()
  await userEvent.click(refresh)
  expect(await screen.findByRole('button', { name: 'New booking' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Edit or release' })).toBeNull()
})

it('reloads the task reservation when someone else booked it after the initial read', async () => {
  const assignments = vi.fn().mockResolvedValueOnce(Response.json({ items: [] }))
    .mockResolvedValueOnce(Response.json({ items: [{ id: hidden, version: 1, values: { name: 'Session booked', taskId: task },
      relationAccess: { task: { canOpen: true } } }] }))
  const fetch = mount(['Booking', 'Occupancy', 'PlanningResource'], assignments)
  await userEvent.click(await screen.findByRole('button', { name: 'New booking' }))
  const form = within(await screen.findByRole('dialog'))
  fireEvent.change(form.getByRole('textbox', { name: 'Booking name' }), { target: { value: 'Studio' } })
  fetch.mockImplementationOnce(async (url, init) => {
    expect(url).toBe('/api/web/planning/availability')
    const { start, end } = JSON.parse(String(init.body))
    return Response.json([{ start, end }])
  }).mockImplementationOnce(async url => {
    expect(url).toBe('/api/web/planning/reservations/create')
    return Response.json({ error: 'invalid_record', issues: [{ object: 'Booking', field: 'task', code: 'relation_occupied' }] },
      { status: 400 })
  })
  await userEvent.click(form.getByRole('button', { name: 'Check availability' }))
  const submit = form.getByRole('button', { name: 'Reserve' })
  await waitFor(() => expect(submit).toBeEnabled())
  await userEvent.click(submit)
  const refresh = await form.findByRole('button', { name: 'Refresh' })
  expect(submit).toBeDisabled()
  await userEvent.click(refresh)
  expect(await screen.findByText('Session booked')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'New booking' })).toBeNull()
})

it.each(['completed', 'cancelled'])('offers release alone for a %s task', async status => {
  mount(['Booking', 'Occupancy', 'PlanningResource'], async () => Response.json({ items: [
    { id: role, version: 2, values: { name: 'Session', taskId: task }, relationAccess: { task: { canOpen: true } } },
  ] }), status)
  await screen.findByText('Session')
  expect(screen.queryByRole('button', { name: 'Edit or release' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'New booking' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Release booking' })).toBeEnabled()
})

it('shows categories for readable occupied roles without following restricted resource links', async () => {
  const booking = '90055140-d70a-43ca-9eac-b467d69e1ac6'
  const category = '1871a076-f0f1-444b-ac2e-031ac0257601'
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/web/records') return Response.json({ revision: 'r',
      items: ['Booking', 'Occupancy', 'PlanningResource', 'ResourceSection'].map(object => ({
        object, actions: ['read'], navigation: false,
      })) })
    if (url.endsWith('planning/assignments')) return Response.json({ items: [
      { id: booking, version: 1, values: { name: 'Session', taskId: task } },
    ] })
    if (url.endsWith('/Occupancy/query')) {
      expect(JSON.parse(String(init.body)).filter).toEqual({ op: 'has', field: 'booking', value: booking })
      return Response.json({ items: [role, hidden].map(id => ({
        id, version: 1, values: { resourceId: id, bookingId: booking, resourceName: 'Alex' },
        relationAccess: { resource: { canOpen: id === role } },
      })) })
    }
    if (url.includes('/PlanningResource/' + role)) return Response.json({
      id: role, version: 1, values: { name: 'Alex', kind: 'person', sectionId: category },
      relationAccess: { section: { canOpen: true } },
    })
    if (url.endsWith('/ResourceSection/query')) return Response.json({ items: [
      { id: category, version: 1, values: { name: 'Recording' } },
    ] })
    throw new Error(url)
  })
  vi.stubGlobal('fetch', fetch)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <TaskResources dark={false} csrfToken="csrf" writable={false} task={{ id: task, object: 'Task', version: 1, values: {} }} />
  </QueryClientProvider></I18nProvider>)
  expect(await screen.findByText('Recording · Alex')).toBeVisible()
  expect(screen.getByText('Alex')).toBeVisible()
  expect(fetch.mock.calls.some(([url]) => url.includes(hidden))).toBe(false)
  expect(screen.queryByRole('button', { name: 'New booking' })).toBeNull()
})

it('pages the general backlog separately from enabled CRM and list sources', async () => {
  const bodies: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/records') return Response.json({ revision: 'r', items: [
      ...backlogObjects, { object: 'TaskList', actions: ['read'], navigation: true },
      { object: 'Deal', actions: ['read'], navigation: true, bookingEnabled: true, pluralLabel: 'Deals' },
      { object: 'Order', actions: ['read'], navigation: true, tasksEnabled: true },
    ] })
    const body = JSON.parse(String(init.body))
    if (url.endsWith('TaskList/query')) {
      expect(body.filter).toEqual({ field: 'bookingEnabled', op: 'eq', value: true })
      return Response.json({ items: [{ id: hidden, version: 1, values: { name: 'Studio' } }] })
    }
    if (url.endsWith('planning/backlog')) {
      bodies.push(body)
      return Response.json({ items: [{ id: task, version: 4, values: { name: 'Demo' } }],
        nextCursor: body.sourceObject && !body.cursor ? 'next' : undefined })
    }
    throw new Error(url)
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <BookingDialog dark={false} csrfToken="csrf" resources={[]} day={new Date()} close={vi.fn()} done={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  const source = await screen.findByRole('combobox', { name: 'Source' })
  await userEvent.click(source)
  expect(screen.queryByRole('option', { name: 'Order' })).toBeNull()
  await userEvent.click(await screen.findByRole('option', { name: 'Deals' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Load more tasks' }))
  await userEvent.click(source)
  await userEvent.click(await screen.findByRole('option', { name: 'List · Studio' }))
  await waitFor(() => expect(bodies).toEqual([
    { limit: 200 }, { limit: 200, sourceObject: 'Deal' }, { limit: 200, sourceObject: 'Deal', cursor: 'next' },
    { limit: 200, listId: hidden },
  ]))
})

it('limits task bookings to board resources even after selecting other resources in the calendar', async () => {
  const board = 'f1848884-0906-4d16-9b2f-09e4b337ba96'
  const technician = { id: hidden, version: 1, values: { name: 'Technician' } }
  const engineer = { id: role, version: 1, values: { name: 'Engineer' } }
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/web/records') return Response.json({ revision: 'r', items: backlogObjects })
    if (url.endsWith('/planning/backlog')) return Response.json({ items: [
      { id: task, version: 1, values: { name: 'Recording', boardId: board }, relationAccess: { board: { canOpen: true } } },
    ] })
    if (url.endsWith('/TaskBoard/query')) return Response.json({ items: [{ id: board, version: 1, values: {
      autoBooking: false, resources: [{ id: role, name: 'Engineer', canOpen: true }],
    } }] })
    throw new Error(url)
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <BookingDialog dark={false} csrfToken="csrf" resources={[technician]} choices={[engineer, technician]}
      day={new Date()} close={vi.fn()} done={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(await screen.findByRole('combobox', { name: 'Task awaiting booking' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Recording' }))
  await waitFor(() => expect(screen.queryByRole('group', { name: 'Technician' })).toBeNull())
  expect(screen.getByRole('button', { name: 'Check availability' })).toBeDisabled()
  await userEvent.click(screen.getByRole('combobox', { name: 'Resources' }))
  expect(await screen.findByRole('option', { name: 'Engineer' })).toBeVisible()
  expect(screen.queryByRole('option', { name: 'Technician' })).toBeNull()
})

it('links a single eligible person only while assignment sync is on', async () => {
  const person = { id: role, version: 7, values: { name: 'Alex', kind: 'person', contactId: hidden },
    relationAccess: { contact: { canOpen: true } } }
  const session = { id: task, version: 4, values: { name: 'Session', boardId: studio },
    relationAccess: { board: { canOpen: true } } }
  const bodies: object[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/TaskBoard/query')) return Response.json({ items: [{ id: studio, version: 1, values: {
      resources: [{ id: role, name: 'Alex', canOpen: true }],
    } }] })
    const body = JSON.parse(String(init.body))
    if (url.endsWith('/availability')) return Response.json([{ start: body.start, end: body.end }])
    if (url.endsWith('/reservations/create')) {
      bodies.push(body)
      return Response.json({ id: hidden, version: 1, values: {} })
    }
    throw new Error(url)
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <BookingDialog dark={false} csrfToken="csrf" resources={[person]} task={session}
      day={new Date('2026-03-02T10:00:00Z')} close={vi.fn()} done={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  await screen.findByRole('group', { name: 'Alex' })
  const toggle = screen.getByRole('switch', { name: 'Sync task assignee' })
  expect(toggle).not.toBeChecked()
  await userEvent.type(screen.getByRole('textbox', { name: 'Booking name' }), 'Visit')
  for (const enabled of [true, false]) {
    await userEvent.click(toggle)
    const performer = screen.getByRole('combobox', { name: 'Performer' })
    expect(performer).toHaveTextContent(enabled ? 'Alex' : 'No performer')
    await userEvent.click(screen.getByRole('button', { name: 'Check availability' }))
    const reserve = screen.getByRole('button', { name: 'Reserve' })
    await waitFor(() => expect(reserve).toBeEnabled())
    await userEvent.click(reserve)
    await waitFor(() => expect(bodies).toHaveLength(enabled ? 1 : 2))
  }
  expect(bodies[0]).toMatchObject({ taskId: task, performerId: role })
  expect(bodies[1]).not.toHaveProperty('performerId')
})
