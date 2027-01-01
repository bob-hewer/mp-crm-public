import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { Editor } from '@tiptap/react'
import userEvent from '@testing-library/user-event'
import type { PropsWithChildren } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import type { RecordRow, RecordValues } from '../records'
import { Tasks, useTaskLists } from './Tasks'
import { useTaskEditor } from './TaskEditor'
import { TaskGantt } from './TaskGantt'
import { taskLineCompletion, useTaskToggle } from './task-completion'
import { taskFieldContext, taskFieldSchema } from './task-fields'
import { saveTaskListOrder } from './task-lists'
import type { TaskDraft } from './task-model'
import { useTaskTransition } from './task-transition'
import { useTaskPlan } from './task-plan'
import { useRelatedFields, useRelationColumns } from './useRelationColumns'
import { workspaceStorage, WorkspaceStorageContext } from './workspace-state'

const first = '00000000-0000-4000-8000-000000000001'
const second = '00000000-0000-4000-8000-000000000002'
const list = '00000000-0000-4000-8000-000000000003'
const task = { id: first, version: 3, values: { name: 'Prepare notes', status: 'in_progress', deadline: '2026-03-08T12:00:00Z' } }
const failures = () => Response.json({ error: 'unavailable' }, { status: 503 })
const props = { dark: false, csrfToken: 'session' }
const emptyViews = { items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: false, canCreateShared: false }

function scrollToEnd() {
  const viewport = document.querySelector('[data-list-scroll]')!
  Object.defineProperty(viewport, 'clientHeight', { value: 320 })
  fireEvent.scroll(viewport)
}

function setup(language = 'en') {
  const client = new QueryClient()
  const i18n = createI18n([language])
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
  vi.stubGlobal('fetch', fetch)
  const calls = () => fetch.mock.calls.map(([url, init]) => {
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('session')
    return { url, body: JSON.parse(String(init.body)) }
  })
  const wrapper = ({ children }: PropsWithChildren) =>
    <I18nProvider i18n={i18n}><QueryClientProvider client={client}>{children}</QueryClientProvider></I18nProvider>
  return { wrapper, fetch, calls, client }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

it('only loads lists with task access, follows every cursor and orders by position then ID', async () => {
  const { wrapper, fetch, calls } = setup()
  fetch.mockResolvedValueOnce(Response.json({ items: [
    { id: list, version: 1, values: { name: 'No position' } },
    { id: second, version: 1, values: { name: 'Studio', position: 0 } },
  ], nextCursor: 'another' })).mockResolvedValueOnce(Response.json({ items: [
    { id: first, version: 1, values: { name: 'Home', position: 0, private: true } },
  ] }))
  const { result, rerender } = renderHook(enabled => useTaskLists(enabled, 'session'), { wrapper, initialProps: false })
  expect(result.current.items).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
  rerender(true)
  await waitFor(() => expect(result.current.items).toHaveLength(10))
  expect(result.current.items).toEqual([
    { id: 'inbox', label: 'Inbox' }, { id: 'all', label: 'All tasks' }, { id: 'mine', label: 'My tasks' },
    { id: 'unassigned', label: 'Unassigned' }, { id: 'today', label: 'Today' }, { id: 'week', label: 'Week' }, { id: 'overdue', label: 'Overdue' },
    { id: first, label: 'Home', group: 'personal', position: 0 }, { id: second, label: 'Studio', group: 'shared', position: 0 },
    { id: list, label: 'No position', group: 'shared' },
  ])
  const query = { fields: ['name', 'position', 'private', 'folder', 'icon', 'color'], relatedFields: ['folder.position'], limit: 200, includeAvatar: false, includeCover: false }
  const url = '/api/web/records/TaskList/query'
  expect(calls()).toEqual([{ url, body: query }, { url, body: { ...query, cursor: 'another' } }])
  rerender(false)
  expect(result.current.items).toEqual([])
})

it('keeps built-in scopes usable when list loading fails and retries from the beginning', async () => {
  const { wrapper, fetch } = setup('ru')
  fetch.mockResolvedValueOnce(failures()).mockResolvedValueOnce(Response.json({ items: [{ id: list, version: 2, values: {} }] }))
  const { result } = renderHook(() => useTaskLists(true, 'session'), { wrapper })
  await waitFor(() => expect(result.current.isError).toBe(true))
  expect(result.current.items.map(item => item.id)).toEqual(['inbox', 'all', 'mine', 'unassigned', 'today', 'week', 'overdue'])
  expect(result.current.items[0].label).toBe('Входящие')
  expect(result.current.items[3].label).toBe('Без исполнителя')
  await result.current.refetch()
  await waitFor(() => expect(result.current.items[7]).toEqual({ id: list, label: list, group: 'shared' }))
})

it('keeps readable task folders when the role cannot read list positions or icons', async () => {
  const { wrapper, fetch } = setup()
  const fields = { name: field('name'), private: field('private', 'boolean'), folder: relation('folder', 'TaskFolder') }
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('/schema')) return Response.json({ ...listSchema, fields })
    const query = JSON.parse(String(init.body))
    if (query.fields.some((name: string) => !(name in fields))) return Response.json({ error: 'invalid' }, { status: 400 })
    return Response.json({ items: [{ id: list, version: 2, values: { name: 'Studio', private: false,
      ...query.fields.includes('folder') && { folderId: first, folderName: 'Bookings' } } }] })
  })
  const { result } = renderHook(() => useTaskLists(true, 'session'), { wrapper })
  await waitFor(() => expect(result.current.lists[0]?.folder?.label).toBe('Bookings'))
  expect(result.current.order('shared')).toBeUndefined()
})

it('only enables shared record ordering in Tasks for the current writable versions and within one group', async () => {
  const { wrapper, fetch } = setup()
  const items = [
    { id: first, version: 1, values: { position: null, private: false } },
    { id: second, version: 2, values: { position: null, private: false } },
    { id: list, version: 3, values: { position: 5, private: true } },
  ]
  fetch.mockResolvedValueOnce(Response.json({ items }))
    .mockResolvedValueOnce(Response.json(listSchema))
    .mockResolvedValueOnce(Response.json({ revision: 'r', items: [
      { id: first, version: 1, actions: ['update'] }, { id: second, version: 1, actions: ['update'] },
      { id: list, version: 3, actions: ['update'] },
    ] }))
  const { result, rerender } = renderHook(inTasks => useTaskLists(true, 'session', true, catalog, {}, inTasks),
    { wrapper, initialProps: false })
  await waitFor(() => expect(result.current.lists).toHaveLength(3))
  expect(result.current.order('shared')).toBeUndefined()
  expect(fetch).toHaveBeenCalledTimes(1)
  rerender(true)
  await waitFor(() => expect(result.current.order('shared')?.canMove(first)).toBe(true))
  const shared = result.current.order('shared')!
  expect(shared.canMove(second)).toBe(false)
  expect(shared.canMove(list)).toBe(false)
  expect(shared.change(first, 1)).toBe('orderUnavailable')
  expect(shared.change(list, 0)).toEqual([])
  expect(shared.change(first, -1)).toEqual([])
  expect(result.current.order('personal')).toBeUndefined()
  expect(result.current.order('crm')).toBeUndefined()
})

it('spreads tied list positions without reversing peers and stops before the source on conflict', async () => {
  const { wrapper, fetch } = setup()
  const items = [first, second, list].map((id, i) => ({ id, version: i + 1, values: { position: 0, private: false } }))
  fetch.mockResolvedValueOnce(Response.json({ items }))
    .mockResolvedValueOnce(Response.json(listSchema))
    .mockResolvedValueOnce(Response.json({ revision: 'r', items: items.map(row => ({ ...row, actions: ['update'] })) }))
    .mockResolvedValueOnce(Response.json({ ...items[1], version: 3, values: { position: 29 } }))
    .mockResolvedValueOnce(Response.json({ error: 'conflict' }, { status: 409 }))
  const { result } = renderHook(() => useTaskLists(true, 'session', true, catalog, {}, true), { wrapper })
  await waitFor(() => expect(result.current.order('shared')?.canMove(list)).toBe(true))
  const changes = result.current.order('shared')!.change(list, 0)
  if (typeof changes === 'string') throw Error(changes)
  expect(changes).toEqual([
    { id: second, version: 2, values: { position: 29 } },
    { id: first, version: 1, values: { position: 19 } },
    { id: list, version: 3, values: { position: 9 } },
  ])
  await expect(saveTaskListOrder(changes, 'session')).rejects.toMatchObject({ status: 409 })
  expect(fetch.mock.calls.slice(3).map(([url, init]) => [url, init.method, JSON.parse(String(init.body))])).toEqual([
    ['/api/web/records/TaskList/' + second, 'PATCH', { version: 2, values: { position: 29 } }],
    ['/api/web/records/TaskList/' + first, 'PATCH', { version: 1, values: { position: 19 } }],
  ])
})

it('pages list permissions and never treats a withheld position as an empty one', async () => {
  const { wrapper, fetch } = setup()
  const folderId = '11111111-1111-4000-8000-000000000001'
  const items = Array.from({ length: 201 }, (_, i) => ({
    id: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
    version: 1, values: { private: false, ...(i < 2 && { folderId, folderName: 'Studio' }), ...(i !== 0 && { position: i }) },
  }))
  const batches: number[] = []
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('/schema')) return Response.json(listSchema)
    if (url.endsWith('/query')) return Response.json(JSON.parse(String(init.body)).cursor
      ? { items: items.slice(200) } : { items: items.slice(0, 200), nextCursor: 'next' })
    if (url.endsWith('/capabilities')) {
      const ids: string[] = JSON.parse(String(init.body)).ids
      batches.push(ids.length)
      return Response.json({ revision: 'r', items: ids.map(id => ({ id, version: 1, actions: ['update'] })) })
    }
    throw Error(url)
  })
  const { result } = renderHook(() => useTaskLists(true, 'session', true, catalog, {}, true), { wrapper })
  await waitFor(() => expect(result.current.order('shared')?.canMove(items[200].id)).toBe(true))
  expect(result.current.order('shared', folderId)).toBeUndefined()
  expect(result.current.order('shared')?.canMove(items[1].id)).toBe(false)
  expect(result.current.lists).toHaveLength(201)
  expect(batches).toEqual([200, 1])
})

it('loads the inbox in server order, opens cards by click or Enter and starts each scope at zero', async () => {
  const { wrapper, fetch, calls } = setup()
  fetch.mockResolvedValueOnce(Response.json({ items: [task], unseen: [first], nextOffset: 1, total: 2 }))
    .mockResolvedValueOnce(Response.json({ items: [{ id: second, version: 1, values: {} }] }))
    .mockResolvedValueOnce(Response.json({ items: [], total: 0 }))
    .mockResolvedValueOnce(Response.json({ items: [task] }))
    .mockResolvedValueOnce(Response.json({ items: [], total: 0 }))
  const open = vi.fn()
  const show = (scope: string) => <Tasks {...props} scope={scope} open={open} />
  const { rerender } = render(show('inbox'), { wrapper })
  fireEvent.click(await screen.findByText('Prepare notes'))
  expect(screen.queryByText('In progress')).toBeNull()
  expect(screen.getByText('New assignment')).toBeVisible()
  expect(screen.getByRole('tab', { name: 'List' })).toHaveTextContent(/^List$/)
  expect(document.querySelector('time')).toBeNull()
  scrollToEnd()
  const title = await screen.findByRole('button', { name: second })
  title.focus()
  await userEvent.keyboard('{Enter}')
  expect(open.mock.calls).toEqual([[first], [second]])
  expect(screen.getByText('Prepare notes')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'More' })).toBeNull()
  rerender(show(list))
  await screen.findByText('No tasks')
  expect(screen.queryByText('Prepare notes')).toBeNull()
  rerender(show('all'))
  await screen.findByText('Prepare notes')
  expect(screen.queryByText('New assignment')).toBeNull()
  rerender(show('overdue'))
  await screen.findByText('No tasks')
  const page = { limit: 50, offset: 0 }
  expect(calls()).toEqual([
    { scope: 'inbox', ...page }, { scope: 'inbox', limit: 50, offset: 1 },
    { scope: 'list', id: list, ...page }, { scope: 'all', ...page }, { scope: 'overdue', ...page },
  ].map(body => ({ url: '/api/web/tasks/query', body })))
})

it('keeps hidden task names and status values out of the row and its controls', async () => {
  const { wrapper, fetch } = setup()
  fetch.mockResolvedValueOnce(Response.json({ items: [
    { ...task, ruleStates: { name: { visible: false }, status: { visible: false } } },
    { id: second, version: 2, values: { name: 'Child', parentTaskId: task.id }, ruleStates: { parentTask: { visible: false } } },
  ] }))
  render(<Tasks {...props} scope="all" open={vi.fn()} />, { wrapper })
  expect((await screen.findByText('Child')).closest('li')).not.toHaveAttribute('data-parent')
  expect(screen.queryByText('Prepare notes')).toBeNull()
  expect(screen.queryByText('In progress')).toBeNull()
  expect(screen.getByRole('button', { name: task.id })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Prepare notes/ })).toBeNull()
})

it('discloses open and completed tasks independently, including cancelled work', async () => {
  const { wrapper, fetch } = setup('ru')
  fetch.mockResolvedValueOnce(Response.json({ items: [
    task,
    { id: second, version: 1, values: { name: 'Delivered', status: 'completed' } },
    { id: list, version: 1, values: { name: 'Abandoned', status: 'cancelled' } },
  ] }))
  render(<Tasks {...props} scope="all" open={vi.fn()} />, { wrapper })
  const open = await screen.findByRole('button', { name: 'Открытые', expanded: true })
  const done = screen.getByRole('button', { name: 'Завершённые', expanded: false })
  expect(screen.getByText('Prepare notes')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Delivered' })).toBeNull()
  await userEvent.click(done)
  expect(screen.getByText('Prepare notes')).toBeVisible()
  expect(screen.getByText('Delivered')).toBeVisible()
  await userEvent.click(open)
  expect(screen.queryByRole('button', { name: 'Prepare notes' })).toBeNull()
  expect(screen.getByText('Abandoned')).toBeVisible()
  expect(done).toHaveAttribute('aria-expanded', 'true')
})

it('keeps completed descendants with their accessible root until switching to the flat list', async () => {
  const { wrapper, fetch } = setup()
  fetch.mockResolvedValueOnce(Response.json({ items: [
    { id: list, version: 3, values: { name: 'Leaf', status: 'completed', parentTaskId: second } },
    { id: second, version: 2, values: { name: 'Child', status: 'cancelled', parentTaskId: first } },
    task,
    { id: member, version: 2, values: { name: 'Private link', status: 'completed', parentTaskId: first },
      relationAccess: { parentTask: { canOpen: false } } },
  ] }))
  render(<Tasks {...props} scope="all" open={vi.fn()} />, { wrapper })
  await screen.findByText('Prepare notes')
  expect(screen.getByText('Leaf').closest('li')).toHaveAttribute('aria-level', '3')
  expect(screen.queryByRole('button', { name: 'Private link' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Collapse all' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Show flat list' }))
  expect(screen.queryByRole('button', { name: 'Leaf' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Completed' }))
  expect(screen.getByText('Leaf')).toBeVisible()
  expect(screen.getByText('Child')).toBeVisible()
  expect(screen.getByText('Private link').closest('li')).not.toHaveAttribute('data-parent')
})

it('keeps a closed child in the open section while its filtered root is on another page', async () => {
  const { wrapper, fetch } = setup()
  const fields = { ...descriptor.fields, parentTask: relation('parentTask', 'Task') }
  fetch.mockImplementation(async (url, options) => {
    if (url.endsWith('/schema')) return Response.json({ ...descriptor, fields })
    if (url.endsWith('/views')) return Response.json(emptyViews)
    if (!url.endsWith('/tasks/query')) return failures()
    const { treeSections, offset } = JSON.parse(String(options.body))
    if (!treeSections) return failures()
    if (offset) return Response.json({ items: [task] })
    return Response.json({ items: [
      { id: second, version: 2, values: { name: 'Child', status: 'completed', parentTaskId: first } },
    ], treeSections: { [second]: false }, nextOffset: 1 })
  })
  render(<Tasks {...props} catalog={[{ object: 'Task', navigation: false, actions: ['read'] }]} scope="all" open={vi.fn()} />, { wrapper })
  const child = await screen.findByRole('button', { name: 'Child' })
  expect(child.closest('li')).toHaveAttribute('aria-level', '1')
  scrollToEnd()
  await screen.findByText('Prepare notes')
  expect(screen.getByRole('button', { name: 'Child' }).closest('li')).toHaveAttribute('aria-level', '2')
  expect(screen.getByRole('button', { name: 'Completed' })).toHaveAttribute('aria-expanded', 'false')
})

it('nests visible tasks across pages and changes hierarchy through the list tab without offering drag or selection', async () => {
  const { wrapper, fetch } = setup()
  fetch.mockResolvedValueOnce(Response.json({ items: [
    { ...task, values: { ...task.values, parentTaskId: second } },
  ], nextOffset: 1 })).mockResolvedValueOnce(Response.json({ items: [
    { id: second, version: 2, values: { name: 'Conference' } },
  ] }))
  render(<Tasks {...props} scope="all" open={vi.fn()} />, { wrapper })
  const item = () => screen.getByText('Prepare notes').closest('li')
  await screen.findByText('Prepare notes')
  expect(item()).not.toHaveAttribute('data-parent')
  expect(screen.getByRole('tab', { name: 'List' })).toHaveAttribute('aria-selected', 'true')
  scrollToEnd()
  await screen.findByText('Conference')
  expect(item()).toHaveAttribute('data-parent', second)
  expect(item()).not.toHaveAttribute('tabindex')
  expect(screen.queryByRole('checkbox')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  expect(screen.queryByRole('menuitem', { name: 'Single line' })).toBeNull()
  await userEvent.keyboard('{Escape}')
  expect(item()).toHaveAttribute('data-parent', second)
  fireEvent.click(screen.getByRole('button', { name: /Collapse subtasks Conference/ }))
  expect(screen.queryByText('Prepare notes')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  expect(screen.queryByRole('menuitem', { name: 'Two lines' })).toBeNull()
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Show flat list' }))
  expect(item()).not.toHaveAttribute('data-parent')
  expect(screen.queryByRole('button', { name: /Expand subtasks/ })).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('reports initial load and explicit refresh but keeps scrolling into the next task page quiet', async () => {
  const { wrapper, fetch } = setup()
  const replies: ((value: Response) => void)[] = []
  fetch.mockImplementation(() => new Promise(resolve => replies.push(resolve)))
  const { container } = render(<Tasks {...props} scope="all" open={vi.fn()} />, { wrapper })
  const progress = () => container.querySelector('[data-workspace-progress]')
  await waitFor(() => expect(replies).toHaveLength(1))
  expect(progress()).not.toBeNull()
  replies[0](Response.json({ items: [task], nextOffset: 1 }))
  await screen.findByText('Prepare notes')
  scrollToEnd()
  await waitFor(() => expect(replies).toHaveLength(2))
  expect(progress()).toBeNull()
  replies[1](Response.json({ items: [{ id: second, version: 2, values: { name: 'Conference' } }] }))
  await screen.findByText('Conference')
  await userEvent.click(screen.getByRole('button', { name: 'View options' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Refresh' }))
  await waitFor(() => expect(replies).toHaveLength(3))
  expect(progress()).not.toBeNull()
  replies[2](Response.json({ items: [task] }))
  await waitFor(() => expect(progress()).toBeNull())
})

it('retries the failed page and never falls back to all tasks on an invalid scope', async () => {
  const { wrapper, fetch, calls } = setup()
  fetch.mockResolvedValueOnce(failures()).mockResolvedValueOnce(Response.json({ items: [task], nextOffset: 5 }))
    .mockResolvedValueOnce(failures()).mockResolvedValueOnce(Response.json({ items: [{ id: second, version: 1, values: {} }] }))
  const { rerender } = render(<Tasks {...props} scope={list} open={vi.fn()} />, { wrapper })
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Prepare notes')
  scrollToEnd()
  await screen.findByRole('alert')
  expect(screen.getByText('Prepare notes')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText(second)
  expect(calls().map(call => call.body.offset)).toEqual([0, 0, 5, 5])
  rerender(<Tasks {...props} scope="unknown" open={vi.fn()} />)
  await screen.findByRole('alert')
  expect(screen.queryByText(second)).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(4)
})

const member = '00000000-0000-4000-8000-000000000004'
const field = (name: string, type = 'short_text') => ({
  type, create: true, update: true, multiple: false,
  attributes: [{ key: name, role: 'value', kind: 'text', sortable: true }],
})
const relation = (name: string, target: string) => ({
  ...field(name, 'relation'), relation: 'one', targets: [target], attributes: [
    { key: name + 'Id', role: 'id', kind: 'uuid', sortable: false },
    { key: name + 'Name', role: 'name', kind: 'text', sortable: false },
  ],
})
const descriptor = { object: 'Task', revision: 'r', maxHops: 1, titleField: 'name', fields: {
  name: field('name'), outcome: field('outcome', 'long_text'),
  status: { ...field('status', 'enum'), settings: { options: ['open', 'in_progress', 'completed', 'cancelled'] } },
  priority: { ...field('priority', 'enum'), settings: { options: [{ key: 'urgent', label: 'urgent', color: '#dc2626' }] } },
  allDay: { ...field('allDay', 'boolean'), settings: { displayMode: 'checkbox' } },
  assignee: relation('assignee', 'User'), list: relation('list', 'TaskList'), board: relation('board', 'TaskBoard'),
  predecessors: { ...relation('predecessors', 'Task'), relation: 'many', multiple: true },
} }
const catalog = ['Task', 'TaskList', 'TaskFolder'].map(object => ({
  object, navigation: object === 'Task', actions: ['read', 'create', 'update', 'relate'],
}))

it('limits custom task fields to their list or board, including related paths and unassigned tasks', () => {
  const fields = {
    name: field('name'), notes: field('notes'), brief: field('brief'), take: field('take'),
    inbox: field('inbox'), price: field('price'), hidden: field('hidden'), unknown: field('unknown'),
    parentTask: relation('parentTask', 'Task'), 'parentTask.take': field('parentTask.take'),
    artist: relation('artist', 'Person'), 'artist.name': field('artist.name'), 'artist.take': field('artist.take'),
  }
  const schema = { ...descriptor, fields, taskFieldScopes: {
    notes: 'all', brief: 'list:' + list, artist: 'list:' + list, take: 'board:' + first,
    price: 'crm:Deal', inbox: 'inbox', hidden: 'hidden', unknown: 'list:',
  } }
  const keys = (scope: string, board?: string) => Object.keys(taskFieldSchema(schema, taskFieldContext(scope, board)).fields)
  expect(keys('all')).toEqual(['name', 'notes', 'parentTask'])
  expect(keys('inbox')).toEqual(['name', 'notes', 'inbox', 'parentTask'])
  expect(keys('crm-Deal')).toEqual(['name', 'notes', 'price', 'parentTask'])
  expect(keys(list)).toEqual(['name', 'notes', 'brief', 'parentTask', 'artist', 'artist.name', 'artist.take'])
  expect(keys(list, first)).toEqual(['name', 'notes', 'brief', 'take', 'parentTask', 'artist', 'artist.name', 'artist.take'])
  expect(keys(list, second)).toEqual(keys(list))
  expect(taskFieldSchema(descriptor, {})).toBe(descriptor)
})

it('only offers global task fields through links, even from a task on the selected board', async () => {
  const { wrapper, fetch } = setup()
  const target = { ...descriptor, fields: {
    name: field('name'), notes: field('notes'), brief: field('brief'), take: field('take'), hidden: field('hidden'),
    parentTask: relation('parentTask', 'Task'),
  }, taskFieldScopes: { notes: 'all', brief: 'list:' + list, take: 'board:' + first, hidden: 'hidden' } }
  fetch.mockResolvedValue(Response.json(target))
  const linked = { ...descriptor, object: 'Deal', fields: { name: field('name'), job: relation('job', 'Task') } }
  const columns = ['name', 'job.notes', 'job.brief', 'job.take', 'job.hidden']
  const { result } = renderHook(() => {
    const root = taskFieldSchema(target, { listId: list, boardId: first })
    return {
      saved: useRelationColumns(linked, { columns }, false),
      menu: useRelatedFields(linked, [], 'job'),
      self: useRelatedFields(root, ['parentTask.take'], 'parentTask'),
    }
  }, { wrapper })
  await waitFor(() => expect(result.current.saved?.loading).toBe(false))
  expect(result.current.saved?.columns).toEqual(['name', 'job.notes'])
  expect(result.current.saved?.relatedFields).toEqual(['job.notes'])
  expect(Object.keys(result.current.menu.schema.fields)).toEqual(['name', 'job', 'job.name', 'job.notes'])
  expect(Object.keys(result.current.self.schema.fields)).toEqual([
    'name', 'notes', 'brief', 'take', 'parentTask', 'parentTask.name', 'parentTask.notes',
  ])
})

it('remembers the Gantt scale and center date independently for each task scope', async () => {
  const rows = [{ ...task, values: { ...task.values, start: '2026-03-08T11:00:00Z', end: '2026-03-08T12:00:00Z', predecessors: [] } }]
  function show(scope: string) {
    const { wrapper } = setup()
    return render(<WorkspaceStorageContext value={workspaceStorage(first)}>
      <TaskGantt {...props} scope={scope} rows={rows} grants={new Map()} catalog={[]} combined={false}
        schema={descriptor} open={vi.fn()} reload={vi.fn()} loading={false} />
    </WorkspaceStorageContext>, { wrapper })
  }
  const title = () => screen.getByRole('heading', { level: 2 }).textContent
  const all = show('all')
  await userEvent.click(await screen.findByRole('combobox', { name: 'Calendar range' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Week' }))
  const previous = title()
  fireEvent.click(await screen.findByRole('button', { name: 'Next day' }))
  await waitFor(() => expect(title()).not.toBe(previous))
  const next = title()
  all.unmount()
  const separate = show(list)
  expect(screen.getByRole('button', { name: 'Next hour' })).toBeVisible()
  separate.unmount()
  show('all')
  expect(screen.getByRole('button', { name: 'Next day' })).toBeVisible()
  expect(title()).toBe(next)
})

it('restores a task tab only after its schema is available and keeps the inbox on its own list', async () => {
  function show(scope: string, schedule = true) {
    const { wrapper, fetch } = setup()
    fetch.mockImplementation(async url => {
      if (url.endsWith('schema')) return Response.json({ ...descriptor, fields: {
        ...descriptor.fields, ...schedule && { start: field('start', 'datetime'), end: field('end', 'datetime') },
      } })
      if (url.endsWith('tasks/query')) return Response.json({ items: [] })
      throw new Error(url)
    })
    return render(<WorkspaceStorageContext value={workspaceStorage(first)}>
      <Tasks {...props} catalog={catalog} scope={scope} open={vi.fn()} />
    </WorkspaceStorageContext>, { wrapper })
  }
  const all = show('all')
  await userEvent.click(await screen.findByRole('button', { name: 'View options' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Add' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Gantt' }))
  expect(screen.getByRole('tab', { name: 'Gantt' })).toHaveAttribute('aria-selected', 'true')
  all.unmount()
  const inbox = show('inbox')
  expect(screen.getByRole('tab', { name: 'List' })).toHaveAttribute('aria-selected', 'true')
  inbox.unmount()
  const denied = show('all', false)
  await screen.findByRole('textbox', { name: 'Add task' })
  expect(screen.queryByRole('tab', { name: 'Gantt' })).toBeNull()
  expect(screen.getByRole('tab', { name: 'List' })).toHaveAttribute('aria-selected', 'true')
  denied.unmount()
  show('all')
  expect(await screen.findByRole('tab', { name: 'Gantt' })).toHaveAttribute('aria-selected', 'true')
})
const listSchema = { object: 'TaskList', revision: 'r', maxHops: 1, titleField: 'name', fields: {
  name: field('name'), private: field('private', 'boolean'), board: relation('board', 'TaskBoard'), position: field('position', 'integer'),
  sharingEnabled: field('sharingEnabled', 'boolean'), members: relation('members', 'User'), owner: relation('owner', 'User'),
  createdBy: relation('createdBy', 'User'),
} }

function taskRequests(other: (path: string, body: Record<string, unknown>, init: RequestInit) => Response | Promise<Response>,
  schema = descriptor, record: RecordRow = task, details = record) {
  const { wrapper, fetch } = setup()
  fetch.mockImplementation(async (url, init) => {
    const path = init.method + ' ' + url.slice('/api/web/'.length)
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    if (init.method !== 'GET') expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('session')
    if (path === 'GET records/Task/schema') return Response.json(schema)
    if (path === 'GET records/Task/views') return Response.json(emptyViews)
    if (path === 'GET actions') return Response.json({ items: [] })
    if (path === 'GET records/TaskList/schema') return Response.json(listSchema)
    if (path === 'POST records/Task/query' && body.id === record.id) return Response.json({ items: [details] })
    if (path === 'POST tasks/query' && !['openChildren', 'openPredecessors'].includes(body.scope)) return Response.json({ items: [record], unseen: [first] })
    if (path === 'POST records/Task/capabilities') return Response.json({
      revision: 'r', items: [{ id: first, version: 3, actions: ['read', 'update', 'relate'] }],
    })
    return other(path, body, init)
  })
  return { wrapper, fetch }
}

function loadTasks(other: Parameters<typeof taskRequests>[0], scope = 'all', schema = descriptor, record: RecordRow = task, details = record) {
  const { wrapper, fetch } = taskRequests(other, schema, record, details)
  render(<Tasks {...props} catalog={catalog} scope={scope} open={vi.fn()} />, { wrapper })
  return fetch
}
const click = async (name: string, role = 'button') => userEvent.click(await screen.findByRole(role, { name }))

it('loads the digest opened from a notification without adding a task menu section', async () => {
  const requests = loadTasks(() => Response.json({ items: [] }), 'digest')
  await waitFor(() => expect(requests.mock.calls.some(([url, init]) =>
    url.endsWith('tasks/query') && JSON.parse(String(init.body)).scope === 'digest')).toBe(true))
})

it('keeps the list, assignee, week and board tabs fixed and groups the same list without selecting a board', async () => {
  const { wrapper, fetch } = setup()
  const reads: unknown[] = []
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('records/Task/views')) return Response.json(emptyViews)
    if (url.endsWith('actions')) return Response.json({ items: [] })
    if (url.endsWith('records/Task/schema')) return Response.json({ ...descriptor, fields: {
      ...descriptor.fields, deadline: field('deadline', 'datetime'),
    } })
    if (url.endsWith('tasks/query')) {
      reads.push(JSON.parse(String(init.body)))
      return Response.json({ items: [
        { ...task, values: { ...task.values, assigneeId: member, assigneeName: 'Alex' } },
        { id: second, version: 1, values: { name: 'Write draft', assigneeId: null } },
      ] })
    }
    throw Error(url)
  })
  const catalog = [{ object: 'Task', navigation: false, actions: ['read'] }]
  render(<Tasks {...props} catalog={catalog} scope={list} open={vi.fn()} />, { wrapper })
  await screen.findByText('Prepare notes')
  expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['List', 'By assignee', 'Week', 'Boards'])
  await click('By assignee', 'tab')
  const people = await screen.findByRole('region', { name: 'Alex' })
  expect(within(people).getByText('Prepare notes')).toBeVisible()
  expect(within(screen.getByRole('region', { name: 'Unassigned' })).getByText('Write draft')).toBeVisible()
  expect(screen.queryByRole('combobox', { name: 'Group by' })).toBeNull()
  await click('View options')
  await screen.findByRole('menuitem', { name: 'Visible fields' })
  expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull()
  expect(reads).toHaveLength(2)
  for (const query of reads) {
    expect(query).toMatchObject({ scope: 'list', id: list, fields: expect.arrayContaining(['assignee']) })
    expect(query).not.toHaveProperty('boardId')
  }
  expect(fetch).toHaveBeenCalledTimes(5)
  await userEvent.keyboard('{Escape}')
  await click('Week', 'tab')
  await screen.findByRole('region', { name: 'No deadline' })
  expect(reads.at(-1)).toMatchObject({ scope: 'list', id: list, fields: expect.arrayContaining(['deadline']),
    deadlineWeek: true, weekStart: 'monday', timeZone: expect.any(String) })
  expect(screen.queryByText('Write draft')).toBeNull()
  await click('View options')
  expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull()
})

it('keeps the week tab without requesting a deadline filter when the entire field is unavailable', async () => {
  const fetch = loadTasks(() => failures(), 'all', descriptor)
  await screen.findByText('Prepare notes')
  const reads = () => fetch.mock.calls.filter(([url]) => url.endsWith('tasks/query')).length
  expect(reads()).toBe(1)
  await click('Week', 'tab')
  await screen.findByText('Deadline unavailable')
  expect(reads()).toBe(1)
})

it('keeps the status label out of the task list when column options omit the current state', async () => {
  const status = { ...descriptor.fields.status, settings: { options: ['completed'] } }
  loadTasks(() => failures(), 'all', { ...descriptor, fields: { ...descriptor.fields, status } },
    { ...task, values: { ...task.values, status: 'open' } })
  await screen.findByText('Prepare notes')
  const row = within(screen.getByRole('listitem'))
  expect(row.queryByText('Open')).toBeNull()
  expect(row.queryByText('open')).toBeNull()
})

it.each<{ field: string; values: RecordValues; allowed: string; revoked?: string }>([
  { field: 'predecessors', values: { predecessors: [{ id: second }] }, allowed: 'relate', revoked: 'assign' },
  { field: 'assignee', values: { assigneeId: member }, allowed: 'assign', revoked: 'read' },
  { field: 'assignee', values: { assigneeId: member }, allowed: 'assign' },
])('does not apply if $field rights change during preview (new grant $revoked)', async ({ field, values, allowed, revoked }) => {
  const { wrapper, fetch, calls } = setup()
  let respond!: (response: Response) => void
  fetch.mockReturnValueOnce(new Promise(resolve => { respond = resolve }))
  const reload = vi.fn()
  function Review({ permission, editable = true }: { permission: string; editable?: boolean }) {
    const plan = useTaskPlan({ ...props, schema: descriptor, loading: false, reload,
      records: new Map([[first, { ...task, ruleStates: { [field]: { editable } } }]]),
      grants: new Map([[first, { version: task.version, actions: ['update', permission] }]]),
    })
    return <><button onClick={() => plan.propose([{ id: first, version: task.version, values }])}>Start</button>{plan.feedback}</>
  }
  const { rerender } = render(<Review permission={allowed} />, { wrapper })
  await click('Start')
  rerender(<Review permission={revoked ?? allowed} editable={!!revoked} />)
  respond(Response.json({ items: [{ ...task, values: { ...task.values, ...values } }] }))
  await screen.findByRole('button', { name: 'Refresh' })
  await click('Refresh')
  expect(reload).toHaveBeenCalledOnce()
  expect(calls().map(call => call.url)).toEqual(['/api/web/tasks/preview'])
})

it('opens an inline quick task without a server draft, cancels outside and submits the whole day with Enter', async () => {
  const schema = { ...descriptor, fields: { ...descriptor.fields,
    start: field('start', 'datetime'), end: field('end', 'datetime'), duration: field('duration', 'integer'),
    deadline: field('deadline', 'datetime'), reminderMinutes: field('reminderMinutes', 'integer'),
  } }
  const written: RecordValues[] = []
  const calls = loadTasks((path, body) => {
    if (path === 'POST records/Task/drafts') return Response.json({ id: second, revision: 1, values: {} })
    if (path === 'DELETE records/Task/drafts/' + second + '?revision=1') return new Response(null, { status: 204 })
    if (path === 'PATCH records/Task/drafts/' + second) {
      written.push(body.values as RecordValues)
      return Response.json({ id: second, revision: 2, values: body.values })
    }
    expect(path).toBe('POST records/Task/drafts/' + second + '/save')
    return Response.json({ ...task, id: second })
  }, 'all', schema)
  const entry = () => screen.getByRole('textbox', { name: 'Add task' })
  await click('Add task', 'textbox')
  const title = entry()
  expect(title).toHaveFocus()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('button', { name: 'Tomorrow' })).toBeVisible()
  expect(calls.mock.calls.some(([url]) => url.endsWith('/drafts'))).toBe(false)
  fireEvent.change(title, { target: { value: 'Cancel me' } })
  fireEvent.pointerDown(document.body)
  await waitFor(() => expect(entry()).toHaveValue(''))
  expect(screen.queryByRole('button', { name: 'Tomorrow' })).toBeNull()
  expect(calls.mock.calls.some(([, init]) => init.method === 'DELETE')).toBe(true)
  await userEvent.click(entry())
  fireEvent.change(entry(), { target: { value: 'Plan' } })
  await click('Tomorrow')
  await userEvent.click(entry())
  await userEvent.keyboard('{Enter}')
  await waitFor(() => expect(entry()).toHaveValue(''))
  expect(written).toEqual([{ name: 'Plan', allDay: true, start: expect.any(String), end: expect.any(String),
    duration: expect.any(Number), reminderMinutes: 0 }])
})

it.each<{ preset: string; initial?: RecordValues; draft: Partial<TaskDraft>; create?: boolean; expected: RecordValues }>([
  { preset: 'deadline', initial: { deadline: '2026-04-01T09:00:00Z' }, draft: {}, expected: { reminderMinutes: 0 } },
  { preset: 'weekday', initial: { start: '2026-04-01T00:00:00Z', end: '2026-04-02T00:00:00Z', allDay: true },
    draft: {}, expected: { reminderMinutes: 0 } },
  { preset: 'backlog', initial: { deadline: null }, draft: {}, expected: {} },
  { preset: 'no create access', draft: {}, create: false, expected: {} },
  { preset: 'hidden timer', draft: { ruleStates: { reminderMinutes: { visible: false } } }, expected: {} },
  { preset: 'locked timer', draft: { ruleStates: { reminderMinutes: { editable: false } } }, expected: {} },
  { preset: 'existing reminder', draft: { values: { reminderMinutes: 15 } }, expected: {} },
  { preset: 'existing offsets', draft: { values: { reminderOffsets: ['60'] } }, expected: {} },
  { preset: 'server default', draft: { preview: [{ object: 'Task', id: first, values: { reminderMinutes: 10 } }] }, expected: {} },
])('checks the opened draft for a quick column preset before saving: $preset', async ({ initial, draft, create = true, expected }) => {
  const { TaskQuickEntry } = await import('./TaskEditor')
  const { wrapper, fetch } = setup()
  const model = { ...descriptor, fields: { ...descriptor.fields,
    start: field('start', 'datetime'), end: field('end', 'datetime'), deadline: field('deadline', 'datetime'),
    reminderMinutes: { ...field('reminderMinutes', 'integer'), create }, reminderOffsets: field('reminderOffsets', 'string_array'),
  } }
  let resolve!: (response: Response) => void
  const opening = new Promise<Response>(done => { resolve = done })
  fetch.mockResolvedValueOnce(Response.json(model)).mockReturnValueOnce(opening)
    .mockResolvedValueOnce(Response.json({ id: first, revision: 2, values: { name: 'Plan' } }))
    .mockResolvedValueOnce(Response.json(task))
  const preset = initial ?? { deadline: '2026-04-01T09:00:00Z' }
  render(<TaskQuickEntry {...props} compact initial={preset} />, { wrapper })
  const title = await screen.findByRole('textbox', { name: 'Add task' })
  await userEvent.type(title, 'Plan{Enter}')
  expect(fetch).toHaveBeenCalledTimes(2)
  resolve(Response.json({ id: first, revision: 1, values: {}, ...draft }))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4))
  const [, request] = fetch.mock.calls[2]
  expect(JSON.parse(String(request.body))).toEqual({ revision: 1, values: { ...preset, name: 'Plan', ...expected } })
})

it('focuses quick entry for a subtask and preserves its parent, list, board and column', async () => {
  const schema = { ...descriptor, fields: { ...descriptor.fields,
    parentTask: relation('parentTask', 'Task'), stage: relation('stage', 'TaskStage'),
  } }
  const placement = { listId: list, boardId: second, stageId: member }
  const written: RecordValues[] = []
  loadTasks((path, body) => {
    if (path === 'POST records/TaskStage/query') return Response.json({ items: [
      { id: member, version: 1, values: { boardId: second, name: 'Review' } },
    ] })
    if (path === 'POST records/TaskList/query') return Response.json({ items: [
      { id: list, version: 1, values: { boardId: second, name: 'Meetings' } },
    ] })
    if (path === 'POST records/Task/drafts') return Response.json({ id: second, revision: 1, values: {} })
    if (path === 'PATCH records/Task/drafts/' + second) {
      written.push(body.values as RecordValues)
      return Response.json({ id: second, revision: 2, values: body.values })
    }
    expect(path).toBe('POST records/Task/drafts/' + second + '/save')
    return Response.json({ ...task, id: second })
  }, 'all', schema, { ...task, values: { ...task.values, ...placement } })
  await click('Task actions · Prepare notes')
  await click('Add subtask', 'menuitem')
  const input = await screen.findByRole('textbox', { name: 'Add subtask' })
  await waitFor(() => expect(input).toHaveFocus())
  expect(screen.queryByRole('dialog')).toBeNull()
  await userEvent.keyboard('Confirm')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled())
  await userEvent.keyboard('{Enter}')
  expect(await screen.findByRole('textbox', { name: 'Add task' })).toBeVisible()
  expect(written).toEqual([{ name: 'Confirm', parentTaskId: first, ...placement }])
})

function DraftEditor({ listId }: { listId?: string }) {
  const editor = useTaskEditor(props)
  return <><button onClick={() => editor.create({ object: 'Task', initial: listId ? { listId } : {} })}>New task</button>
    {editor.content}</>
}

it('sends the rich description as a document from the full task editor', async () => {
  const schema = { ...descriptor, descriptionField: 'description', fields: { ...descriptor.fields,
    description: { ...field('description', 'rich_text'), attributes: [
      { key: 'description', role: 'value', kind: 'json', sortable: false },
    ] },
  } }
  const written: unknown[] = []
  const { wrapper } = taskRequests((path, body) => {
    if (path === 'POST records/Task/drafts') return Response.json({ id: second, revision: 1, values: {} })
    if (path === 'PATCH records/Task/drafts/' + second) {
      written.push(body.values)
      return Response.json({ id: second, revision: 2, values: body.values })
    }
    expect(path).toBe('POST records/Task/drafts/' + second + '/save')
    return Response.json({ ...task, id: second })
  }, schema)
  render(<DraftEditor />, { wrapper })
  await click('New task')
  const entry = await screen.findByRole('textbox', { name: 'Name' })
  fireEvent.change(entry, { target: { value: 'Plan' } })
  const input = await screen.findByLabelText('Description', { selector: '[role="textbox"]' })
  const editor = 'editor' in input && input.editor
  if (!(editor instanceof Editor)) throw Error('Document editor missing')
  act(() => { editor.commands.insertContent('First step') })
  await userEvent.click(entry)
  await click('Create')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(written).toEqual([{ name: 'Plan', description: { schemaVersion: 1, doc: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'First step' }] },
  ] } } }])
})

it.each(['draft', 'saved'])('uses the shared tag catalog while editing a %s task', async mode => {
  const schema = { ...descriptor, tagField: 'tags', fields: { ...descriptor.fields,
    tags: { ...field('tags', 'multi_enum'), multiple: true },
  } }
  const draft = mode === 'draft'
  const option = { key: 'pechat', label: 'Печать', active: true, color: '#64748b' }
  const items: typeof option[] = []
  let accept!: (response: Response) => void
  const creating = new Promise<Response>(resolve => { accept = resolve })
  const requests: object[] = []
  const writes: string[] = []
  loadTasks((path, body) => {
    if (path === 'GET tags') return Response.json({ version: items.length, items })
    if (path === 'POST tags') {
      requests.push(body)
      return creating
    }
    if (path === 'POST records/Task/drafts') return Response.json({ id: second, revision: 3, values: {} })
    writes.push(path)
    if (path === 'PATCH records/Task/drafts/' + second) {
      expect(body).toEqual({ revision: 3, values: { name: 'Print', tags: ['pechat'] } })
      return Response.json({ id: second, revision: 4, values: body.values })
    }
    if (path === 'POST records/Task/drafts/' + second + '/save') {
      expect(body).toEqual({ revision: 4 })
      return Response.json({ ...task, id: second })
    }
    expect(body).toEqual({ changes: [{ id: first, version: 3, values: { tags: ['pechat'] } }] })
    return Response.json({ items: [{ ...task, version: 4, values: { ...task.values, tags: ['pechat'] } }] })
  }, 'all', schema)
  if (draft) {
    await click('Add task', 'textbox')
    fireEvent.change(screen.getByRole('textbox', { name: 'Add task' }), { target: { value: 'Print' } })
  } else {
    await click('Task actions · Prepare notes')
    await click('Edit and assign', 'menuitem')
  }
  await click('Add tag')
  expect(await screen.findByRole('combobox', { name: 'Tag name' })).toHaveFocus()
  await userEvent.keyboard('Печать{Enter}')
  const submit = draft ? 'Add' : 'Save'
  await waitFor(() => expect(requests).toEqual([{ object: 'Task', id: draft ? second : first,
    ...(draft && { draftRevision: 3 }), label: 'Печать', locale: 'en' }]))
  expect(screen.getByRole('button', { name: submit })).toBeDisabled()
  if (draft) expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  else expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  items.push(option)
  accept(Response.json({ key: option.key, version: 1, items }))
  await screen.findByRole('button', { name: 'Remove tag Печать' })
  await click(submit)
  if (draft) await waitFor(() => expect(screen.getByRole('textbox', { name: 'Add task' })).toHaveValue(''))
  else await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes).toEqual(draft ? ['PATCH records/Task/drafts/' + second, 'POST records/Task/drafts/' + second + '/save'] :
    ['POST tasks/preview', 'POST tasks/apply'])
})

it.each([true, false])('moving between lists only retains a board required by the task type (pinned: %s)', async pinned => {
  const { wrapper, fetch } = setup()
  const taskTypeId = '00000000-0000-4000-8000-000000000005'
  const row = { ...task, relationAccess: { list: { canOpen: true }, board: { canOpen: true } },
    values: { ...task.values, listId: list, listName: 'Production',
      boardId: member, boardName: 'Tracking', ...(pinned && { taskTypeId }) } }
  const submitted: unknown[] = []
  const boardQueries: unknown[] = []
  fetch.mockImplementation(async (url, init) => {
    const body = init.body && JSON.parse(String(init.body))
    switch (url.slice('/api/web/'.length)) {
      case 'records/TaskBoard/schema': return Response.json({ ...listSchema, object: 'TaskBoard' })
      case 'records/TaskBoard/query':
        boardQueries.push(body)
        return Response.json({ items: [] })
      case 'records/Task/schema': return Response.json({ ...descriptor, fields: {
        ...descriptor.fields, taskType: relation('taskType', 'TaskType'),
      } })
      case 'records/Task/capabilities':
        return Response.json({ revision: 'r', items: [{ id: row.id, version: row.version, actions: ['update', 'relate'] }] })
      case 'records/TaskType/schema': return Response.json({ ...listSchema, object: 'TaskType' })
      case 'records/TaskType/query': return Response.json({ items: [{ id: taskTypeId, version: 1, values: { boardId: member, boardName: 'Tracking' } }] })
      case 'records/TaskList/schema': return Response.json(listSchema)
      case 'records/TaskList/query':
        return Response.json({ items: [{ id: second, version: 1, values: { name: 'Release' } }] })
      case 'tasks/query': return Response.json({ items: [] })
      case 'tasks/preview': return Response.json({ items: [row] })
      case 'tasks/apply':
        submitted.push(body.changes[0].values)
        return Response.json({ items: [{ ...row, version: 4, values: { ...row.values, ...body.changes[0].values } }] })
      default: return failures()
    }
  })
  function Host() {
    const editor = useTaskEditor(props)
    return <><button onClick={() => editor.show({ object: 'Task', mode: 'move', row })}>Move</button>{editor.content}</>
  }
  render(<Host />, { wrapper })
  await click('Move')
  const taskList = await screen.findByRole('group', { name: 'Task list' })
  await userEvent.click(within(taskList).getByRole('button', { name: 'Clear' }))
  await click('Task list', 'combobox')
  await click('Release', 'option')
  if (!pinned) {
    await click('Board', 'combobox')
    await waitFor(() => expect(boardQueries).toContainEqual(expect.objectContaining({
      source: { object: 'Task', id: row.id, taskPlacement: { listId: second } }, candidateField: 'board',
    })))
    await userEvent.keyboard('{Escape}')
  }
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(submitted).toEqual([{ listId: second, ...(!pinned && { boardId: null }) }])
})

it.each(['member', 'owner', 'shared', 'paused'])('creates a task with a versioned draft for an eligible assignee (%s)', async mode => {
  const paths: string[] = []
  const { wrapper } = taskRequests((path, body, init) => {
    paths.push(path)
    if (path === 'POST records/Task/drafts') {
      expect(new Headers(init.headers).get('Idempotency-Key')).toBeTruthy()
      return Response.json({ id: second, revision: 1, values: {} })
    }
    if (path === 'POST records/TaskList/query') {
      expect(body).toMatchObject({ id: list, limit: 1, fields: ['name', 'private', 'sharingEnabled', 'owner', 'createdBy', 'members'] })
      return Response.json({ items: [{ id: list, version: 2, values: {
        name: 'Team', private: mode !== 'shared', boardId: first, boardName: 'Production',
        ...(mode === 'shared' && { createdById: first }),
        ...(mode === 'paused' && { ownerId: member, sharingEnabled: false, members: [{ id: first }] }),
        ...(mode === 'owner' && { ownerId: member, createdById: first }),
        ...((mode === 'member' || mode === 'shared') && { members: [{ id: member }] }),
      } }] })
    }
    if (path === 'GET records/TaskBoard/schema') return Response.json({ ...listSchema, object: 'TaskBoard' })
    if (path === 'POST records/TaskBoard/query') {
      expect(body.source).toEqual({ object: 'Task', id: second, draftRevision: 1, taskPlacement: { listId: list } })
      expect(body.candidateField).toBe('board')
      return Response.json({ items: [{ id: first, version: 1, values: { name: 'Production' } }] })
    }
    if (path === 'POST records/User/query') {
      expect(body).toMatchObject({ candidateField: 'assignee', source: { id: second, object: 'Task', draftRevision: 1, taskPlacement: { listId: list } } })
      return Response.json({ items: [{ id: member, version: 1, values: { name: 'Anna' } }, { id: first, version: 1, values: { name: 'Ben' } }] })
    }
    if (path === 'PATCH records/Task/drafts/' + second) {
      expect(body).toEqual({ revision: 1, values: { name: 'Prepare notes', listId: list, assigneeId: member } })
      return Response.json({ id: second, revision: 2, values: body.values })
    }
    expect(path).toBe('POST records/Task/drafts/' + second + '/save')
    expect(new Headers(init.headers).get('Idempotency-Key')).toBeNull()
    expect(body).toEqual({ revision: 2 })
    return Response.json({ ...task, id: second })
  })
  render(<DraftEditor listId={list} />, { wrapper })
  await click('New task')
  fireEvent.change(await screen.findByRole('textbox', { name: 'Name' }), { target: { value: 'Prepare notes' } })
  await click('Assignee', 'combobox')
  await screen.findByRole('option', { name: 'Anna' })
  expect(screen.queryByRole('option', { name: 'Ben' })).toBeNull()
  await click('Anna', 'option')
  await click('Board', 'combobox')
  await screen.findByRole('option', { name: 'Production' })
  await userEvent.keyboard('{Escape}')
  await click('Create')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(paths).toContain('POST records/Task/drafts/' + second + '/save')
})

it('saves priority in one action and omits the separate schedule command', async () => {
  const values = { priority: 'urgent' }
  const commands: string[] = []
  loadTasks((path, body) => {
    commands.push(path)
    expect(body).toEqual({ changes: [{ id: first, version: 3, values }] })
    return Response.json({ items: [{ ...task, version: 4, values: { ...task.values, ...values } }] })
  })
  await click('Task actions · Prepare notes')
  expect(screen.queryByRole('menuitem', { name: 'Schedule and repeat' })).toBeNull()
  await click('Edit and assign', 'menuitem')
  await click('Priority', 'combobox')
  await click('Urgent', 'option')
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(commands).toEqual(['POST tasks/preview', 'POST tasks/apply'])
})

it('renders task date and priority controls without unrelated fields or captions', async () => {
  const projection = { ...descriptor, schedule: { deadline: 'deadline' }, fields: { ...descriptor.fields, deadline: field('deadline', 'datetime') } }
  const record = { ...task, values: { ...task.values, assigneeId: member, assigneeName: 'Alex Reid',
    listId: list, listName: 'Production', priority: 'urgent' } }
  loadTasks(() => failures(), 'all', projection, record)
  const checkbox = await screen.findByRole('checkbox', { name: 'Complete task · Prepare notes' })
  await waitFor(() => expect(checkbox).toBeEnabled())
  for (const name of ['In progress', 'Alex Reid', 'Production']) expect(screen.queryByText(name)).toBeNull()
  expect(screen.getByRole('button', { name: 'Dates and reminders' })).toBeEnabled()
  expect(screen.getByRole('combobox', { name: 'Priority' })).toBeEnabled()
})

it('only enables task row completion for readable, writable targets and matching row grants', () => {
  const toggle = vi.fn()
  const controls = { dark: false, text: (action: string) => action, toggle, busy: false }
  const grant = { version: task.version, actions: ['update'] }
  expect(taskLineCompletion({ ...descriptor, object: 'Order' }, task, grant, controls)).toBeUndefined()
  expect(taskLineCompletion(descriptor, { ...task, values: { name: 'Hidden' } }, grant, controls)).toBeUndefined()
  expect(taskLineCompletion(descriptor, { ...task, values: { status: 'unrecognized' } }, grant, controls)).toBeUndefined()
  expect(taskLineCompletion(descriptor, { ...task, ruleStates: { status: { visible: false } } }, grant, controls)).toBeUndefined()
  const closed = { ...descriptor.fields.status, settings: { options: ['open', { key: 'completed', active: false }] } }
  for (const control of [
    taskLineCompletion({ ...descriptor, fields: { status: closed } }, task, grant, controls),
    taskLineCompletion(descriptor, task, { ...grant, version: 2 }, controls),
    taskLineCompletion(descriptor, task, { ...grant, actions: ['read'] }, controls),
    taskLineCompletion(descriptor, task, grant, { ...controls, busy: true }),
    taskLineCompletion(descriptor, { ...task, ruleStates: { status: { editable: false } } }, grant, controls),
    taskLineCompletion(descriptor, { ...task, ruleStates: { status: { optionKeys: ['open'] } } }, grant, controls),
  ]) {
    expect(control?.disabled).toBe(true)
    control?.onChange(true)
  }
  expect(toggle).not.toHaveBeenCalled()
})

it.each([
  ['in_progress', 'Complete task', 'completed'],
  ['completed', 'Reopen task', 'open'],
  ['cancelled', 'Reopen task', 'open'],
])('uses the task row checkbox to apply a change from %s in one click', async (status, action, next) => {
  const commands: string[] = []
  const current = { ...task, values: { ...task.values, status } }
  const values = { status: next }
  loadTasks((path, body) => {
    commands.push(path)
    expect(body).toEqual({ changes: [{ id: first, version: 3, values }] })
    return Response.json({ items: [{ ...task, version: 4, values: { ...task.values, ...values } }] })
  }, 'all', descriptor, current)
  if (next === 'open') await userEvent.click(await screen.findByRole('button', { name: 'Completed' }))
  const checkbox = await screen.findByRole('checkbox', { name: action + ' · Prepare notes' })
  await waitFor(() => expect(checkbox).toBeEnabled())
  if (next === 'open') {
    expect(checkbox).toBeChecked()
    expect(checkbox.querySelector(status === 'cancelled' ? '.tabler-icon-x' : '.tabler-icon-check')).not.toBeNull()
  } else expect(checkbox).not.toBeChecked()
  await userEvent.click(checkbox)
  await waitFor(() => expect(commands).toEqual(next === 'completed' ? ['POST tasks/preview', 'POST tasks/apply'] : ['POST tasks/apply']))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('projects completion through preview and apply, rolls back on conflict and requests a missing result', async () => {
  const commands: string[] = []
  const replies: ((value: Response) => void)[] = []
  loadTasks(path => {
    commands.push(path)
    return new Promise(resolve => replies.push(resolve))
  })
  const control = await screen.findByRole('checkbox', { name: 'Complete task · Prepare notes' })
  await waitFor(() => expect(control).toBeEnabled())
  const check = () => {
    expect(control).toBeDisabled()
    expect(control).toBeChecked()
    expect(control.querySelector('.tabler-icon-check')).not.toBeNull()
    expect(control).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', { name: 'Prepare notes' })).toHaveClass('line-through')
  }
  await userEvent.click(control)
  await waitFor(() => expect(commands).toEqual(['POST tasks/preview']))
  check()
  replies[0](Response.json({ items: [{ ...task, version: 4, values: { status: 'completed' } }] }))
  await waitFor(() => expect(commands).toEqual(['POST tasks/preview', 'POST tasks/apply']))
  check()
  replies[1](Response.json({ error: 'record_version_conflict' }, { status: 409 }))
  await screen.findByRole('alert')
  await waitFor(() => expect(control).toBeEnabled())
  expect(control).not.toBeChecked()
  expect(screen.getByRole('button', { name: 'Prepare notes' })).not.toHaveClass('line-through')
  await userEvent.click(control)
  await waitFor(() => expect(commands).toEqual(['POST tasks/preview', 'POST tasks/apply', 'POST tasks/preview']))
  replies[2](Response.json({ error: 'invalid_record', issues: [{ code: 'task_outcome' }] }, { status: 400 }))
  expect(await screen.findByRole('textbox', { name: 'Result' })).toBeVisible()
  expect(control).not.toBeChecked()
})

it('checks concurrent toggles independently and stops before applying a stale version', async () => {
  const { wrapper, fetch, calls } = setup()
  const rows = [task, { ...task, id: second }]
  const replies: ((value: Response) => void)[] = []
  fetch.mockImplementation(() => new Promise(resolve => { replies.push(resolve) }))
  const release = vi.fn()
  const show = vi.fn()
  const { result } = renderHook(() => useTaskToggle({ schema: descriptor, csrfToken: props.csrfToken, show, track: () => release,
    current: id => ({ row: rows.find(row => row.id === id), grant: { version: task.version, actions: ['update'] } }) }), { wrapper })
  const toggle = (id: string, version = task.version) => result.current.toggle({ id, version, status: 'completed' })
  act(() => { toggle(first, 1); toggle(first); toggle(first); toggle(second) })
  await waitFor(() => expect(result.current.pending.size).toBe(2))
  expect(result.current.project(rows[0]).values.status).toBe('completed')
  expect(result.current.project(rows[1]).values.status).toBe('completed')
  const hidden = { ...task, ruleStates: { status: { visible: false } } }
  expect(result.current.project(hidden)).toBe(hidden)
  expect(calls().map(call => call.url)).toEqual(['/api/web/tasks/preview', '/api/web/tasks/preview'])
  const proposed = (id: string) => Response.json({ items: [{ id, version: 4, values: { ...task.values, status: 'completed' } }] })
  rows[0] = { ...task, version: 4 }
  expect(result.current.project(rows[0])).toBe(rows[0])
  replies[0](proposed(first))
  await waitFor(() => expect(result.current.failure?.error).toMatchObject({ status: 409 }))
  await waitFor(() => expect(result.current.pending.size).toBe(1))
  expect(release).toHaveBeenCalledOnce()
  replies[1](proposed(second))
  await waitFor(() => expect(calls()[2]).toMatchObject({ url: '/api/web/tasks/apply', body: { changes: [{ id: second }] } }))
  replies[2](proposed(second))
  await waitFor(() => expect(result.current.pending.size).toBe(0))
  expect(release).toHaveBeenCalledTimes(2)
  expect(show).not.toHaveBeenCalled()
})

it('keeps the task stage and requests its missing fields and result in one dialog', async () => {
  const { wrapper, fetch, calls } = setup()
  fetch.mockResolvedValueOnce(Response.json({ error: 'invalid_record', issues: [
    { code: 'required', object: 'Task', id: task.id, field: 'reference', params: { canSupply: true } }, { code: 'task_outcome' },
  ] }, { status: 400 }))
  function Move() {
    const stage = useTaskTransition({ ...props, schema: { ...descriptor, fields: {
      ...descriptor.fields, reference: { ...field('reference'), settings: { label: 'Reference' } },
    } }, allowed: () => true })
    return <><button onClick={() => stage.submit({ row: { ...task, ruleStates: { reference: { visible: false, editable: false } } }, status: 'completed',
      changes: [{ id: task.id, version: task.version, values: { stageId: second } }] })}>Move</button>{stage.feedback}</>
  }
  render(<Move />, { wrapper })
  await click('Move')
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getByRole('textbox', { name: 'Reference' })).toBeVisible()
  expect(dialog.getByRole('textbox', { name: 'Result' })).toBeVisible()
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
  expect(calls().map(item => item.url)).toEqual(['/api/web/tasks/preview'])
})

it('shares one pending command between a column and a checkbox and rechecks the destination before writing', async () => {
  const { wrapper, fetch, calls } = setup()
  let answer!: (response: Response) => void
  fetch.mockImplementation(() => new Promise(resolve => { answer = resolve }))
  const conflict = vi.fn()
  const { result, rerender } = renderHook((canMove: boolean) => ({
    stage: useTaskTransition({ ...props, schema: descriptor, allowed: () => canMove, conflict }),
    header: useTaskToggle({ ...props, schema: descriptor, show: vi.fn(),
      current: () => ({ row: task, grant: { version: task.version, actions: ['update'] } }) }),
  }), { wrapper, initialProps: true })
  const changes = [{ id: task.id, version: task.version, values: { stageId: second } }]
  const submit = () => result.current.stage.submit({ row: task, status: 'completed', changes })
  act(() => {
    submit()
    submit()
    result.current.header.toggle({ id: task.id, version: task.version, status: 'completed' })
  })
  await waitFor(() => expect(result.current.header.pending.has(task.id)).toBe(true))
  expect(result.current.header.project(task).values.status).toBe('completed')
  rerender(false)
  answer(Response.json({ items: [{ ...task, version: 4, values: { status: 'completed', stageId: second } }] }))
  await waitFor(() => expect(conflict).toHaveBeenCalledOnce())
  expect(calls()).toEqual([{ url: '/api/web/tasks/preview', body: { changes } }])
  await waitFor(() => expect(result.current.header.pending.size).toBe(0))
  expect(result.current.header.project(task)).toBe(task)
})

it('checks cancellation before writing and links to open children outside the list', async () => {
  const commands: string[] = []
  loadTasks((path, body) => {
    commands.push(path)
    if (path === 'POST tasks/preview') {
      expect(body).toEqual({ changes: [{ id: first, version: 3, values: { status: 'cancelled' } }] })
      return Response.json({ error: 'invalid_record', issues: [{ code: 'task_parent' }] }, { status: 400 })
    }
    expect(path).toBe('POST tasks/query')
    expect(body).toMatchObject({ scope: 'openChildren', id: first })
    return Response.json({ items: [{ id: second, version: 1, values: { name: 'Proofread', status: 'open' } }] })
  })
  await click('Task actions · Prepare notes')
  await click('Cancel task', 'menuitem')
  expect(await screen.findByRole('alert')).toHaveTextContent('Complete or cancel the open subtasks first.')
  expect(await screen.findByRole('link', { name: 'Proofread' })).toHaveAttribute('href', '/crm/Task/record/' + second)
  expect(screen.getByRole('checkbox', { name: 'Complete task · Prepare notes' })).not.toBeChecked()
  expect(commands).toEqual(['POST tasks/preview', 'POST tasks/query'])
})

it('opens the result editor without attempting a write for a known outcome requirement', async () => {
  const { wrapper, fetch } = setup()
  const row = { ...task, ruleStates: { status: { requiresOutcome: true } } }
  const show = vi.fn()
  const { result } = renderHook(() => useTaskToggle({ schema: descriptor, csrfToken: props.csrfToken, show,
    current: () => ({ row, grant: { version: task.version, actions: ['update'] } }) }), { wrapper })
  act(() => result.current.toggle({ id: task.id, version: task.version, status: 'completed' }))
  expect(show).toHaveBeenCalledWith({ object: 'Task', mode: 'complete', row, requireOutcome: true })
  expect(result.current.pending.size).toBe(0)
  expect(fetch).not.toHaveBeenCalled()
})

const columnSchema = { ...descriptor, fields: { ...descriptor.fields, stage: relation('stage', 'TaskStage') } }

it.each(['status', 'stageId'])('keeps the selected board and explicit %s on a compact task draft', async placement => {
  const { TaskQuickEntry } = await import('./TaskEditor')
  const { wrapper, fetch } = setup()
  const initial = { listId: list, boardId: member, [placement]: placement === 'stageId' ? second : 'in_progress' }
  const written: RecordValues[] = []
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('Task/schema')) return Response.json(initial.stageId ? columnSchema : descriptor)
    if (url.endsWith('drafts')) return Response.json({ id: first, revision: 1, values: { status: 'open' } })
    if (init.method === 'PATCH') {
      const { values } = JSON.parse(String(init.body))
      written.push(values)
      return Response.json({ id: first, revision: 2, values })
    }
    return Response.json(task)
  })
  render(<TaskQuickEntry {...props} compact initial={initial} />, { wrapper })
  await click('Add task', 'textbox')
  expect(screen.queryByRole('combobox', { name: 'Board column' })).toBeNull()
  const entry = screen.getByRole('textbox', { name: 'Add task' })
  fireEvent.change(entry, { target: { value: 'Plan' } })
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('drafts'))).toBe(true))
  await userEvent.keyboard('{Enter}')
  await waitFor(() => expect(written).toEqual([{ name: 'Plan', ...initial }]))
  expect(fetch.mock.calls.some(([url]) => /\/(TaskList|TaskStage)\//.test(url))).toBe(false)
})

it('offers the named columns of an inline task destination and requires a choice before saving', async () => {
  const { TaskQuickEntry } = await import('./TaskEditor')
  const { wrapper, fetch } = setup()
  const written: RecordValues[] = []
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('Task/schema')) return Response.json(columnSchema)
    if (url.endsWith('TaskStage/query')) {
      const { filter, cursor } = JSON.parse(String(init.body))
      expect(filter).toEqual({ field: 'board', op: 'has', value: member })
      return Response.json(cursor === 'more'
        ? { items: [{ id: second, version: 1, values: { name: 'In review' } }] }
        : { items: [{ id: list, version: 1, values: { name: 'Ready to start' } }], nextCursor: 'more' })
    }
    if (url.endsWith('drafts')) return Response.json({ id: first, revision: 1, values: { status: 'open' } })
    if (init.method === 'PATCH') {
      const { values } = JSON.parse(String(init.body))
      written.push(values)
      return Response.json({ id: first, revision: 2, values })
    }
    return Response.json(task)
  })
  render(<TaskQuickEntry {...props} initial={{ boardId: member }} />, { wrapper })
  const entry = await screen.findByRole('textbox', { name: 'Add task' })
  await userEvent.type(entry, 'Plan{Enter}')
  expect(written).toEqual([])
  await click('Board column', 'combobox')
  expect(await screen.findByRole('option', { name: 'Ready to start' })).toBeVisible()
  await click('In review', 'option')
  await userEvent.click(entry)
  await userEvent.keyboard('{Enter}')
  await waitFor(() => expect(written).toEqual([{ name: 'Plan', boardId: member, stageId: second }]))
})

it('refuses a stale task projection before allowing edits', async () => {
  const fetch = loadTasks(() => failures(), 'all', descriptor, task, { ...task, version: 4 })
  await click('Task actions · Prepare notes')
  await click('Dependencies', 'menuitem')
  await screen.findByRole('alert')
  expect(screen.queryByRole('combobox', { name: 'Blocking tasks' })).toBeNull()
  const projections = fetch.mock.calls.filter(([url]) => url.endsWith('/records/Task/query'))
  expect(projections.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { id: first, fields: ['name', 'predecessors'], limit: 1, includeAvatar: false, includeCover: false },
  ])
})

it.each([['open', 'Complete task', 'completed'], ['completed', 'Reopen task', 'open']])(
  'runs %s task menu action without another click', async (status, label, target) => {
    const commands: string[] = []
    loadTasks((path, body) => {
      commands.push(path)
      expect(body).toEqual({ changes: [{ id: first, version: 3, values: { status: target } }] })
      return Response.json({ items: [{ ...task, version: 4, values: { ...task.values, status: target } }] })
    }, 'all', descriptor, { ...task, values: { ...task.values, status } })
    if (status === 'completed') await click('Completed')
    await click('Task actions · Prepare notes')
    await click(label, 'menuitem')
    await waitFor(() => expect(commands).toEqual([...(target === 'open' ? [] : ['POST tasks/preview']), 'POST tasks/apply']))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

it('checks an off-page predecessor before completing from the menu', async () => {
  const commands: string[] = []
  loadTasks((path, body) => {
    commands.push(path)
    if (path === 'POST tasks/preview') {
      expect(body).toEqual({ changes: [{ id: first, version: 3, values: { status: 'completed' } }] })
      return Response.json({ error: 'invalid_record', issues: [{ code: 'task_dependency' }] }, { status: 400 })
    }
    expect(body).toMatchObject({ scope: 'openPredecessors', id: first })
    return Response.json({ items: [{ id: second, version: 3, values: { name: 'Review', status: 'open' } }] })
  }, 'all', descriptor, { ...task, values: { ...task.values, status: 'open' } })
  await click('Task actions · Prepare notes')
  await click('Complete task', 'menuitem')
  expect(await screen.findByRole('alert')).toHaveTextContent('Complete or cancel the blocking tasks first.')
  expect(await screen.findByRole('link', { name: 'Review' })).toHaveAttribute('href', '/crm/Task/record/' + second)
  expect(commands).toEqual(['POST tasks/preview', 'POST tasks/query'])
  expect(screen.queryByRole('dialog')).toBeNull()
})

it.each(['preview', 'apply'])('keeps a required result when a new child blocks %s and allows fresh review', async operation => {
  const commands: string[] = []
  loadTasks((path, body) => {
    commands.push(path)
    if (path === 'POST tasks/preview' || path === 'POST tasks/apply') {
      expect(body).toEqual({ changes: [{ id: first, version: 3, values: { status: 'completed', outcome: 'Printed' } }] })
      if (path === 'POST tasks/preview' && operation === 'apply') {
        return Response.json({ items: [{ ...task, version: 4, values: { status: 'completed', outcome: 'Printed' } }] })
      }
      return Response.json({ error: 'invalid_record', issues: [{ code: 'task_parent' }] }, { status: 400 })
    }
    expect(body).toMatchObject({ scope: 'openChildren', id: first })
    return Response.json({ items: [{ id: second, version: 1, values: { name: 'Proofs', status: 'open' } }] })
  }, 'all', descriptor, { ...task, ruleStates: { status: { requiresOutcome: true } } })
  const control = await screen.findByRole('checkbox', { name: 'Complete task · Prepare notes' })
  await waitFor(() => expect(control).toBeEnabled())
  await userEvent.click(control)
  const result = await screen.findByRole('textbox', { name: 'Result' })
  const preview = screen.getByRole('button', { name: 'Save' })
  expect(preview).toBeDisabled()
  fireEvent.change(result, { target: { value: '  ' } })
  expect(preview).toBeDisabled()
  fireEvent.change(result, { target: { value: 'Printed' } })
  await userEvent.click(preview)
  expect(await screen.findByRole('link', { name: 'Proofs' })).toHaveAttribute('href', '/crm/Task/record/' + second)
  expect(screen.getByRole('textbox', { name: 'Result' })).toHaveValue('Printed')
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  expect(control).not.toBeChecked()
  expect(commands).toEqual(['POST tasks/preview', ...operation === 'apply' ? ['POST tasks/apply'] : [], 'POST tasks/query'])
})

it('previews completion with the outcome and retries only the approved versions with a stable key', async () => {
  const keys: (string | null)[] = []
  const bodies: unknown[] = []
  loadTasks((path, body, init) => {
    expect(['POST tasks/preview', 'POST tasks/apply']).toContain(path)
    bodies.push(body)
    keys.push(new Headers(init.headers).get('Idempotency-Key'))
    if (bodies.length === 1) {
      expect(path).toBe('POST tasks/preview')
      expect(body).toEqual({ changes: [{ id: first, version: 3, values: { status: 'completed' } }] })
      return Response.json({ error: 'invalid_record', issues: [{ code: 'task_outcome' }] }, { status: 400 })
    }
    if (keys.length === 3) return failures()
    return Response.json({ items: [{ ...task, version: 4, values: { ...task.values, outcome: 'Done', status: 'completed' } }] })
  })
  await click('Task actions · Prepare notes')
  await click('Complete task', 'menuitem')
  fireEvent.change(await screen.findByRole('textbox', { name: 'Result' }), { target: { value: 'Done' } })
  await click('Save')
  await screen.findByRole('alert')
  await click('Retry')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const expected = { changes: [{ id: first, version: 3, values: { status: 'completed', outcome: 'Done' } }] }
  expect(bodies.slice(1)).toEqual([expected, expected, expected])
  expect(keys.slice(0, 2)).toEqual([null, null])
  expect(keys[2]).toBeTruthy()
  expect(keys[2]).toBe(keys[3])
})

it('marks only a versioned unseen task as viewed without a separate task settings menu', async () => {
  const fetch = loadTasks((path, body) => {
    expect(path).toBe('POST tasks/seen')
    expect(body).toEqual({ id: first, version: 3 })
    return new Response(null, { status: 204 })
  })
  await click('Task actions · Prepare notes')
  await click('Mark as seen', 'menuitem')
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/tasks/seen'))).toBe(true))
  expect(screen.queryByRole('button', { name: 'Task settings' })).toBeNull()
})

it('loads every visible descendant before previewing a list transfer and preserves child versions', async () => {
  const { planTaskChange, taskBranch } = await import('./task-model')
  const { fetch } = setup()
  fetch.mockResolvedValueOnce(Response.json({ items: [{ id: second, version: 7, values: { parentTaskId: first } }], nextOffset: 1 }))
    .mockResolvedValueOnce(Response.json({ items: [{ id: member, version: 5, values: { parentTaskId: second } }] }))
  fetch.mockImplementation(async () => Response.json({ items: [{ id: member, version: 5, values: { parentTaskId: second } }] }))
  const values = { listId: list, boardId: first, parentTaskId: null }
  const { changes } = planTaskChange(task, values, await taskBranch(task, 'session'))
  expect(changes).toEqual([{ id: first, version: 3, values },
    { id: second, version: 7, values: { listId: list, boardId: first } },
    { id: member, version: 5, values: { listId: list, boardId: first } }])
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([0, 1].map(offset =>
    expect.objectContaining({ scope: 'subtree', id: first, offset })))
})

it('moves a boardless parent to another list, clearing only optional boards in the branch', async () => {
  const { planTaskChange, taskBranch } = await import('./task-model')
  const { fetch } = setup()
  const type = '00000000-0000-4000-8000-000000000005'
  const row = { ...task, values: { ...task.values, listId: null, boardId: null } }
  fetch.mockResolvedValueOnce(Response.json({ items: [
    { id: second, version: 7, values: { parentTaskId: first, boardId: list } },
    { id: member, version: 5, values: { parentTaskId: second, boardId: list, taskTypeId: type } },
  ] })).mockResolvedValueOnce(Response.json({ items: [{ id: type, version: 1, values: { boardId: list } }] }))
  const branch = await taskBranch(row, 'session')
  const { changes } = planTaskChange(row, { listId: type }, branch)
  expect(changes).toEqual([
    { id: first, version: 3, values: { listId: type } },
    { id: second, version: 7, values: { listId: type, boardId: null } },
    { id: member, version: 5, values: { listId: type } },
  ])
  fetch.mockClear()
  expect(planTaskChange(row, { boardId: list }, branch).changes).toEqual([{ id: first, version: 3, values: { boardId: list } }])
  expect(fetch).not.toHaveBeenCalled()
})

it('asks which column to use for ambiguous subtasks while keeping compatible states on a preselected board', async () => {
  const { wrapper, fetch } = setup()
  const board = '00000000-0000-4000-8000-000000000005'
  const review = '00000000-0000-4000-8000-000000000006'
  const edit = '00000000-0000-4000-8000-000000000007'
  const done = '00000000-0000-4000-8000-000000000008'
  const row = { ...task, values: { ...task.values, status: 'completed', listId: null, boardId: null } }
  const child = { id: member, version: 7, values: { name: 'Vocals', status: 'in_progress', parentTaskId: first, boardId: null } }
  const proposals: unknown[] = []
  fetch.mockImplementation(async (url, init) => {
    switch (url.slice('/api/web/'.length)) {
      case 'records/Task/schema': return Response.json({ ...descriptor, fields: {
        ...descriptor.fields, stage: relation('stage', 'TaskStage'), list: { ...relation('list', 'TaskList'), create: false },
      } })
      case 'records/Task/capabilities':
        return Response.json({ revision: 'r', items: [{ id: row.id, version: row.version, actions: ['update', 'relate'] }] })
      case 'records/TaskList/schema': return Response.json(listSchema)
      case 'records/TaskList/query': return Response.json({ items: [{ id: list, version: 1, values: { name: 'Release' } }] })
      case 'records/TaskBoard/schema': return Response.json({ ...listSchema, object: 'TaskBoard' })
      case 'records/TaskBoard/query': return Response.json({ items: [{ id: board, version: 1, values: { name: 'Studio' } }] })
      case 'records/TaskStage/query': return Response.json({ items: [
        { id: review, version: 1, values: { boardId: board, name: 'Review', outcome: 'open' } },
        { id: edit, version: 1, values: { boardId: board, name: 'Editing', outcome: 'open' } },
        { id: done, version: 1, values: { boardId: board, name: 'Done', outcome: 'completed' } },
      ] })
      case 'tasks/query': return Response.json({ items: [child] })
      case 'tasks/preview': return Response.json({ items: [row, child] })
      case 'tasks/apply':
        proposals.push(JSON.parse(String(init.body)).changes)
        return Response.json({ items: [row, child] })
      default: return failures()
    }
  })
  function Host() {
    const editor = useTaskEditor(props)
    return <><button onClick={() => editor.show({ object: 'Task', mode: 'move', row, initial: { listId: list, boardId: board } })}>Move</button>{editor.content}</>
  }
  render(<Host />, { wrapper })
  await click('Move')
  const column = await screen.findByRole('combobox', { name: 'Board column · Vocals' })
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(screen.getByText('Studio')).toBeVisible()
  await userEvent.click(column)
  await click('Editing', 'option')
  await click('Save')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(proposals).toEqual([[
    { id: first, version: 3, values: { listId: list, boardId: board, stageId: done } },
    { id: member, version: 7, values: { listId: list, boardId: board, stageId: edit } },
  ]])
})

it('does not silently replace a preselected destination that was removed or conflicts with the task type', async () => {
  const { wrapper, fetch } = setup()
  const row = { ...task, values: { ...task.values, listId: list, taskTypeId: second, boardId: member } }
  fetch.mockImplementation(async url => {
    switch (url.slice('/api/web/'.length)) {
      case 'records/Task/schema': return Response.json({ ...descriptor, fields: {
        ...descriptor.fields, taskType: relation('taskType', 'TaskType'), stage: relation('stage', 'TaskStage'),
      } })
      case 'records/Task/capabilities':
        return Response.json({ revision: 'r', items: [{ id: row.id, version: row.version, actions: ['update', 'relate'] }] })
      case 'records/TaskType/schema': return Response.json({ ...listSchema, object: 'TaskType' })
      case 'records/TaskType/query': return Response.json({ items: [{ id: second, version: 1, values: { boardId: member, boardName: 'Studio' } }] })
      case 'records/TaskStage/query': return Response.json({ items: [] })
      case 'records/TaskBoard/schema': return Response.json({ ...listSchema, object: 'TaskBoard' })
      case 'records/TaskBoard/query': return Response.json({ items: [{ id: list, version: 1, values: { name: 'Release' } }] })
      default: return failures()
    }
  })
  function Host() {
    const editor = useTaskEditor(props)
    return <><button onClick={() => editor.show({ object: 'Task', mode: 'move', row, initial: { boardId: list, stageId: second } })}>Move</button>{editor.content}</>
  }
  render(<Host />, { wrapper })
  await click('Move')
  await screen.findByText('The list, board and task type must be compatible.')
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(fetch.mock.calls.some(([url]) => url.includes('/tasks/'))).toBe(false)
})

it('previews the same plan with only the conflicting task left in the booking backlog', async () => {
  const { wrapper, fetch, calls } = setup()
  const schema = { ...descriptor, fields: { ...descriptor.fields, start: field('start', 'datetime'), end: field('end', 'datetime') } }
  const values = { start: '2026-03-02T10:00:00Z', end: '2026-03-02T11:00:00Z' }
  const changes = [first, second].map(id => ({ id, version: task.version, values }))
  const rows = changes.map(change => ({ ...task, id: change.id, values: { ...task.values, ...change.values } }))
  const success = () => Response.json({ items: rows })
  fetch.mockResolvedValueOnce(Response.json({ error: 'INVALID_RECORD',
    issues: [{ object: 'Task', id: second, code: 'task_booking_busy' }] }, { status: 400 }))
    .mockResolvedValueOnce(success()).mockResolvedValueOnce(success())
  function Review() {
    const plan = useTaskPlan({ ...props, schema, loading: false, reload: vi.fn(),
      records: new Map(rows.map(row => [row.id, row])),
      grants: new Map(rows.map(row => [row.id, { version: task.version, actions: ['update', 'relate'] }])),
    })
    return <><button onClick={() => plan.propose(changes)}>Start</button>{plan.feedback}</>
  }
  render(<Review />, { wrapper })
  await click('Start')
  await click('Save in backlog')
  await waitFor(() => expect(calls()).toHaveLength(3))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const body = { changes: [changes[0], { ...changes[1], bookingBacklog: true }] }
  expect(calls()).toEqual([
    { url: '/api/web/tasks/preview', body: { changes } },
    { url: '/api/web/tasks/preview', body },
    { url: '/api/web/tasks/apply', body },
  ])
})

it('offers only eligible roles and checks the chosen booking before confirming the plan', async () => {
  const { wrapper, fetch } = setup()
  const board = '00000000-0000-4000-8000-000000000005'
  const booking = '00000000-0000-4000-8000-000000000006'
  const row = { ...task, values: { ...task.values, assigneeId: second, assigneeName: 'Alex' } }
  const change = { id: row.id, version: row.version, values: { assigneeId: member } }
  const resource = (id: string, name: string) => ({ id, version: 7,
    values: { name, kind: 'person', contactId: member }, relationAccess: { contact: { canOpen: true } } })
  const roles = [resource(first, 'Mixing'), resource(second, 'Recording'), { ...resource(list, 'Restricted'), bookingRestricted: true }]
  const applied: unknown[] = []
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('/TaskBoard/query')) return Response.json({ items: [{ id: board, version: 1, values: {
      resources: roles.map(item => ({ id: item.id, name: item.values.name, canOpen: true })),
    } }] })
    if (url.includes('/PlanningResource/')) return Response.json(roles.find(role => url.includes(role.id)))
    const body = JSON.parse(String(init.body))
    if (url.endsWith('tasks/preview') && !body.changes[0].rebook) {
      return Response.json({ error: 'INVALID_RECORD', issues: [{ object: 'Task', id: row.id, field: 'assignee',
        code: 'task_rebook', params: { boardId: board, bookingId: booking, bookingVersion: 2 } }] }, { status: 400 })
    }
    if (url.endsWith('tasks/apply')) applied.push(body)
    if (body.changes[0].rebook.performer.id === first) return Response.json({ error: 'conflict' }, { status: 409 })
    return Response.json({ items: [{ ...row, version: 4, values: { ...row.values, assigneeId: member, assigneeName: 'Anna' } }] })
  })
  function Review() {
    const plan = useTaskPlan({ ...props, schema: descriptor, loading: false, reload: vi.fn(),
      records: new Map([[row.id, row]]), grants: new Map([[row.id, { version: row.version, actions: ['update', 'assign'] }]]),
    })
    return <><button onClick={() => plan.propose([change])}>Start</button>{plan.feedback}</>
  }
  render(<Review />, { wrapper })
  await click('Start')
  await screen.findByRole('dialog', { name: 'Rebook for the new assignee' })
  expect(screen.getByRole('button', { name: 'Check and rebook' })).toBeDisabled()
  await click('Performer', 'combobox')
  expect(screen.queryByRole('option', { name: 'Restricted' })).toBeNull()
  await click('Mixing', 'option')
  await click('Check and rebook')
  await screen.findByText('The role is unavailable or the booking has changed. The original booking is unchanged.')
  expect(applied).toEqual([])
  await click('Performer', 'combobox')
  await click('Recording', 'option')
  await click('Check and rebook')
  await waitFor(() => expect(applied).toEqual([{ changes: [{ ...change, rebook: {
    booking: { id: booking, version: 2 }, performer: { id: second, version: 7 },
  } }] }]))
})

it('uses the shared task board filter on its first read and blocks an unavailable weekly filter', async () => {
  const { wrapper, fetch } = setup()
  const filter = { field: 'name', op: 'eq', value: 'Prepare notes' }
  const reads: { groupBy?: string; filter?: unknown }[] = []
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('records/Task/views')) return Response.json({ ...emptyViews,
      unavailable: ['task:week:mine'],
      items: [{ id: first, name: 'Board', version: 2, editable: false, scope: 'shared',
        taskBoard: 'task:boards:mine', display: { mode: 'board' }, filter }] })
    if (url.endsWith('actions')) return Response.json({ items: [] })
    if (url.endsWith('records/Task/schema')) return Response.json({ ...descriptor, fields: {
      ...descriptor.fields, deadline: field('deadline', 'datetime'),
    } })
    if (url.endsWith('tasks/query')) {
      reads.push(JSON.parse(String(init.body)))
      return Response.json({ items: [task] })
    }
    throw Error(url)
  })
  const catalog = [{ object: 'Task', navigation: false, actions: ['read'] }]
  render(<Tasks {...props} catalog={catalog} scope="mine" open={vi.fn()} />, { wrapper })
  await screen.findByText('Prepare notes')
  await click('Boards', 'tab')
  await waitFor(() => expect(reads.at(-1)).toMatchObject({ scope: 'mine', groupBy: 'status', filter }))
  await click('Week', 'tab')
  await screen.findByText(/The view filter is unavailable/)
  expect(reads.filter(read => read.groupBy).map(read => read.filter)).toEqual([filter])
  expect(reads[0].filter).toBeUndefined()
})

const moveTarget = { row: task, status: 'completed',
  changes: [{ id: task.id, version: task.version, values: { status: 'completed' } }] }
const checkedMove = { ...task, version: task.version + 1, values: { ...task.values, status: 'completed' } }

function pendingResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

it.each(['tasks/apply', 'presentation/kanban/move'])('shares the board preview deadline with %s and reconciles a lost response once', async route => {
  vi.useFakeTimers()
  const { client, wrapper, fetch, calls } = setup()
  const refresh = vi.spyOn(client, 'invalidateQueries')
  const saved = vi.fn()
  const checked = pendingResponse()
  const write = pendingResponse()
  fetch.mockReturnValueOnce(checked.promise).mockReturnValueOnce(write.promise)
  const board = route === 'tasks/apply' ? undefined : { acl: 1, position: { boardVersion: 7, before: second } }
  const { result } = renderHook(() => useTaskTransition({ ...props, schema: descriptor, saved, fromBoard: true,
    allowed: () => true }), { wrapper })
  const target = { ...moveTarget, board }
  await act(async () => result.current.submit(target))
  await act(async () => vi.advanceTimersByTimeAsync(4000))
  await act(async () => checked.resolve(Response.json({ items: [checkedMove] })))
  await act(async () => vi.advanceTimersByTimeAsync(5999))
  expect(calls().map(item => item.url)).toEqual(['/api/web/tasks/preview', '/api/web/' + route])
  const signal = fetch.mock.calls[1][1].signal
  expect(signal).toBe(fetch.mock.calls[0][1].signal)
  expect(signal?.aborted).toBe(false)
  expect(result.current.proposed).toBe(target)
  expect(result.current.pending.has(task.id)).toBe(true)
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(signal?.aborted).toBe(true)
  expect(result.current.proposed).toBeUndefined()
  await act(async () => write.resolve(Response.json(board ? checkedMove : { items: [checkedMove] })))
  await act(async () => vi.advanceTimersByTimeAsync(20000))
  expect(result.current.busy).toBe(false)
  expect(result.current.pending.size).toBe(0)
  expect(result.current.confirmed).toBeUndefined()
  expect(saved).not.toHaveBeenCalled()
  expect(refresh.mock.calls.filter(([filter]) => filter?.queryKey?.[1] === 'task-workspace')).toHaveLength(1)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each([true, false])('ignores a late board preview without timing out ordinary stage edits (board: %s)', async fromBoard => {
  vi.useFakeTimers()
  const { wrapper, fetch } = setup()
  const checked = pendingResponse()
  fetch.mockReturnValueOnce(checked.promise).mockResolvedValueOnce(Response.json({ items: [checkedMove] }))
  const { result } = renderHook(() => useTaskTransition({ ...props, schema: descriptor, fromBoard, allowed: () => true }), { wrapper })
  await act(async () => result.current.submit(moveTarget))
  await act(async () => vi.advanceTimersByTimeAsync(10001))
  expect(result.current.busy).toBe(!fromBoard)
  expect(result.current.proposed).toBe(fromBoard ? undefined : moveTarget)
  expect(fetch.mock.calls[0][1].signal?.aborted ?? false).toBe(fromBoard)
  await act(async () => checked.resolve(Response.json({ items: [checkedMove] })))
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(fetch).toHaveBeenCalledTimes(fromBoard ? 1 : 2)
  expect(result.current.confirmed).toBe(fromBoard ? undefined : moveTarget)
})

it('releases a confirmed task board move even if the read after the write stalls', async () => {
  vi.useFakeTimers()
  const { wrapper, fetch, client } = setup()
  vi.spyOn(client, 'invalidateQueries').mockReturnValueOnce(new Promise(() => {}))
  fetch.mockResolvedValueOnce(Response.json({ items: [checkedMove] })).mockResolvedValueOnce(Response.json({ items: [checkedMove] }))
  const saved = vi.fn()
  const { result } = renderHook(() => useTaskTransition({ ...props, schema: descriptor, saved, fromBoard: true, allowed: () => true }), { wrapper })
  await act(async () => result.current.submit(moveTarget))
  expect(saved).toHaveBeenCalledExactlyOnceWith(checkedMove)
  await act(async () => vi.advanceTimersByTimeAsync(10001))
  expect(result.current.busy).toBe(false)
  expect(result.current.pending.size).toBe(0)
  expect(result.current.proposed).toBeUndefined()
  expect(result.current.confirmed).toBe(moveTarget)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each(['resources', 'confirmation'])('bounds board rebooking %s but leaves time to choose a role', async stall => {
  vi.useFakeTimers()
  const { wrapper, fetch } = setup()
  const change = { id: task.id, version: task.version, values: { assigneeId: member } }
  const board = { id: list, version: 1, values: { resources: [{ id: second, name: 'Mixing', canOpen: true }] } }
  const role = { id: second, version: 2, values: { name: 'Mixing', kind: 'person', contactId: member },
    relationAccess: { contact: { canOpen: true } } }
  const held = pendingResponse()
  fetch.mockResolvedValueOnce(Response.json({ error: 'invalid_record', issues: [{ object: 'Task', id: task.id,
    code: 'task_rebook', params: { boardId: list, bookingId: first, bookingVersion: 1 } }] }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ items: [board] }))
    .mockReturnValueOnce(stall === 'resources' ? held.promise : Promise.resolve(Response.json(role)))
    .mockReturnValueOnce(held.promise)
  function Board() {
    const move = useTaskTransition({ ...props, schema: descriptor, fromBoard: true, allowed: () => true })
    return <><button disabled={move.busy} onClick={() => move.submit({ row: task, changes: [change] })}>Drop</button>{move.feedback}</>
  }
  render(<Board />, { wrapper })
  const drop = screen.getByRole('button', { name: 'Drop' })
  fireEvent.click(drop)
  for (let i = 0; i < 4; i++) await act(async () => vi.advanceTimersByTimeAsync(1))
  const confirm = screen.getByRole('button', { name: 'Check and rebook' })
  if (stall === 'confirmation') {
    await act(async () => vi.advanceTimersByTimeAsync(30000))
    expect(confirm).toBeEnabled()
    expect(drop).toBeDisabled()
    fireEvent.click(confirm)
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(fetch.mock.calls[3][0]).toBe('/api/web/tasks/preview')
    expect(fetch.mock.calls[3][1].signal?.aborted).toBe(false)
  } else expect(confirm).toBeDisabled()
  await act(async () => vi.advanceTimersByTimeAsync(10010))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(drop).toBeEnabled()
  expect(fetch.mock.calls.at(-1)?.[1].signal?.aborted).toBe(true)
  await act(async () => held.resolve(Response.json(stall === 'resources' ? role : { items: [checkedMove] })))
  expect(fetch.mock.calls.some(([url]) => url.endsWith('tasks/apply'))).toBe(false)
})

it('keeps a confirmed backlog choice with the manual task position and dates', async () => {
  const { wrapper, fetch, calls } = setup()
  const values = { status: 'open', start: '2030-01-01T10:00:00Z', end: '2030-01-01T11:00:00Z' }
  const changes = [{ id: task.id, version: task.version, values, bookingBacklog: true }]
  const position = { boardVersion: 7, before: second }
  const saved = { ...task, version: task.version + 1, values }
  fetch.mockResolvedValueOnce(Response.json({ items: [saved] })).mockResolvedValueOnce(Response.json(saved))
  const { result } = renderHook(() => useTaskTransition({ ...props, schema: descriptor, allowed: () => true }), { wrapper })
  act(() => result.current.submit({ row: task, changes, board: { acl: 1, position } }))
  await waitFor(() => expect(calls()).toEqual([
    { url: '/api/web/tasks/preview', body: { changes } },
    { url: '/api/web/presentation/kanban/move', body: { object: 'Task', id: task.id, version: task.version,
      groupBy: 'status', value: 'open', position, bookingBacklog: true, values: { start: values.start, end: values.end } } },
  ]))
})

it('applies the list predicate before the first task query and offers it in Configure', async () => {
  const { wrapper, fetch } = setup()
  const filter = { field: 'name', op: 'eq', value: 'Prepare notes' }
  const reads: unknown[] = []
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('/views')) return Response.json({ ...emptyViews, canCreatePersonal: true,
      unavailable: ['task:list:all'],
      items: [{ id: first, name: 'List', version: 2, editable: true, scope: 'personal', builtin: 'task:list:mine', filter }] })
    if (url.endsWith('actions')) return Response.json({ items: [] })
    if (url.endsWith('records/Task/schema')) return Response.json(descriptor)
    if (url.endsWith('tasks/query')) {
      reads.push(JSON.parse(String(init.body)))
      return Response.json({ items: [task] })
    }
    throw Error(url)
  })
  const catalog = [{ object: 'Task', navigation: false, actions: ['read'] }]
  const show = (scope: string) => <Tasks {...props} catalog={catalog} scope={scope} open={vi.fn()} />
  const view = render(show('mine'), { wrapper })
  await screen.findByText('Prepare notes')
  expect(reads).toEqual([expect.objectContaining({ scope: 'mine', filter })])
  await click('View options')
  await click('Configure', 'menuitem')
  const dialog = within(await screen.findByRole('dialog', { name: 'Configure' }))
  expect(dialog.getByRole('button', { name: 'View filter' })).toHaveAttribute('aria-pressed', 'true')
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
  view.rerender(show('all'))
  await screen.findByText(/The view filter is unavailable/)
  expect(reads).toHaveLength(1)
})

it('explains a blocked start without revealing a private predecessor', async () => {
  const { wrapper, fetch, calls } = setup()
  fetch.mockResolvedValueOnce(Response.json({ error: 'invalid_record', issues: [{ code: 'task_dependency' }] }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ items: [] }))
  const row = { ...task, values: { ...task.values, status: 'open' } }
  const changes = [{ id: row.id, version: row.version, values: { status: 'in_progress' } }]
  function Board() {
    const transition = useTaskTransition({ ...props, schema: descriptor, allowed: () => true })
    return <><button onClick={() => transition.submit({ row, status: 'in_progress', changes })}>Start</button>{transition.feedback}</>
  }
  render(<Board />, { wrapper })
  await click('Start')
  expect(await screen.findByRole('alert')).toHaveTextContent('Complete or cancel the blocking tasks first.')
  await waitFor(() => expect(calls().map(call => call.url)).toEqual(['/api/web/tasks/preview', '/api/web/tasks/query']))
  expect(screen.queryByRole('link')).toBeNull()
})

it('asks for known column inputs immediately, preserves the same draft on cancel and creates once', async () => {
  const { TaskQuickEntry } = await import('./TaskEditor')
  const { wrapper, fetch } = setup()
  const initial = { listId: list, boardId: member, stageId: second, allDay: false, reminderMinutes: 0 }
  const model = { ...columnSchema, fields: { ...columnSchema.fields,
    reminderMinutes: field('reminderMinutes', 'integer'), description: field('description', 'long_text') } }
  const writes: RecordValues[] = []
  let saves = 0
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('Task/schema')) return Response.json(model)
    if (url.endsWith('drafts')) return Response.json({ id: first, revision: 1, values: { status: 'open' } })
    if (init.method === 'PATCH') {
      const { values } = JSON.parse(String(init.body))
      writes.push(values)
      return Response.json({ id: first, revision: 2, values })
    }
    if (url.endsWith(first + '/save')) saves++
    return Response.json(task)
  })
  render(<TaskQuickEntry {...props} compact initial={initial} required={['description', 'outcome', 'allDay', 'reminderMinutes']} />, { wrapper })
  const entry = await screen.findByRole('textbox', { name: 'Add task' })
  await userEvent.type(entry, 'Plan{Enter}')
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getAllByRole('textbox')).toHaveLength(2)
  expect(dialog.queryByRole('checkbox')).toBeNull()
  expect(writes).toEqual([])
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
  expect(entry).toHaveValue('Plan')
  await userEvent.click(screen.getByRole('button', { name: /^Add$/ }))
  const fields = within(await screen.findByRole('dialog'))
  await userEvent.type(fields.getByRole('textbox', { name: 'Description' }), 'Live')
  await userEvent.type(fields.getByRole('textbox', { name: 'Result' }), 'OK')
  await userEvent.click(fields.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(saves).toBe(1))
  expect(writes).toEqual([{ ...initial, name: 'Plan', description: 'Live', outcome: 'OK' }])
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('drafts'))).toHaveLength(1)
})

it('opens the prompt immediately while a slow draft resolves and never discloses a blocked input', async () => {
  const { TaskQuickEntry } = await import('./TaskEditor')
  const { wrapper, fetch } = setup()
  let release!: (response: Response) => void
  const waiting = new Promise<Response>(resolve => { release = resolve })
  fetch.mockImplementation(async url => url.endsWith('Task/schema') ? Response.json(columnSchema) : waiting)
  render(<TaskQuickEntry {...props} compact initial={{ boardId: member, stageId: second }} required={['outcome']} />, { wrapper })
  const entry = await screen.findByRole('textbox', { name: 'Add task' })
  await userEvent.type(entry, 'Plan{Enter}')
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.queryByRole('textbox', { name: 'Result' })).toBeNull()
  release(Response.json({ id: first, revision: 1, values: {}, ruleStates: { outcome: { visible: false } } }))
  await screen.findByText('The transition requires fields you cannot edit.')
  expect(screen.queryByRole('textbox', { name: 'Result' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(entry).toHaveValue('Plan')
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each([
  { create: false, rules: {} },
  { create: true, rules: { visible: false } },
  { create: true, rules: { editable: false } },
])('keeps blocked required inputs private in list quick entry ($create, $rules)', async ({ create, rules }) => {
  const { TaskQuickEntry } = await import('./TaskEditor')
  const { wrapper, fetch } = setup()
  const model = { ...descriptor, fields: { ...descriptor.fields, outcome: { ...descriptor.fields.outcome, create } } }
  fetch.mockResolvedValueOnce(Response.json(model))
    .mockResolvedValueOnce(Response.json({ id: first, revision: 1, values: {} }))
    .mockResolvedValueOnce(Response.json({ id: first, revision: 2, values: { name: 'Plan' },
      ruleStates: { outcome: rules }, issues: [{ object: 'Task', id: first, code: 'required', field: 'outcome' }] }))
  render(<TaskQuickEntry {...props} initial={{}} />, { wrapper })
  const title = await screen.findByRole('textbox', { name: 'Add task' })
  await userEvent.type(title, 'Plan{Enter}')
  const prompt = within(await screen.findByRole('dialog'))
  expect(prompt.queryByRole('textbox')).toBeNull()
  expect(prompt.getByRole('button', { name: 'Save' })).toBeDisabled()
  await userEvent.click(prompt.getByRole('button', { name: 'Cancel' }))
  expect(title).toHaveValue('Plan')
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('rechecks the same draft after cancelling a conditional requirement and changing the title', async () => {
  const { TaskQuickEntry } = await import('./TaskEditor')
  const { wrapper, fetch } = setup()
  const draft = { id: first, revision: 1, values: {} as RecordValues }
  let saves = 0
  fetch.mockImplementation(async (url, init) => {
    if (url.endsWith('Task/schema')) return Response.json(columnSchema)
    if (url.endsWith('drafts')) return Response.json(draft)
    if (init.method === 'PATCH') {
      const { values, revision } = JSON.parse(String(init.body))
      expect(revision).toBe(draft.revision)
      Object.assign(draft.values, values)
      draft.revision++
      const issues = draft.values.name === 'Plan' ? [{ object: 'Task', id: first, field: 'outcome', code: 'required' }] : []
      return Response.json({ ...draft, issues, ruleStates: { outcome: { required: !!issues.length } } })
    }
    if (url.endsWith(first + '/save')) saves++
    return Response.json(task)
  })
  render(<TaskQuickEntry {...props} compact initial={{ boardId: member, stageId: second }} />, { wrapper })
  const title = await screen.findByRole('textbox', { name: 'Add task' })
  await userEvent.type(title, 'Plan{Enter}')
  await screen.findByRole('textbox', { name: 'Result' })
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(title).toHaveValue('Plan')
  await userEvent.type(title, ' later{Enter}')
  await waitFor(() => expect(saves).toBe(1))
  expect(draft.values.name).toBe('Plan later')
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('drafts'))).toHaveLength(1)
})

it('offers retry instead of denying access after a task editor permission request fails', async () => {
  const { wrapper, fetch } = setup()
  let checks = 0
  fetch.mockImplementation(async url => {
    if (url.endsWith('/Task/schema')) return Response.json(descriptor)
    if (url.endsWith('/Task/capabilities')) {
      if (++checks === 1) return failures()
      return Response.json({ revision: 'r', items: [{ id: first, version: task.version, actions: ['read', 'update'] }] })
    }
    return failures()
  })
  function Host() {
    const editor = useTaskEditor(props)
    return <><button onClick={() => editor.show({ object: 'Task', mode: 'changeDeadline', row: task })}>Edit</button>{editor.content}</>
  }
  render(<Host />, { wrapper })
  await click('Edit')
  await click('Retry')
  await waitFor(() => expect(checks).toBe(2))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})
