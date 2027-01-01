import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { FieldSet } from '../ui/field-presentation'
import { WorkflowNode } from './WorkflowNode'
import { translateSchema } from './schema'
import { changeGraph, saveDefinition, stepLocations, type Definition, type Graph, type Step } from './workflow-model'

const record = '3b4dafc3-e753-4841-9c64-2656fa0ca895'
const field = { create: true, update: true, type: 'short_text', multiple: false,
  attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] }
const task = { object: 'Task', revision: 'r', maxHops: 2, tagField: 'tags', fields: {
  description: { ...field, type: 'rich_text', settings: { label: 'Description' },
    attributes: [{ key: 'description', role: 'value', kind: 'json', sortable: false }] },
  tags: { ...field, type: 'multi_enum', multiple: true, settings: { options: [
    { key: 'ce32bf90', label: 'New customer', active: true }, { key: 'e331c427', label: 'VIP', active: true },
    { key: 'dc4336ad', label: 'Former', active: false },
  ] }, attributes: [{ key: 'tags', role: 'value', kind: 'text', sortable: false }] },
  category: { ...field, type: 'enum', settings: { label: 'Category', options: [
    { key: 'x001', label: 'Domestic' }, { key: 'x002', label: 'International' },
  ] }, attributes: [{ key: 'category', role: 'value', kind: 'text', sortable: true }] },
  status: { ...field, type: 'enum', settings: { options: ['open', 'in_progress', 'completed', 'cancelled'] },
    attributes: [{ key: 'status', role: 'value', kind: 'text', sortable: true }] },
  board: { ...field, type: 'relation', relation: 'one', targets: ['TaskBoard'],
    attributes: [{ key: 'boardId', role: 'id', kind: 'uuid', sortable: false }] },
  stage: { ...field, type: 'relation', relation: 'one', targets: ['TaskStage'],
    attributes: [{ key: 'stageId', role: 'id', kind: 'uuid', sortable: false }] },
  watchers: { ...field, type: 'relation_many', multiple: true, settings: { label: 'Watchers' }, relation: 'many', targets: ['User'],
    attributes: [{ key: 'watcherIds', role: 'id', kind: 'json', sortable: false }] },
  taskType: { ...field, type: 'relation', relation: 'one', targets: ['TaskType'],
    attributes: [{ key: 'taskTypeId', role: 'id', kind: 'uuid', sortable: false }] },
  quantity: { ...field, settings: { label: 'Budget' }, type: 'integer', attributes: [{ key: 'quantity', role: 'value', kind: 'integer', sortable: true }] },
  price: { ...field, type: 'decimal', attributes: [{ key: 'price', role: 'value', kind: 'decimal', sortable: true }] },
  name: field, assignee: { ...field, type: 'relation', relation: 'one', targets: ['User'],
    attributes: [{ key: 'assigneeId', role: 'id', kind: 'uuid', sortable: false },
      { key: 'assigneeName', role: 'name', kind: 'text', sortable: false }] },
} }

function mount(node: Step, api?: (path: string, init: RequestInit) => Response, scope?: (first: Step) => Graph) {
  let graph: Definition = { label: 'Workflow', object: 'Task', scope: 'record',
    ...(scope?.(node) ?? { start: 'first', nodes: { first: node } }) }
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const path = url.slice('/api/web/'.length)
    if (path === 'records/Task/schema') return Response.json(task)
    if (/^records\/(User|TaskBoard|TaskType|TaskList|TaskStage)\/schema$/.test(path)) {
      return Response.json({ object: path.split('/')[1], revision: 'r', maxHops: 2, titleField: 'name', fields: { name: field } })
    }
    if (path === 'admin/workflow-fields?object=Task') return Response.json({ revision: 'r', add: false, fields: {} })
    if (path === 'admin/workflows') return Response.json({ items: [] })
    if (!api) throw new Error('Unexpected request ' + path)
    return api(path, init)
  })
  vi.stubGlobal('fetch', fetch)
  const client = new QueryClient()
  client.setQueryData(['web', 'iam', 'auth'], { subjectId: 'owner' })
  function Inspector() {
    const [value, set] = useState(graph)
    const locations = stepLocations(value)
    const current = locations.get('first')!
    return <WorkflowNode dark={false} csrfToken="csrf" canCreate current="workflow" definition={{ ...value, ...current.graph }}
      locations={locations} schemas={new Map([['Task', translateSchema(task, 'en')]])} inherited={current.inherited}
      name="first" remove={vi.fn()} items={['Task', 'User'].map(object => ({ object, navigation: true, actions: ['read'] }))}
      change={step => {
        graph = changeGraph(value, current.graph, local => ({ ...local, nodes: { ...local.nodes, first: step } }))
        set(graph)
      }} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <FieldSet usage="admin" locale="en"><Inspector /></FieldSet>
  </QueryClientProvider></I18nProvider>)
  return { fetch, saved: () => saveDefinition(graph).nodes.first, definition: () => saveDefinition(graph) }
}

afterEach(() => vi.unstubAllGlobals())

const click = async (role: 'button' | 'combobox' | 'option', name: string) =>
  userEvent.click(await screen.findByRole(role, { name }))
function fill(name: string, value: string) {
  fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } })
}

async function suggestions(label: string) {
  const control = (await screen.findByText(label)).closest<HTMLElement>('[data-field-type=dynamicFilter]')!
  await userEvent.click(within(control).getByRole('button', { name: 'Insert field' }))
  return (await screen.findAllByRole('menuitem')).map(item => item.textContent)
}

it('offers only matching predecessor values for integer and decimal command fields', async () => {
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'create',
    values: { quantity: { json: '1' }, price: { json: '2' } } }] }, undefined, first => ({
    start: 'make', nodes: {
      make: { kind: 'command', commands: [{ object: 'Task', op: 'create' }], next: 'load' },
      load: { kind: 'read', label: 'Review estimate', object: 'Task', fields: ['quantity', 'price', 'name', 'assignee'], next: 'first' },
      first,
    },
  }))
  await screen.findByRole('combobox', { name: 'Add task field' })
  expect(await suggestions('Budget')).toEqual(['Initial record version', 'Create task 1', 'Review estimate'])
  await userEvent.hover(screen.getByRole('menuitem', { name: 'Review estimate' }))
  const budget = await screen.findByRole('menuitem', { name: 'Budget' })
  expect(within(budget.closest<HTMLElement>('[role=menu]')!).getAllByRole('menuitem').map(item => item.textContent))
    .toEqual(['Record version', 'Budget'])
  await userEvent.click(budget)
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Budget' })).toHaveValue('Review estimate.Budget'))
  await waitFor(() => expect(saved().commands?.[0].values?.quantity).toEqual({ ref: 'load.quantity' }))
  expect(await suggestions('price')).toEqual(['Review estimate'])
  await userEvent.hover(screen.getByRole('menuitem', { name: 'Review estimate' }))
  await screen.findByRole('menuitem', { name: 'price' })
  expect(screen.queryByRole('menuitem', { name: 'Budget' })).not.toBeInTheDocument()
})

it('keeps two equally named step menus separate even when their captions contain dots', async () => {
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'create',
    values: { quantity: { json: '1' } } }] }, undefined, first => ({
    start: 'before', nodes: {
      before: { kind: 'read', label: 'Review v.2', object: 'Task', fields: ['quantity'], next: 'after' },
      after: { kind: 'read', label: 'Review v.2', object: 'Task', fields: ['quantity'], next: 'first' },
      first,
    },
  }))
  await screen.findByRole('combobox', { name: 'Add task field' })
  expect(await suggestions('Budget')).toEqual(['Initial record version', 'Review v.2 1', 'Review v.2 2'])
  await userEvent.hover(screen.getByRole('menuitem', { name: 'Review v.2 2' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Budget' }))
  await waitFor(() => expect(saved().commands?.[0].values?.quantity).toEqual({ ref: 'after.quantity' }))
  expect(screen.getByRole('combobox', { name: 'Budget' })).toHaveValue('Review v.2 2.Budget')
})

it('keeps task IDs and versions separate inside a loop and pairs the selected row with its version', async () => {
  mount({ kind: 'command', commands: [{ object: 'Task', op: 'update' }] }, undefined, first => ({
    start: 'batch', nodes: {
      batch: { kind: 'read', object: 'Task', query: { limit: 50 }, fields: ['name', 'assignee'], next: 'each' },
      each: { kind: 'foreach', items: { ref: 'batch.items' }, body: { start: 'first', nodes: { first } } },
    },
  }))
  expect(await suggestions('Version')).toEqual(['Initial record version', 'Read tasks', 'Iteration index (zero-based)', 'Current item'])
  await userEvent.hover(screen.getByRole('menuitem', { name: 'Read tasks' }))
  await screen.findByRole('menuitem', { name: 'Records returned' })
  expect(screen.getByRole('menuitem', { name: 'Total matches' })).toBeVisible()
  await userEvent.keyboard('{Escape}{Escape}')
  expect(await suggestions('Record')).toEqual(['Run initiator', 'Record ID', 'Current item'])
  await userEvent.hover(screen.getByRole('menuitem', { name: 'Current item' }))
  const assignee = await screen.findByRole('menuitem', { name: 'Assignee · Record ID' })
  await userEvent.click(within(assignee.closest<HTMLElement>('[role=menu]')!).getByRole('menuitem', { name: 'Record ID' }))
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Version' })).toHaveValue('Current item.Record version'))
})

it('keeps a readable name separate from the key and removes the second operand of a presence check', async () => {
  const { saved } = mount({ kind: 'condition', condition: { operator: 'eq', left: { ref: 'context.id' }, right: { literal: record } } })
  fill('Step name', 'Has a task')
  await click('combobox', 'Condition')
  await click('option', 'Has a value')
  expect(saved()).toEqual({ kind: 'condition', label: 'Has a task', condition: { operator: 'exists', left: { ref: 'context.id' } } })
  await click('combobox', 'Condition')
  await click('option', 'Equals')
  expect(saved().condition?.right).toEqual({ literal: record })
})

it('hydrates a restore command exclusively from the trash and assigns the displayed version', async () => {
  const { saved, fetch } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'restore' }] }, path => {
    expect(path).toBe('records/Task/trash?limit=200&offset=0')
    return Response.json({ items: [{ id: record, version: 7, values: { name: 'Archived' }, deletedAt: '2026-03-24T11:25:00Z' }] })
  })
  await click('combobox', 'Record in trash')
  await click('option', 'Archived')
  expect(saved().commands).toEqual([{ object: 'Task', op: 'restore', id: { literal: record }, version: { literal: 7 } }])
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/query'))).toBe(false)
})

it('can route move conflicts to a specific reviewer without changing the task assignee', async () => {
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'update',
    values: { boardId: { json: 'null' } } }] }, path => {
    if (path === 'tags') return Response.json({ items: [], version: 1 })
    if (path === 'expressions/functions') return Response.json({ functions: [] })
    expect(path).toBe('records/User/query')
    return Response.json({ items: [{ id: record, version: 1, values: { name: 'Alex' } }] })
  })
  expect(screen.queryByRole('combobox', { name: 'Who resolves move conflicts' })).toBeNull()
  await click('button', 'Task template')
  await click('combobox', 'Who resolves move conflicts')
  await click('option', 'Choose a user')
  await click('combobox', 'Request recipient')
  await click('option', 'Alex')
  expect(saved().commands?.[0].moveResponsible).toBeUndefined()
  await click('button', 'Apply')
  expect(saved().commands?.[0].moveResponsible).toEqual({ literal: record })
  expect(saved().commands?.[0].values).toEqual({ boardId: { literal: null } })
  await click('button', 'Task template')
  await click('combobox', 'Who resolves move conflicts')
  await click('option', 'Task assignee or author')
  await click('button', 'Apply')
  expect(saved().commands?.[0].moveResponsible).toBeUndefined()
})

it('writes only the ID attribute when assigning a new task', async () => {
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'create' }] }, path => {
    expect(path).toBe('records/User/query')
    return Response.json({ items: [{ id: record, version: 3, values: { name: 'Alex' } }] })
  })
  await click('combobox', 'Add task field')
  await click('option', 'Assignee')
  await click('combobox', 'Assignee')
  await click('option', 'Alex')
  expect(saved().commands?.[0].values).toEqual({ assigneeId: { literal: record } })
})

it('shows catalog labels for single and multiple choices while retaining their stored keys', async () => {
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'create',
    values: { tags: { json: '["e331c427","dc4336ad"]' }, category: { literal: 'x001' } } }] })
  expect(await screen.findByRole('combobox', { name: 'Category' })).toHaveTextContent('Domestic')
  await click('combobox', 'Category')
  await click('option', 'International')
  await screen.findByRole('button', { name: 'Remove Former' })
  await click('combobox', 'Tags')
  expect(screen.queryByRole('option', { name: 'Former' })).toBeNull()
  await click('option', 'New customer')
  expect(saved().commands?.[0].values).toEqual({
    category: { literal: 'x002' }, tags: { literal: ['e331c427', 'dc4336ad', 'ce32bf90'] },
  })
  expect(document.body).not.toHaveTextContent('ce32bf90')
})

it('offers a single named option when testing membership in a list of tags', async () => {
  const { saved } = mount({ kind: 'condition', condition: { operator: 'contains',
    left: { ref: 'load.tags' }, right: { literal: 'ce32bf90' } } }, undefined, first => ({
    start: 'load', nodes: { load: { kind: 'read', object: 'Task', fields: ['tags'], next: 'first' }, first },
  }))
  expect(await screen.findByRole('combobox', { name: 'Compare with' })).toHaveTextContent('New customer')
  await click('combobox', 'Compare with')
  await click('option', 'VIP')
  expect(saved().condition?.right).toEqual({ literal: 'e331c427' })
})

it('resolves a loop row status using the queried schema', async () => {
  const { definition } = mount({ kind: 'condition', condition: { operator: 'eq', left: { ref: 'loop.item.status' } } },
    undefined, first => ({ start: 'load', nodes: {
      load: { kind: 'read', object: 'Task', query: { limit: 50 }, fields: ['status'], next: 'each' },
      each: { kind: 'foreach', items: { ref: 'load.items' }, body: { start: 'first', nodes: { first } } },
    } }))
  await click('combobox', 'Compare with')
  await click('option', 'In progress')
  expect(definition().nodes.each.body!.nodes.first.condition?.right).toEqual({ literal: 'in_progress' })
})

it('resolves the board comparison from the read relation target', async () => {
  const { saved } = mount({ kind: 'condition', condition: { operator: 'eq', left: { ref: 'load.board.id' } } },
    path => {
      expect(path).toBe('records/TaskBoard/query')
      return Response.json({ items: [{ id: record, version: 1, values: { name: 'Dispatch' } }] })
    }, first => ({ start: 'load', nodes: {
      load: { kind: 'read', object: 'Task', fields: ['board'], next: 'first' }, first,
    } }))
  await click('combobox', 'Compare with')
  await click('option', 'Dispatch')
  expect(saved().condition?.right).toEqual({ literal: record })
})

it('keeps the query and record picker independent when switching read mode', async () => {
  const { saved } = mount({ kind: 'read', object: 'Task', query: { limit: 50, sort: [{ field: 'name' }] } })
  await screen.findByRole('textbox', { name: 'Maximum records' })
  fill('Maximum records', '12')
  fill('Skip records', '9')
  await click('combobox', 'Read mode')
  await click('option', 'One record')
  expect(saved().query).toBeUndefined()
  await click('combobox', 'Read mode')
  await click('option', 'Record list')
  expect(saved().query).toEqual({ limit: 12, offset: 9, sort: [{ field: 'name' }] })
})

it('distinguishes a task in the backlog from any source board', async () => {
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'update', id: { ref: 'context.id' } }] })
  await click('combobox', 'Check source board')
  await click('option', 'Backlog')
  expect(saved().commands?.[0].taskSource).toEqual({ boardId: { literal: null } })
  await click('combobox', 'Check source board')
  await click('option', 'Any board')
  expect(saved().commands?.[0].taskSource).toBeUndefined()
})

it('offers a compatible type and status directly on a new update task step', async () => {
  const typeId = 'cfc61e51-75c5-45a1-9ae3-e87d793cd3f9'
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'update' }] }, (path, init) => {
    if (path === 'records/TaskBoard/query') return Response.json({ items: [{ id: record, version: 1, values: { name: 'Dispatch' } }] })
    if (path === 'records/TaskStage/query') return Response.json({ items: [] })
    expect(path).toBe('records/TaskType/query')
    expect(JSON.parse(String(init.body)).filter.args).toContainEqual({ field: 'board', op: 'has', value: record })
    return Response.json({ items: [{ id: typeId, version: 3, values: { name: 'Delivery' } }] })
  })
  await click('combobox', 'Destination board')
  await click('option', 'Task board')
  await click('combobox', 'Task board')
  await click('option', 'Dispatch')
  await click('combobox', 'Task type')
  await click('option', 'Delivery')
  await click('combobox', 'Task stage')
  await click('option', 'In progress')
  expect(saved().commands?.[0].values).toEqual({ boardId: { literal: record }, taskTypeId: { literal: typeId }, status: { literal: 'in_progress' } })
})

it('hydrates named relation members and saves the command as record links', async () => {
  const other = '3b4dafc3-e753-4841-9c64-2656fa0ca896'
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'create',
    values: { watchers: { json: JSON.stringify([{ id: record }]) } } }] }, (path, init) => {
    expect(path).toBe('records/User/query')
    return Response.json({ items: JSON.parse(String(init.body)).id ? [{ id: record, version: 1, values: { name: 'Alex' } }]
      : [{ id: other, version: 1, values: { name: 'Alice' } }] })
  })
  await screen.findByText('Alex')
  await click('combobox', 'Watchers')
  await click('option', 'Alice')
  expect(saved().commands?.[0].values?.watchers).toEqual({ literal: [{ id: record }, { id: other }] })
})

it('uses the selected board’s columns instead of statuses and resets incompatible choices', async () => {
  const stage = 'cfc61e51-75c5-45a1-9ae3-e87d793cd3f9'
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Task', op: 'update',
    values: { status: { literal: 'open' } }, moveResponsible: { ref: 'context.actor' } }] }, (path, init) => {
    if (path === 'records/TaskBoard/query') return Response.json({ items: [{ id: record, version: 1, values: { name: 'Dispatch' } }] })
    expect(path).toBe('records/TaskStage/query')
    expect(JSON.parse(String(init.body)).filter).toEqual({ field: 'board', op: 'has', value: record })
    return Response.json({ items: [{ id: stage, version: 1, values: { name: 'Packaging' } }] })
  })
  await click('combobox', 'Destination board')
  await click('option', 'Task board')
  await click('combobox', 'Task board')
  await click('option', 'Dispatch')
  await click('combobox', 'Task stage')
  expect(screen.queryByRole('option', { name: 'Open' })).toBeNull()
  await click('option', 'Packaging')
  expect(saved().commands?.[0].values).toEqual({ boardId: { literal: record }, stageId: { literal: stage } })
  await click('combobox', 'Resolve move conflicts')
  await click('option', 'Ask the initiator immediately')
  expect(saved().delivery).toBe('inline')
  expect(saved().commands?.[0].moveResponsible).toBeUndefined()
  expect(screen.queryByRole('combobox', { name: 'Who resolves move conflicts' })).toBeNull()
  await click('combobox', 'Destination board')
  await click('option', 'Backlog')
  expect(saved().commands?.[0].values).toEqual({ boardId: { literal: null } })
  await click('combobox', 'Destination board')
  await click('option', 'Leave board unset')
  expect(saved().delivery).toBeUndefined()
})

it.each([
  { events: ['update'], fields: ['status'] },
  { conditions: [{ events: ['update'], fields: ['status'] }, { events: ['relate'] }] },
])('selects HTTP fields independently of the trigger and sends only the active mode %#', async trigger => {
  const { saved, definition } = mount({ kind: 'http', destination: record, with: { note: { ref: 'input.note' } } },
    undefined, first => ({ start: 'first', nodes: { first }, trigger }))
  await click('combobox', 'Request body')
  await click('option', 'Selected fields (JSON)')
  await click('combobox', 'Fields to send')
  await click('option', 'Budget')
  await userEvent.keyboard('{Escape}')
  expect(saved()).toEqual({ kind: 'http', destination: record, http: { bodyMode: 'fields', bodyFields: ['quantity'] } })
  expect(definition().trigger).toEqual(trigger)
  await click('combobox', 'Request body')
  await click('option', 'Changes only (JSON)')
  expect(saved().http).toEqual({ bodyMode: 'changes' })
  await click('combobox', 'Request body')
  await click('option', 'Entire record (JSON)')
  expect(saved().http).toEqual({ bodyMode: 'record' })
  await click('combobox', 'Request body')
  await click('option', 'Selected fields (JSON)')
  expect(saved().http?.bodyFields).toEqual(['quantity'])
})

it('offers full or selected HTTP fields for a record button without a changes option', async () => {
  const { saved } = mount({ kind: 'http', destination: record }, undefined, first =>
    ({ start: 'first', nodes: { first }, placements: ['button'] }))
  await click('combobox', 'Request body')
  expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual([
    'No body', 'Custom body', 'Entire record (JSON)', 'Selected fields (JSON)',
  ])
  await click('option', 'No body')
  expect(saved()).toEqual({ kind: 'http', destination: record, http: { bodyMode: 'none' } })
})

it('keeps the HTTP body modes exclusive while reusing the destination and request headers', async () => {
  const { saved } = mount({ kind: 'http', destination: record, with: { note: { ref: 'input.note' } } })
  fill('Timeout in seconds (1–8)', '3')
  await click('combobox', 'Add HTTP header')
  await click('option', 'Content-Language')
  fill('Content-Language', 'en-US')
  await click('combobox', 'Body format')
  await click('option', 'Entire JSON value')
  fill('JSON value', '["A","B"]')
  const http = { timeoutSeconds: 3, headers: { 'Content-Language': { literal: 'en-US' } } }
  expect(saved()).toEqual({ kind: 'http', destination: record, http: { ...http, body: { literal: ['A', 'B'] } } })
  await click('combobox', 'Body format')
  await click('option', 'JSON properties')
  expect(saved()).toEqual({ kind: 'http', destination: record, http, with: { note: { ref: 'input.note' } } })
})

it('keeps direct requests isolated from signed subscriptions and restores each mode', async () => {
  const origin = 'https://receiver.example.org'
  const signed = { kind: 'http', destination: record, with: { note: { ref: 'input.note' } } } as const
  const { saved } = mount(signed, path => {
    expect(path).toBe('admin/workflows/http-origins')
    return Response.json({ origins: [origin] })
  })
  await click('combobox', 'Delivery method')
  await click('option', 'Direct HTTPS request')
  await click('combobox', 'Approved origin')
  await click('option', origin)
  await click('combobox', 'HTTP method')
  await click('option', 'PATCH')
  fill('Path starting with / or full URL on the selected server', '/invoices')
  fill('Timeout in seconds (1–10)', '10')
  await click('button', 'Add HTTP header')
  fill('HTTP header', 'X-Workflow-Trace')
  fill('Header value', 'review')
  await click('combobox', 'Request body')
  await click('option', 'Custom body')
  await click('combobox', 'Body format')
  await click('option', 'JSON properties')
  fill('JSON key', 'invoice-name')
  fill('Property value', 'Draft')
  const direct = { kind: 'http', http: {
    method: 'PATCH', origin, url: { literal: '/invoices' }, timeoutSeconds: 10,
    headerEntries: [{ key: { literal: 'X-Workflow-Trace' }, value: { literal: 'review' } }],
    bodyEntries: [{ key: { literal: 'invoice-name' }, value: { literal: 'Draft' } }],
  } }
  expect(saved()).toEqual(direct)
  await click('combobox', 'Delivery method')
  await click('option', 'Signed delivery to a subscription')
  expect(saved()).toEqual(signed)
  await click('combobox', 'Delivery method')
  await click('option', 'Direct HTTPS request')
  expect(saved()).toEqual(direct)
})

it('assigns inline forms to the initiator and restores the explicit recipient for an assignment', async () => {
  const { saved } = mount({ kind: 'form', assignee: { ref: 'input.person' }, form: { answer: { kind: 'text' } } })
  await click('combobox', 'Form delivery')
  await click('option', 'Prompt the initiator')
  expect(saved().delivery).toBe('inline')
  expect(saved().assignee).toBeUndefined()
  await click('combobox', 'Form delivery')
  await click('option', 'Send an assignment')
  expect(saved().assignee).toEqual({ ref: 'input.person' })
})

it('creates an unpublished child with inputs and links it without saving or navigating away from the parent', async () => {
  const children: Definition[] = []
  const { saved } = mount({ kind: 'call', with: { note: { ref: 'input.note' } } }, (path, init) => {
    expect(path).toMatch(/^admin\/workflows\/wf[a-f\d]{32}$/)
    if (init.method === 'GET') return Response.json({ revision: 1, published: 0, definition: children[0] })
    expect(init.method).toBe('PUT')
    const { revision, definition } = JSON.parse(String(init.body))
    expect(revision).toBe(0)
    children.push(definition)
    return Response.json({ revision: 1, published: 0, definition })
  })
  await click('button', 'New subprocess')
  fill('Subprocess name', 'Prepare')
  await click('button', 'Create subprocess')
  await waitFor(() => expect(saved().process).toMatch(/^wf[a-f\d]{32}$/))
  expect(children).toEqual([{ label: 'Prepare', object: 'Task', scope: 'object', start: '', nodes: {}, parameters: { note: { kind: 'text' } } }])
  await screen.findByRole('combobox', { name: 'Note' })
  expect(screen.queryByRole('textbox', { name: 'Input name' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Open child process' })).toHaveAttribute('href', '/crm/workflows/' + saved().process)
})

it('publishes a service field with external access off by default and binds it to the update', async () => {
  const submitted: unknown[] = []
  const { saved } = mount({ kind: 'command', commands: [{ object: 'Note', op: 'update' }] }, (path, init) => {
    if (path === 'records/Note/schema') return Response.json({ object: 'Note', revision: 'r', maxHops: 2, fields: { name: field } })
    if (path === 'admin/workflow-fields?object=Note') return Response.json({
      revision: 'r' + submitted.length, add: true, fields: submitted.length ? { marker: { ...field,
        attributes: [{ key: 'marker', role: 'value', kind: 'text', sortable: false }] } } : {},
    })
    expect(path).toBe('admin/workflow-fields')
    expect(init.method).toBe('POST')
    submitted.push(JSON.parse(String(init.body)))
    return Response.json({ revision: 'r1' })
  })
  await click('button', 'New service field')
  fireEvent.click(screen.getByText('For integrations'))
  fill('Service field key', 'assigneeName')
  expect(screen.getByRole('button', { name: 'Create service field' })).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('Invalid field key')
  fill('Service field key', 'marker')
  expect(screen.getByRole('switch', { name: 'Publish in the external API' })).not.toBeChecked()
  await click('button', 'Create service field')
  await screen.findByRole('textbox', { name: 'marker' })
  expect(submitted).toEqual([{ object: 'Note', revision: 'r0', key: 'marker', type: 'short_text', publishExternal: false }])
  fill('marker', 'ready')
  expect(saved().commands?.[0].values).toEqual({ marker: { literal: 'ready' } })
})

it('spaces signed HTTP requests only while rate limiting is enabled', async () => {
  const { saved } = mount({ kind: 'http', destination: record })
  const limit = screen.getByRole('switch', { name: 'Rate limit' })
  expect(limit).not.toBeChecked()
  expect(screen.queryByRole('textbox', { name: 'Requests' })).toBeNull()
  await userEvent.click(limit)
  fill('Requests', '8')
  await click('combobox', 'Period')
  await click('option', 'Hour')
  expect(saved().http?.rateLimit).toEqual({ requests: 8, period: 'hour' })
  await userEvent.click(limit)
  expect(screen.queryByRole('combobox', { name: 'Period' })).toBeNull()
  expect(saved().http?.rateLimit).toBeUndefined()
})

it('batches selected records independently of the HTTP rate limit', async () => {
  const { saved } = mount({ kind: 'http', destination: record }, undefined, first =>
    ({ start: 'first', nodes: { first }, placements: ['button'], scope: 'selection' }))
  const batch = screen.getByRole('switch', { name: 'Batch delivery' })
  expect(batch).not.toBeChecked()
  expect(batch).toBeDisabled()
  expect(screen.queryByRole('textbox', { name: 'Batch size' })).toBeNull()
  await click('combobox', 'Request body')
  expect(screen.queryByRole('option', { name: 'Changes only (JSON)' })).toBeNull()
  await click('option', 'Entire record (JSON)')
  await userEvent.click(batch)
  fill('Batch size', '12')
  expect(saved().http).toEqual({ bodyMode: 'record', batchSize: 12 })
  await userEvent.click(screen.getByRole('switch', { name: 'Rate limit' }))
  await userEvent.click(batch)
  expect(saved().http).toEqual({ bodyMode: 'record', rateLimit: { requests: 1, period: 'second' } })
  await userEvent.click(batch)
  await click('combobox', 'Request body')
  await click('option', 'No body')
  expect(saved().http).toEqual({ bodyMode: 'none', rateLimit: { requests: 1, period: 'second' } })
})

it('enables block editing and saves text-only substitutions in the task template', async () => {
  const { saved } = mount({ kind: 'approval', delivery: 'inline' }, path => Response.json(path === 'tags' ? { version: 1, items: [] } : { functions: [] }))
  await click('button', 'Task template')
  const dialog = within(await screen.findByRole('dialog', { name: 'Task template' }))
  await dialog.findByRole('textbox', { name: 'Description' }, { timeout: 3000 })
  expect(dialog.getByLabelText('Move block')).toBeInTheDocument()
  fill('Task title', 'For {context.actor}')
  await click('button', 'Apply')
  expect(saved().task).toEqual({ title: 'For {context.actor}', template: true, fields: {} })
})
