import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { BoardWip } from './BoardWip'

const revision = 'a'.repeat(64)
const candidate = 'b'.repeat(64)
const pipeline = {
  field: 'stage', assignee: 'owner', wip: 8, perAssignee: 3,
  stages: [{ key: 'todo', kind: 'start' }, { key: 'done', kind: 'success' }, { key: 'lost', kind: 'failure' }],
  transitions: [{ from: 'todo', to: 'done', hooks: ['complete'] }, { from: 'todo', to: 'lost' },
    { from: 'done', to: 'todo', hooks: ['restart'], roles: ['ee792e65-bf2d-4a50-961d-4f1261c92c21'],
      required: ['note'], effects: [{ field: 'note', kind: 'set', value: 'again' }] }],
}
const definition = { settings: { label: 'Order', pipeline }, fields: { note: { type: 'short_text' } } }
const item = { key: 'Order', open: true, instance: true, addFields: true, addRelations: true,
  properties: [{ path: '/settings/pipeline', editable: true }] }
const schema = { revision, object: 'Order', maxHops: 2, fields: {
  stage: { type: 'enum', multiple: false, create: true, update: false, attributes: [],
    settings: { options: ['todo', 'done', 'lost'] } },
} }

afterEach(() => vi.unstubAllGlobals())

function open(stage?: string, current = revision, editable = true, editStage = false) {
  const member = { ...item, properties: [{ path: '/settings/pipeline', editable }] }
  const object = editStage ? { ...definition, fields: { ...definition.fields,
    stage: { type: 'enum', settings: schema.fields.stage.settings } } } : definition
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/schema')) return Response.json(schema)
    if (init.method === 'GET') return Response.json({ revision: current, objects: [member], relationTargets: [], fieldTypes: [] })
    if (url.endsWith('/export')) return Response.json({
      format: 'mpcrm.configuration', version: 1, objects: { Order: object }, records: [],
    })
    if (url.endsWith('/preview')) return Response.json({ revision, candidate, objects: [member] })
    return Response.json({ revision: candidate })
  })
  vi.stubGlobal('fetch', fetcher)
  const refresh = vi.fn()
  const { container } = render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <BoardWip schema={schema} csrfToken="session" dark={false} field="stage" stage={stage} editStage={editStage}
      close={vi.fn()} refresh={refresh} />
  </QueryClientProvider></I18nProvider>)
  return { fetcher, refresh, container }
}

it('publishes the reviewed stage limit against the authored definition without changing board limits or transition hooks', async () => {
  const { fetcher, refresh } = open('todo')
  const width = await screen.findByRole('textbox', { name: 'Work in progress limit' })
  expect(width.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  fireEvent.change(width, { target: { value: '0' } })
  expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled()
  fireEvent.change(width, { target: { value: '2' } })
  fireEvent.change(screen.getByRole('textbox', { name: 'Limit per assignee' }), { target: { value: '1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  const publish = await screen.findByRole('button', { name: 'Publish' })
  expect(refresh).not.toHaveBeenCalled()
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/web/admin/metadata', '/api/web/admin/configuration/export', '/api/web/admin/metadata/preview',
  ])
  const preview = fetcher.mock.calls[2][1]
  expect(JSON.parse(String(preview.body))).toEqual({ revision, objects: { Order: {
    ...definition, settings: { label: 'Order', pipeline: { ...pipeline,
      stages: [{ ...pipeline.stages[0], wip: 2, perAssignee: 1 }, ...pipeline.stages.slice(1)] } },
  } } })
  fireEvent.click(publish)
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
  expect(fetcher.mock.calls[3][0]).toBe('/api/web/admin/metadata')
  expect(fetcher.mock.calls[3][1].body).toBe(preview.body)
})

it('lets the board editor reassign a deleted success stage before preview', async () => {
  const { fetcher } = open('done', revision, true, true)
  fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }))
  expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled()
  await userEvent.click(screen.getByRole('combobox', { name: 'Edit stage' }))
  await userEvent.click(await screen.findByRole('option', { name: 'lost' }))
  await userEvent.click(screen.getByRole('combobox', { name: 'Stage type' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Success' }))
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  await screen.findByRole('button', { name: 'Publish' })
  const preview = fetcher.mock.calls.find(([url]) => url.endsWith('/preview'))!
  expect(JSON.parse(String(preview[1].body)).objects.Order.settings.pipeline).toMatchObject({
    stages: [{ key: 'todo', kind: 'start' }, { key: 'lost', kind: 'success' }],
    transitions: [{ from: 'todo', to: 'lost' }],
  })
})

it('clears only a board limit and keeps the individual limit', async () => {
  const { fetcher } = open()
  const total = await screen.findByRole('textbox', { name: 'Board limit' })
  expect(total).toHaveValue('8')
  fireEvent.change(total, { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  await screen.findByRole('button', { name: 'Publish' })
  const next = JSON.parse(String(fetcher.mock.calls[2][1].body)).objects.Order.settings.pipeline
  expect(next).not.toHaveProperty('wip')
  expect(next.perAssignee).toBe(3)
})

it.each([[candidate, true], [revision, false]] as const)('refuses stale or read-only metadata before export', async (value, editable) => {
  const { fetcher, container } = open(undefined, value, editable)
  if (editable) await screen.findByRole('button', { name: 'Refresh' })
  else await waitFor(() => expect(container).toBeEmptyDOMElement())
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull()
  expect(fetcher).toHaveBeenCalledOnce()
})

it('edits routes across the graph and the board limit as one reviewed definition', async () => {
  const { fetcher } = open()
  const limit = await screen.findByRole('textbox', { name: 'Board limit' })
  fireEvent.change(limit, { target: { value: '9' } })
  expect(screen.getByRole('button', { name: 'todo → done' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'todo → lost' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Add transition' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'done → todo' }))
  fireEvent.click(await screen.findByRole('switch', { name: 'Allow transition' }))
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  await screen.findByRole('button', { name: 'Publish' })
  const preview = fetcher.mock.calls.find(([url]) => url.endsWith('/preview'))!
  expect(JSON.parse(String(preview[1].body)).objects.Order.settings.pipeline).toEqual({ ...pipeline, wip: 9,
    transitions: [...pipeline.transitions.slice(0, 2), { ...pipeline.transitions[2], disabled: true }] })
})
