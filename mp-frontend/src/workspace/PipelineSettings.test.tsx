import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Builder } from './Builder'
import type { Definition } from './builder-model'
import { readGraph, stageOptions } from './pipeline-editor'
import { ColumnConditions } from './ColumnRules'
import { PipelineSettings } from './PipelineSettings'

afterEach(() => vi.unstubAllGlobals())

it('shows only enabled field lists and preserves hidden requirements on a column patch', async () => {
  const change = vi.fn()
  const name = { type: 'short_text', multiple: false, create: true, update: true,
    attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }], settings: { label: 'Name' } }
  const model = { object: 'Order', revision: 'one', maxHops: 2, fields: { name },
    kanban: { entryRequired: false, exitRequired: true, entryConditions: false, exitConditions: false, manage: true } }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <ColumnConditions dark={false} csrfToken="token" schema={model} value={{ required: ['name'] }} change={change} />
  </QueryClientProvider></I18nProvider>)
  expect(screen.queryByText('Required on entry')).toBeNull()
  await userEvent.click(screen.getByRole('combobox', { name: 'Required on exit' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Name' }))
  expect(change).toHaveBeenCalledWith({ required: ['name'], exitRequired: ['name'] })
})

function start(automations = false) {
  const change = vi.fn<(next: Definition) => void>()
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/schema')) return Response.json({ object: 'Order', revision: 'one', maxHops: 2, fields: {},
      kanban: automations ? { entryConditions: false, exitConditions: false, manage: true, entryAutomations: true, exitAutomations: false } : undefined })
    if (!url.includes('/admin/workflows')) return Response.json({ items: [] })
    const process = { label: 'New draft', object: 'Quote', publishedObject: 'Order', pipeline: true, revision: 3, published: 2 }
    if (url.includes('cursor=')) return Response.json({ items: [{ ...process, key: 'notify', publishedLabel: 'Notify' }] })
    return Response.json({ items: [
      { ...process, key: 'afterMove', publishedLabel: 'Moved', beforeSave: true },
      { ...process, key: 'wrong', publishedObject: 'Quote' },
      { ...process, key: 'manual', pipeline: false },
      { ...process, key: 'draft', published: 0 },
    ], nextCursor: 'draft' })
  }))
  function Editor() {
    const [draft, setDraft] = useState<Definition>({ settings: { label: 'Order' }, fields: { code: { type: 'short_text' } } })
    return <PipelineSettings dark={false} object="Order" definition={draft} csrfToken="session"
      onChange={next => { setDraft(next); change(next) }} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Editor />
  </QueryClientProvider></I18nProvider>)
  const button = screen.getByRole('button', { name: 'Add pipeline' })
  expect(button).toHaveClass('h-control-md')
  fireEvent.click(button)
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  return () => change.mock.calls.at(-1)![0]
}

it('edits the shared object draft without publishing, and discards cancelled stage edits', async () => {
  const current = start()
  expect(current().settings?.label).toBe('Order')
  expect(current().fields?.code.type).toBe('short_text')
  fireEvent.click(screen.getByRole('tab', { name: 'Stages' }))
  fireEvent.click(screen.getByRole('button', { name: 'New' }))
  const input = screen.getByRole('textbox', { name: 'Stage name' })
  expect(input.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  fireEvent.change(input, { target: { value: 'Ignore' } })
  await userEvent.keyboard('{Escape}')
  expect(screen.getByRole('textbox', { name: 'Stage name' })).toHaveValue('Ignore')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(within(screen.getByRole('alertdialog', { name: 'Save changes?' })).getByRole('button', { name: 'No' }))
  expect(stageOptions(current(), 'stage')[0].label).toBe('New')
  fireEvent.click(screen.getByRole('button', { name: 'New' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Stage name' }), { target: { value: 'Queue' } })
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(within(screen.getByRole('alertdialog', { name: 'Save changes?' })).getByRole('button', { name: 'Yes' }))
  expect(stageOptions(current(), 'stage')[0].label).toBe('Queue')
  expect(screen.getByRole('button', { name: 'Queue' })).toBeVisible()
})

it('creates an independent pipeline on the same status field and preserves the primary graph when editing limits', async () => {
  const current = start()
  const { label, ...original } = readGraph(current())!
  expect(label).toBe('Main pipeline')
  fireEvent.click(screen.getByRole('button', { name: 'Pipelines' }))
  expect(screen.getByRole('row', { name: /Main pipeline.*main/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Pipeline settings' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Add pipeline' }))
  const editor = within(screen.getByRole('dialog'))
  expect(editor.getAllByRole('textbox')).toHaveLength(2)
  fireEvent.change(editor.getByRole('textbox', { name: 'Pipeline name' }), { target: { value: 'Support' } })
  fireEvent.change(editor.getByRole('textbox', { name: 'Pipeline key' }), { target: { value: 'main' } })
  expect(editor.getByRole('button', { name: 'Apply' })).toBeDisabled()
  fireEvent.change(editor.getByRole('textbox', { name: 'Pipeline key' }), { target: { value: 'support' } })
  fireEvent.click(editor.getByRole('button', { name: 'Apply' }))
  expect(current().fields?.pipeline.settings).toMatchObject({
    defaultValue: 'main', options: [{ key: 'main', label: 'Main pipeline' }, { key: 'support', label: 'Support' }],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Pipeline settings' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Work in progress limit' }), { target: { value: '3' } })
  const complete = screen.getByRole('textbox', { name: '“Complete” button label' })
  fireEvent.change(complete, { target: { value: 'A'.repeat(121) } })
  expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  fireEvent.change(complete, { target: { value: ' Resolve ' } })
  fireEvent.change(screen.getByRole('textbox', { name: '“Cancel” button label' }), { target: { value: 'Decline' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  expect(readGraph(current(), 'support')).toMatchObject({
    wip: 3, field: 'stage', selector: 'pipeline', completeLabel: 'Resolve', cancelLabel: 'Decline',
  })
  expect(readGraph(current(), 'main')).toMatchObject({ ...original, selector: 'pipeline' })
  expect(readGraph(current(), 'main')).not.toHaveProperty('completeLabel')
  expect(readGraph(current(), 'main')).not.toHaveProperty('label')
  expect(readGraph(current(), 'main')?.wip).toBeUndefined()
  expect(screen.getByRole('button', { name: 'Disable all pipelines' })).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Pipelines' }))
  expect(screen.getByRole('row', { name: /Support.*support/ })).toBeVisible()
  await userEvent.click(screen.getByRole('row', { name: /Main pipeline.*main/ }))
  fireEvent.click(screen.getByRole('tab', { name: 'Stages' }))
  expect(screen.getByRole('button', { name: 'In progress' })).toBeVisible()
})

it('validates limits and binds only the published processes enabled for this object and transition', async () => {
  const current = start()
  fireEvent.click(screen.getByRole('button', { name: 'Pipeline settings' }))
  const input = screen.getByRole('textbox', { name: 'Work in progress limit' })
  fireEvent.change(input, { target: { value: '-1' } })
  expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  fireEvent.change(input, { target: { value: '8' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  fireEvent.click(screen.getByRole('tab', { name: 'Transitions' }))
  fireEvent.click(screen.getByRole('button', { name: 'New → In progress' }))
  const editor = within(screen.getByRole('dialog'))
  const create = editor.getByLabelText('New automation')
  expect(create).toHaveAttribute('href', '/crm/workflows?new=1&pipelineObject=Order')
  expect(create).toHaveAttribute('target', '_blank')
  expect(create).toHaveClass('h-control-md')
  const user = userEvent.setup()
  await user.click(await editor.findByRole('button', { name: 'Load more processes' }))
  expect(editor.getByRole('heading', { name: 'Transition conditions' })).toBeVisible()
  await user.click(editor.getByRole('button', { name: 'Before saving' }))
  expect(screen.queryByRole('option', { name: /Notify|wrong|manual|draft/ })).toBeNull()
  await user.click(await screen.findByRole('option', { name: /Moved/ }))
  await user.keyboard('{Escape}')
  await user.click(editor.getByRole('button', { name: 'After saving' }))
  expect(screen.queryByRole('option', { name: /Moved|wrong|manual|draft/ })).toBeNull()
  await user.click(screen.getByRole('option', { name: /Notify/ }))
  await user.keyboard('{Escape}')
  fireEvent.click(editor.getByRole('button', { name: 'Apply' }))
  expect(readGraph(current())).toMatchObject({ wip: 8 })
  expect(readGraph(current())!.transitions[0]).toEqual({ from: 'new', to: 'work', automations: [
    { key: 'afterMove', phase: 'before' }, { key: 'notify', phase: 'after' },
  ] })
})

it('binds only safe published updates before entry and preserves a separate process after saving', async () => {
  const current = start(true)
  fireEvent.click(screen.getByRole('tab', { name: 'Stages' }))
  fireEvent.click(screen.getByRole('button', { name: 'New' }))
  const editor = within(screen.getByRole('dialog'))
  const user = userEvent.setup()
  await user.click(await editor.findByRole('button', { name: 'Load more processes' }))
  expect(editor.queryByRole('button', { name: /On exit/ })).toBeNull()
  await user.click(editor.getByRole('button', { name: 'On entry before saving' }))
  expect(screen.queryByRole('option', { name: /Notify|wrong|manual|draft/ })).toBeNull()
  await user.click(await screen.findByRole('option', { name: /Moved/ }))
  await user.keyboard('{Escape}')
  await user.click(editor.getByRole('button', { name: 'On entry after saving' }))
  expect(screen.queryByRole('option', { name: /Moved/ })).toBeNull()
  await user.click(await screen.findByRole('option', { name: /Notify/ }))
  await user.keyboard('{Escape}')
  fireEvent.click(editor.getByRole('button', { name: 'Apply' }))
  expect(readGraph(current())!.stages[0].entryAutomations).toEqual([
    { key: 'afterMove', phase: 'before' }, { key: 'notify', phase: 'after' },
  ])
})

it('allows removing outcomes and reassigning the required success role', async () => {
  const current = start()
  fireEvent.click(screen.getByRole('tab', { name: 'Stages' }))
  function remove(name: string) {
    fireEvent.click(screen.getByRole('button', { name }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }))
  }
  remove('Cancelled')
  expect(readGraph(current())?.transitions).toEqual([{ from: 'new', to: 'work' }, { from: 'work', to: 'won' }])
  const missing = 'Assign one start stage and one success stage.'
  expect(screen.queryByText(missing)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Pipeline settings' }))
  expect(screen.queryByRole('textbox', { name: '“Cancel” button label' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  remove('Completed')
  expect(screen.getByText(missing)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'In progress' }))
  await userEvent.click(screen.getByRole('combobox', { name: 'Stage type' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Success' }))
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  expect(screen.queryByText(missing)).toBeNull()
  expect(readGraph(current())?.stages).toEqual([{ key: 'new', kind: 'start' }, { key: 'work', kind: 'success' }])
  remove('New')
  expect(screen.getByText(missing)).toBeVisible()
})

it('creates an editable stage, identifies an unconnected graph and keeps the original enum', () => {
  const current = start()
  fireEvent.click(screen.getByRole('button', { name: 'Add stage' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Stage name' }), { target: { value: 'Review' } })
  fireEvent.change(screen.getByRole('textbox', { name: 'Stage key' }), { target: { value: 'review' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  expect(readGraph(current())!.stages).toContainEqual({ kind: 'normal', key: 'review' })
  expect(screen.getByText('Every stage must be reachable from the start without reopening a card.')).toBeVisible()
})

it('opens the actual graph on enable and provides keyboard-accessible alternatives', async () => {
  start()
  expect(await screen.findByRole('button', { name: 'Fit graph' })).toHaveClass('h-control-md')
  expect(document.querySelectorAll('.react-flow__node-stage')).toHaveLength(4)
  fireEvent.click(document.querySelector('.react-flow__node-stage')!)
  expect(await screen.findByRole('dialog', { name: 'Edit stage' })).toBeVisible()
})

async function openPublishedPipeline() {
  const revision = 'a'.repeat(64)
  const candidate = 'b'.repeat(64)
  const item = { key: 'Order', instance: true, open: true, addFields: true, addRelations: true,
    properties: [{ path: '/settings/label', editable: true, value: 'Orders' }, { path: '/settings/pipeline', editable: true }] }
  const graph = { field: 'phase', stages: [{ key: 'new', kind: 'start' }, { key: 'won', kind: 'success' },
    { key: 'lost', kind: 'failure' }], transitions: [{ from: 'new', to: 'won' }, { from: 'new', to: 'lost' }] }
  const object = { settings: { label: 'Orders', pipeline: graph }, fields: {
    phase: { type: 'enum', settings: { options: ['new', 'won', 'lost'] } }, code: { type: 'integer', settings: { minimum: 0 } },
  } }
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ revision, objects: [item], fieldTypes: [], relationTargets: [] })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: object }, records: [],
    })
    return Response.json({ revision: candidate })
  })
  vi.stubGlobal('fetch', calls)
  const published = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Builder object="Order" dark={false} csrfToken="session" onPublished={published} />
  </QueryClientProvider></I18nProvider>)
  fireEvent.click(await screen.findByRole('tab', { name: 'Pipelines' }))
  const row = await screen.findByRole('row', { name: /Main pipeline.*main/ })
  expect(screen.queryByRole('button', { name: 'Pipeline settings' })).toBeNull()
  fireEvent.keyDown(row, { key: 'Enter' })
  return { revision, graph, object, calls, published }
}

it('waits for the required outcome before autosaving a graph with no cancellation', async () => {
  const { calls, published } = await openPublishedPipeline()
  fireEvent.click(await screen.findByRole('tab', { name: 'Stages' }))
  fireEvent.click(screen.getByRole('button', { name: /^won$/i }))
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }))
  expect(screen.getByText('Assign one start stage and one success stage.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: /^lost$/i }))
  await userEvent.click(screen.getByRole('combobox', { name: 'Stage type' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Success' }))
  expect(calls.mock.calls.filter(([url, init]) => url === '/api/web/admin/metadata' && init.method === 'POST')).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  const writes = calls.mock.calls.filter(([url, init]) => url === '/api/web/admin/metadata' && init.method === 'POST')
  expect(writes).toHaveLength(1)
  expect(JSON.parse(String(writes[0][1].body)).objects.Order.settings.pipeline).toEqual({
    field: 'phase', stages: [{ key: 'new', kind: 'start' }, { key: 'lost', kind: 'success' }],
    transitions: [{ from: 'new', to: 'lost' }],
  })
})

it('saves the draft in one step through the existing object builder, including active graph edits', async () => {
  const { revision, graph, object, calls, published } = await openPublishedPipeline()
  fireEvent.click(await screen.findByRole('button', { name: 'Pipeline settings' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Work in progress limit' }), { target: { value: '5' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  await waitFor(() => expect(published).toHaveBeenCalledWith('Order'))
  const submit = calls.mock.calls.at(-1)!
  expect(submit[0]).toBe('/api/web/admin/metadata')
  expect(JSON.parse(String(submit[1].body))).toEqual({ revision, objects: { Order: {
    ...object, settings: { ...object.settings, pipeline: { ...graph, wip: 5 } },
  } } })
  expect(calls).toHaveBeenCalledTimes(3)
})

it('renames a published selector option in the same save while preserving option metadata and other graphs', async () => {
  const revision = 'a'.repeat(64)
  const candidate = 'b'.repeat(64)
  const id = 'cfc047b3-2284-47de-be2a-86757f959940'
  const option = { key: 'support', label: 'Support', color: 'lime', labels: { en: 'Support', ru: 'Поддержка' } }
  const item = { key: 'Order', instance: true, open: true, addFields: true, addRelations: true,
    properties: [{ path: '/settings/label', editable: true, value: 'Orders' }, { path: '/settings/pipeline', editable: true }] }
  const graph = { stages: [{ key: 'new', kind: 'start' }, { key: 'won', kind: 'success' }, { key: 'lost', kind: 'failure' }],
    transitions: [{ from: 'new', to: 'won' }, { from: 'new', to: 'lost' }] }
  const pipeline = { ...graph, field: 'phase', key: 'sales', selector: 'flow', alternatives: [{ ...graph, key: 'support' }] }
  const object = { settings: { label: 'Orders', pipeline }, fields: {
    phase: { type: 'enum', settings: { options: ['new', 'won', 'lost'] } },
    flow: { type: 'enum', settings: { defaultValue: 'sales', optionSource: { kind: 'catalog', catalogId: id } } },
  } }
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ revision, objects: [item], fieldTypes: [], relationTargets: [],
      optionCatalogs: { [id]: { name: 'Pipelines', options: ['sales', option] } } })
    if (url.endsWith('/configuration/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: object }, records: [],
    })
    return Response.json({ revision: candidate })
  })
  vi.stubGlobal('fetch', calls)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Builder object="Order" dark={false} csrfToken="session" onPublished={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  fireEvent.click(await screen.findByRole('tab', { name: 'Pipelines' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Pipeline actions · Support' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename pipeline' }))
  expect(screen.getByRole('textbox', { name: 'Pipeline key' })).toBeDisabled()
  fireEvent.change(screen.getByRole('textbox', { name: 'Pipeline name' }), { target: { value: 'Service' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  expect(screen.getByRole('row', { name: /Service.*support/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  await waitFor(() => expect(calls.mock.calls.at(-1)?.[0]).toBe('/api/web/admin/metadata'))
  expect(JSON.parse(String(calls.mock.calls.at(-1)![1].body))).toEqual({
    revision, objects: { Order: object },
    catalogOptions: { [id]: ['sales', { ...option, label: 'Service', labels: { ...option.labels, en: 'Service' } }] },
  })
})

it('requires confirmation to disable a pipeline and keeps the original stage field and options', async () => {
  const current = start()
  const enabled = current()
  fireEvent.click(screen.getByRole('button', { name: 'Disable pipeline' }))
  const warning = await screen.findByRole('alertdialog', { name: 'Disable pipeline?' })
  expect(current()).toEqual(enabled)
  fireEvent.click(within(warning).getByRole('button', { name: 'Disable pipeline' }))
  expect(current().settings).toEqual({ label: 'Order' })
  expect(current().fields).toEqual(enabled.fields)
  expect(screen.getByRole('button', { name: 'Add pipeline' })).toBeVisible()
})

it('allows assigning start and success to a shared list in reverse order without copying it locally', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ object: 'Order', revision: 'one', maxHops: 2, fields: {} })))
  const change = vi.fn<(next: Definition) => void>()
  const id = 'cfc047b3-2284-47de-be2a-86757f959940'
  const source = { fields: { phase: { type: 'enum', settings: { optionSource: { kind: 'catalog', catalogId: id } } } } }
  function Editor() {
    const [definition, set] = useState<Definition>(source)
    return <PipelineSettings dark={false} object="Order" definition={definition} csrfToken="session" allowNewField={false}
      catalogs={{ [id]: { name: 'Stages', multiUse: true, options: [{ key: 'accepted', label: 'Approved' }, { key: 'start', label: 'Received' }] } }}
      onChange={next => { set(next); change(next) }} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Editor />
  </QueryClientProvider></I18nProvider>)
  fireEvent.click(screen.getByRole('button', { name: 'Add pipeline' }))
  expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  await userEvent.click(screen.getByRole('combobox', { name: 'Start' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Received' }))
  expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  await userEvent.click(screen.getByRole('combobox', { name: 'Success' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Approved' }))
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  const next = change.mock.calls[0][0]
  expect(next.fields).toEqual(source.fields)
  expect(next.settings).not.toHaveProperty('optionCatalogs')
  expect(readGraph(next)).toMatchObject({
    field: 'phase', stages: [{ key: 'accepted', kind: 'success' }, { key: 'start', kind: 'start' }],
    transitions: [{ from: 'start', to: 'accepted' }],
  })
  expect(screen.getByRole('button', { name: 'Add stage' })).toBeDisabled()
  fireEvent.click(screen.getByRole('tab', { name: 'Stages' }))
  fireEvent.click(screen.getByRole('button', { name: 'Received' }))
  expect(screen.getByRole('textbox', { name: 'Stage name' })).toBeDisabled()
})
