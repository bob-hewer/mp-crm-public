import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { FieldSet } from '../ui/field-presentation'
import { WorkflowNode } from './WorkflowNode'
import { changeGraph, saveDefinition, stepLocations, type Definition, type Graph, type Step } from './workflow-model'

const record = '3b4dafc3-e753-4841-9c64-2656fa0ca895'
const field = { create: true, update: true, type: 'short_text', multiple: false,
  attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] }
const task = { object: 'Task', revision: 'r', maxHops: 2, fields: {
  quantity: { ...field, type: 'integer', attributes: [{ key: 'quantity', role: 'value', kind: 'integer', sortable: true }] },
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
      locations={locations} schemas={new Map([['Task', task]])} inherited={current.inherited}
      name="first" remove={vi.fn()} items={['Task', 'User'].map(object => ({ object, navigation: true, actions: ['read'] }))}
      change={step => {
        graph = changeGraph(value, current.graph, local => ({ ...local, nodes: { ...local.nodes, first: step } }))
        set(graph)
      }} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <FieldSet usage="admin" locale="en"><Inspector /></FieldSet>
  </QueryClientProvider></I18nProvider>)
  return { fetch, saved: () => saveDefinition(graph).nodes.first }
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
      load: { kind: 'read', object: 'Task', fields: ['quantity', 'price', 'name', 'assignee'], next: 'first' },
      first,
    },
  }))
  await screen.findByRole('combobox', { name: 'Add task field' })
  expect(await suggestions('quantity')).toEqual(['Initial record version', 'make.version', 'load.version', 'load.quantity'])
  await userEvent.click(screen.getByRole('menuitem', { name: 'load.quantity' }))
  await waitFor(() => expect(saved().commands?.[0].values?.quantity).toEqual({ ref: 'load.quantity' }))
  expect(await suggestions('price')).toEqual(['load.price'])
})

it('keeps task IDs and versions separate inside a loop and pairs the selected row with its version', async () => {
  mount({ kind: 'command', commands: [{ object: 'Task', op: 'update' }] }, undefined, first => ({
    start: 'batch', nodes: {
      batch: { kind: 'read', object: 'Task', query: { limit: 50 }, fields: ['name', 'assignee'], next: 'each' },
      each: { kind: 'foreach', items: { ref: 'batch.items' }, body: { start: 'first', nodes: { first } } },
    },
  }))
  expect(await suggestions('Version')).toEqual(['Initial record version', 'batch.count', 'batch.total', 'Iteration index (zero-based)', 'loop.item.version'])
  await userEvent.keyboard('{Escape}')
  expect(await suggestions('Record ID')).toEqual(['Run initiator', 'Record ID', 'loop.item.id', 'loop.item.assignee.id'])
  await userEvent.click(screen.getByRole('menuitem', { name: 'loop.item.id' }))
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Version' })).toHaveValue('loop.item.version'))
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
    expect(path).toBe('records/User/query')
    return Response.json({ items: [{ id: record, version: 1, values: { name: 'Alex' } }] })
  })
  await click('combobox', 'Who resolves move conflicts')
  await click('option', 'Choose a user')
  await click('combobox', 'Request recipient')
  await click('option', 'Alex')
  expect(saved().commands?.[0].moveResponsible).toEqual({ literal: record })
  expect(saved().commands?.[0].values).toEqual({ boardId: { literal: null } })
  await click('combobox', 'Who resolves move conflicts')
  await click('option', 'Task assignee or author')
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

it('keeps the HTTP body modes exclusive while reusing the destination and request headers', async () => {
  const { saved } = mount({ kind: 'http', destination: record, with: { note: { ref: 'input.note' } } })
  fill('Timeout in seconds (1–8)', '3')
  await click('combobox', 'Add HTTP header')
  await click('option', 'Content-Language')
  fill('Content-Language', 'en-US')
  await click('combobox', 'Request body')
  await click('option', 'Entire JSON value')
  fill('JSON value', '["A","B"]')
  const http = { timeoutSeconds: 3, headers: { 'Content-Language': { literal: 'en-US' } } }
  expect(saved()).toEqual({ kind: 'http', destination: record, http: { ...http, body: { literal: ['A', 'B'] } } })
  await click('combobox', 'Request body')
  await click('option', 'JSON properties')
  expect(saved()).toEqual({ kind: 'http', destination: record, http, with: { note: { ref: 'input.note' } } })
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
  expect(children).toEqual([{ label: 'Prepare', object: 'Task', scope: 'object', start: '', nodes: {}, parameters: { note: { kind: 'json' } } }])
  expect(screen.getByRole('button', { name: 'Open child process' })).toHaveAttribute('href', '/crm/workflows/' + saved().process)
})
