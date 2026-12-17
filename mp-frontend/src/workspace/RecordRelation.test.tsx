import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import type { RecordRow } from '../records'
import { RecordFields } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { RecordInput } from './RecordInput'
import { LayoutTools } from './LayoutTools'
import { blank, setPlacement } from './card-layout-model'

const task = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const person = 'ce9100b6-47f4-4d37-b6ee-000000000002'
const other = 'ce9100b6-47f4-4d37-b6ee-000000000003'
const room = 'ce9100b6-47f4-4d37-b6ee-000000000004'
const arranging = 'ce9100b6-47f4-4d37-b6ee-000000000005'
const engineering = 'ce9100b6-47f4-4d37-b6ee-000000000006'
const field = { type: 'relation_many', relation: 'many', multiple: true, create: true, update: true,
  targets: ['PlanningResource'], attributes: [{ role: 'id', key: 'id', kind: 'uuid', sortable: false }] }
const nameField = { type: 'short_text', create: false, update: false, multiple: false, attributes: [] }
const schema = { object: 'PlanningResource', titleField: 'name', revision: 'r', maxHops: 2, fields: {
  name: nameField, kind: { ...nameField, type: 'enum' },
  section: { ...nameField, type: 'relation', targets: ['ResourceSection'], relation: 'one' },
} }
const resource = (id: string, sectionId: string, kind = 'person', name = 'Vasya'): RecordRow => ({
  id, version: 3, values: { kind, name, sectionId }, relationAccess: { section: { canOpen: true } },
})
const people = [resource(person, arranging), resource(other, engineering)]
const requests = [...people, resource(room, engineering, 'place', 'Studio')]

function mount(name: string, saved?: { name: string; id: string; canOpen: boolean }[], rows = requests, model: object = schema) {
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('PlanningResource/schema')) return Response.json(model)
    if (url.endsWith('PlanningResource/query')) return Response.json({ items: rows })
    if (url.endsWith('presentation/analytics')) return Response.json({
      scope: { revision: 'r', cursor: 1, acl: 1, objects: ['Task', 'PlanningResource'] }, records: { items: rows },
    })
    if (url.endsWith('ResourceSection/query')) return Response.json({ items: [
      { id: arranging, version: 1, values: { name: 'Arranger' } },
      { id: engineering, version: 1, values: { name: 'Engineer' } },
    ] })
    throw new Error(init.method + ' ' + url)
  })
  vi.stubGlobal('fetch', calls)
  const change = vi.fn()
  const row = { object: 'Task', id: task, version: 4, values: { [name]: saved ?? [] } }
  const input = <RecordInput dark={false} csrfToken="csrf" name={name} field={field} row={row}
    mode={saved ? 'saved' : 'create'} revision={saved ? undefined : 2} onChange={change} />
  render(<QueryClientProvider client={new QueryClient()}><FieldSet locale="en">
    {saved ? <RecordFields object="Task" csrfToken="csrf" snapshot={row} error="error" conflict="conflict">
      {input}
    </RecordFields> : input}
  </FieldSet></QueryClientProvider>)
  const bodies = (endpoint: string) => calls.mock.calls.filter(([url]) => url.endsWith(endpoint))
    .map(([, init]) => JSON.parse(String(init.body)))
  return { calls, bodies, change }
}

afterEach(() => vi.unstubAllGlobals())

it('omits task fields limited to a list or board from embedded table columns and the layout menu', async () => {
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960)
  const taskField = (label: string) => ({ ...nameField, settings: { label } })
  const target = { ...schema, object: 'Task', fields: {
    name: taskField('Summary'), notes: taskField('Public notes'), take: taskField('Take'), blocked: taskField('Private'),
  }, taskFieldScopes: { notes: 'all', take: 'board:' + other, blocked: 'hidden' } }
  vi.stubGlobal('fetch', async () => Response.json(target))
  const links = { ...field, targets: ['Task'] }
  const source = { ...schema, object: 'Deal', fields: { name: nameField, jobs: links } }
  const tables = { Task: { columns: ['name', 'notes', 'take', 'blocked'] } }
  const group = { ...blank(0, 'relations'), rows: [['jobs']] }
  setPlacement(group, 'jobs', { relationView: 'table', tables })
  const row = { object: 'Deal', id: person, version: 1, values: { jobs: [] } }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <FieldSet locale="en"><RecordInput dark={false} csrfToken="csrf" name="jobs" field={links} row={row}
      mode="saved" relationView="table" tables={tables} /></FieldSet>
    <LayoutTools dark={false} schema={source} caption="Section" csrfToken="csrf" layout={[{ title: 'Deals', groups: [group] }]}
      location={{ tab: 0, group: 0 }} main={false} capacity={4} kind="section" onApply={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  try {
    await screen.findByText('Public notes')
    expect(screen.queryByText(/Take|Private/)).toBeNull()
  } finally {
    width.mockRestore()
  }
  await userEvent.click(screen.getByRole('button', { name: 'Section' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Visible fields' }))
  const menu = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  expect(menu.getByRole('button', { name: 'Public notes', pressed: true })).toBeVisible()
  expect(menu.queryByRole('button', { name: /Take|Private/ })).toBeNull()
})

it('keeps task candidate checks, disambiguates two roles of a person and submits only the chosen resource ID', async () => {
  const { bodies, change } = mount('requestedPerformers')
  await userEvent.click(screen.getByRole('combobox'))
  await screen.findByRole('option', { name: 'Arranger · Vasya' })
  expect(screen.queryByRole('option', { name: /Studio/ })).toBeNull()
  await userEvent.click(screen.getByRole('option', { name: 'Engineer · Vasya' }))
  expect(change).toHaveBeenLastCalledWith({ requestedPerformers: [{ id: other }] })
  expect(bodies('PlanningResource/query')[0]).toMatchObject({
    source: { object: 'Task', id: task, draftRevision: 2 }, candidateField: 'requestedPerformers',
    fields: ['name', 'kind', 'section'],
  })
  expect(bodies('ResourceSection/query')).toHaveLength(1)
})

it('only offers places and equipment for requested resources', async () => {
  mount('requestedResources')
  await userEvent.click(screen.getByRole('combobox'))
  await screen.findByRole('option', { name: 'Engineer · Studio' })
  expect(screen.queryByRole('option', { name: /Vasya/ })).toBeNull()
})

it('projects openable members in one versioned query and never substitutes the name of a hidden member', async () => {
  const { calls, bodies } = mount('requestedPerformers', [
    { id: person, name: 'Vasya', canOpen: true }, { id: other, name: 'Shared label', canOpen: false },
  ])
  await screen.findByText('Arranger · Vasya')
  expect(screen.getByText('Shared label')).toBeVisible()
  expect(screen.queryByText(/Engineer/)).toBeNull()
  expect(bodies('presentation/analytics')).toEqual([expect.objectContaining({
    object: 'PlanningResource', kind: 'records', membersOf: { object: 'Task', id: task, version: 4, field: 'requestedPerformers' },
  })])
  expect(calls).toHaveBeenCalledTimes(3)
})

it('does not request categories when a relation, field or role hides them', async () => {
  const rows = [
    { ...people[0], relationAccess: { section: { canOpen: false } } },
    { ...people[1], ruleStates: { section: { visible: false } } },
  ]
  const { calls } = mount('requestedPerformers', undefined, rows)
  await userEvent.click(screen.getByRole('combobox'))
  await waitFor(() => expect(screen.getAllByRole('option', { name: 'Vasya' })).toHaveLength(2))
  expect(calls).toHaveBeenCalledTimes(2)
})

it('omits unavailable fields from the candidate projection and never uses a hidden title', async () => {
  const { bodies } = mount('requestedPerformers', undefined, [
    { ...people[0], ruleStates: { name: { visible: false } } },
  ], { ...schema, fields: { name: nameField, kind: schema.fields.kind } })
  await userEvent.click(screen.getByRole('combobox'))
  await screen.findByRole('option')
  expect(screen.queryByText(/Vasya/)).toBeNull()
  expect(bodies('PlanningResource/query')[0].fields).toEqual(['name', 'kind'])
  expect(bodies('ResourceSection/query')).toHaveLength(0)
})
