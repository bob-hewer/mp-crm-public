import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import type { RecordRow } from '../records'
import { RecordFields } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { RecordInput, type RecordInputProps } from './RecordInput'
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

const artistField = { ...field, targets: ['Artist'], settings: { allowCreateRelation: true } }
const soloArtist = { ...artistField, relation: 'one', type: 'relation', multiple: false,
  attributes: [{ ...field.attributes[0], key: 'artistId' }] }

function artistInput(options: Partial<RecordInputProps> = {}) {
  const client = new QueryClient()
  client.setQueryData(['crm', 'catalog', undefined], { revision: 'r', items: [
    { object: 'Artist', label: 'Artist', navigation: true, actions: ['read', 'create'] },
    { object: 'Company', label: 'Label', navigation: true, actions: ['read', 'create'] },
    { object: 'Contributor', navigation: false, actions: ['create'] },
    { object: 'Person', label: 'Person', navigation: true, actions: ['read'] },
  ] })
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/schema')) return Response.json({ ...schema, object: url.split('/').at(-2), titleField: 'title',
      fields: { title: { ...nameField, attributes: [{ key: 'title', role: 'value', kind: 'text', sortable: true }] } } })
    if (url.endsWith('/query')) return Response.json({ items: [{ id: other, version: 1, values: { title: 'Existing' } }] })
    throw new Error(url)
  })
  vi.stubGlobal('fetch', fetch)
  const create = vi.fn()
  const edit = vi.fn()
  const change = vi.fn()
  const row = { object: 'Contact', id: task, values: {} }
  const input = <RecordInput dark={false} csrfToken="csrf" name="artists" field={artistField}
    row={row} mode="create" revision={2} onChange={change} onEditMember={edit}
    createMember={target => ({ pending: false, open: name => create(target.object, name) })} {...options} />
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <FieldSet locale="en">{options.mode === 'saved'
      ? <RecordFields object="Contact" csrfToken="csrf" snapshot={{ ...(options.row ?? row), version: 3 }}
          error="error" conflict="conflict">{input}</RecordFields>
      : input}</FieldSet>
  </QueryClientProvider></I18nProvider>)
  return { create, edit, change, fetch }
}

it.each(['one', 'rows', 'tags'] as const)('opens linked creation with the search text from %s', async mode => {
  const { create, fetch, change } = artistInput(mode === 'one' ? { field: soloArtist } : { relationView: mode })
  expect(fetch).not.toHaveBeenCalled()
  const user = userEvent.setup()
  await user.type(screen.getByRole('combobox'), '  Indigo  ')
  await user.click(await screen.findByRole('option', { name: 'Create' }))
  expect(create).toHaveBeenCalledWith('Artist', 'Indigo')
  expect(change).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('allows creation in the picker only when it would not discard pending selections', async () => {
  const { create, change } = artistInput()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Search' }))
  const picker = within(await screen.findByRole('dialog'))
  const button = await picker.findByRole('button', { name: 'Create' })
  const existing = await picker.findByRole('checkbox', { name: 'Existing' })
  await user.click(existing)
  expect(button).toBeDisabled()
  await user.click(existing)
  await user.type(picker.getByRole('textbox'), 'Indigo')
  await user.click(button)
  expect(create).toHaveBeenCalledWith('Artist', 'Indigo')
  expect(change).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('offers one creation command and starts with the selected permitted type', async () => {
  const { create } = artistInput({ field: { ...artistField, type: 'parent_many', relation: 'parents',
    targets: ['Artist', 'Company', 'Person'], attributes: [...field.attributes, { ...field.attributes[0], key: 'parentType', role: 'type' }] } })
  const user = userEvent.setup()
  await user.click(screen.getByRole('combobox'))
  const command = await screen.findByRole('option', { name: 'Create' })
  expect(screen.getAllByRole('option', { name: /^Create/ })).toHaveLength(1)
  await user.click(command)
  expect(create).toHaveBeenCalledWith('Artist', '')
  await user.click(screen.getByRole('button', { name: 'Search' }))
  const picker = within(await screen.findByRole('dialog'))
  await user.click(await picker.findByRole('button', { name: 'Create' }))
  expect(create).toHaveBeenLastCalledWith('Artist', '')
  await user.click(screen.getByRole('button', { name: 'Search' }))
  const second = within(await screen.findByRole('dialog'))
  await user.click(second.getByRole('tab', { name: 'Person' }))
  expect(second.queryByRole('button', { name: 'Create' })).toBeNull()
  await user.click(second.getByRole('tab', { name: 'Label' }))
  await user.click(await second.findByRole('button', { name: 'Create' }))
  expect(create).toHaveBeenLastCalledWith('Company', '')
  expect(create).toHaveBeenCalledTimes(3)
})

it('only requests creation forms for readable, creatable types enabled on the originating field', async () => {
  const { fetch } = artistInput({ field: { ...artistField, type: 'parent_many', relation: 'parents',
    targets: ['Artist', 'Company', 'Person', 'Contributor'], createTargets: ['Artist', 'Person', 'Contributor'],
    attributes: [...field.attributes, { ...field.attributes[0], key: 'parentType', role: 'type' }] } })
  await userEvent.click(screen.getByRole('combobox'))
  await screen.findByRole('option', { name: 'Create' })
  const schemas = fetch.mock.calls.map(([url]) => url).filter(url => url.endsWith('/schema'))
  expect(schemas).toEqual(['/api/web/records/Artist/schema'])
})

it('keeps the previous saved link until creation commits its replacement', async () => {
  const { create, fetch } = artistInput({ mode: 'saved', field: soloArtist, row: {
    object: 'Contact', id: task, values: { artistId: person }, relationAccess: { artists: { canOpen: true } },
  } })
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Clear' }))
  await user.click(await screen.findByRole('option', { name: 'Create' }))
  expect(create).toHaveBeenCalledWith('Artist', '')
  expect(screen.getByRole('link')).toHaveAttribute('href', '/crm/Artist/record/' + person)
  expect(fetch.mock.calls.some(([url]) => url.endsWith(task))).toBe(false)
})

it('waits for pending chip edits before creating against a saved membership', async () => {
  const { create } = artistInput({ mode: 'saved', row: { object: 'Contact', id: task, values: { artists: [] } } })
  const user = userEvent.setup()
  await user.click(screen.getByRole('combobox'))
  await user.click(await screen.findByRole('option', { name: 'Existing' }))
  const button = await screen.findByRole('option', { name: 'Create' })
  expect(button).toHaveAttribute('aria-disabled', 'true')
  expect(create).not.toHaveBeenCalled()
})

it.each(['one', 'rows', 'tags'] as const)('opens a linked draft by its title without a saved record URL in %s', async mode => {
  const child = { object: 'Artist', id: person, values: { title: 'Indigo' } }
  const { edit } = artistInput({ ...(mode === 'one' ? { field: soloArtist } : { relationView: mode }),
    relatedDrafts: [child], row: { object: 'Contact', id: task,
      values: mode === 'one' ? { artistId: person } : { artists: [{ id: person }] } } })
  await userEvent.click(await screen.findByRole('button', { name: 'Indigo' }))
  expect(edit).toHaveBeenCalledWith(expect.objectContaining({ object: 'Artist' }), person)
  expect(screen.queryByRole('link')).toBeNull()
})

it('shows a fixed single inverse without offering to navigate, replace or remove it', () => {
  const source = { object: 'Artist', id: person, values: { title: 'Indigo' } }
  const field = { ...soloArtist, attributes: [...soloArtist.attributes, { key: 'artistName', role: 'name', kind: 'text', sortable: false }] }
  artistInput({ mode: 'createMember', field, pinnedMember: source, relatedDrafts: [source],
    row: { object: 'Contact', id: task, values: { artistId: person, artistName: 'Indigo' }, relationAccess: { artists: { canOpen: true } } } })
  expect(screen.getByText('Indigo')).toBeVisible()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('button', { name: /Indigo|Clear|Search/ })).toBeNull()
})

it('keeps the initiating record visible and protected while adding other members', async () => {
  const source = { object: 'Artist', id: person, values: { title: 'Indigo' } }
  const { change } = artistInput({ pinnedMember: source, relatedDrafts: [source],
    row: { object: 'Contact', id: task, values: { artists: [{ id: person, name: 'Indigo', canOpen: true }] } } })
  expect(screen.getByText('Indigo')).toBeVisible()
  expect(screen.queryByRole('button', { name: /Indigo/ })).toBeNull()
  expect(screen.queryByRole('link')).toBeNull()
  await userEvent.click(screen.getByRole('combobox'))
  await userEvent.click(await screen.findByRole('option', { name: 'Existing' }))
  expect(change).toHaveBeenCalledWith({ artists: [{ id: person }, { id: other }] })
})

it('keeps an untitled source draft visible in the inverse table without fetching a saved record', async () => {
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(960)
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
  const source = { object: 'Artist', id: person, values: {} }
  const { fetch } = artistInput({ mode: 'createMember', pinnedMember: source, relatedDrafts: [source], relationView: 'table',
    tables: { Artist: { columns: ['title'] } },
    row: { object: 'Contact', id: task, values: { artists: [{ id: person, name: 'New artist', canOpen: true }] } } })
  try {
    await screen.findByText('title')
    expect(await screen.findByText('New artist')).toBeVisible()
    expect(screen.queryByRole('button', { name: /New artist/ })).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
    expect(fetch.mock.calls.some(([url]) => url.includes(person))).toBe(false)
  } finally {
    width.mockRestore()
    height.mockRestore()
  }
})

it('keeps failed candidate queries scoped and discards the picker filter when returning to inline search', async () => {
  const owner = { ...field, type: 'relation', relation: 'one', multiple: false, targets: ['Person'],
    attributes: [{ key: 'ownerId', role: 'id', kind: 'uuid', sortable: false }] }
  const source = { object: 'Order', id: task }
  const row = { ...source, version: 5, values: { ownerId: null } }
  const requests: object[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('Order/schema')) return Response.json({ ...schema, object: 'Order', fields: { owner } })
    if (url.endsWith('Person/schema')) return Response.json({ ...schema, object: 'Person', fields: { name: {
      ...nameField, attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true, operators: ['isNull'] }],
    } } })
    if (!url.endsWith('Person/query')) throw new Error(init.method + ' ' + url)
    const body = JSON.parse(String(init.body))
    requests.push(body)
    return body.filter ? Response.json({}, { status: 409 }) :
      Response.json({ items: [{ id: person, version: 1, values: { name: 'Anna' } }] })
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <FieldSet locale="en"><RecordFields object="Order" csrfToken="csrf" snapshot={row} error="error" conflict="conflict">
      <RecordInput dark={false} csrfToken="csrf" name="owner" field={owner} row={row} mode="saved" />
    </RecordFields></FieldSet>
  </QueryClientProvider></I18nProvider>)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Search' }))
  const picker = within(await screen.findByRole('dialog'))
  await picker.findByRole('checkbox', { name: 'Anna' })
  await user.click(picker.getByRole('button', { name: 'Filters' }))
  const editor = within(await screen.findByRole('dialog', { name: 'Filter' }))
  await user.click(editor.getByRole('button', { name: 'Apply' }))
  await picker.findByText('Could not load matching records.')
  expect(picker.queryByRole('checkbox')).toBeNull()
  expect(requests.at(-1)).toEqual({ source, candidateField: 'owner', filter: { field: 'name', op: 'isNull' }, limit: 100 })
  await user.click(picker.getByRole('button', { name: 'Close' }))
  await user.click(await screen.findByRole('combobox'))
  await screen.findByRole('option', { name: 'Anna' })
  expect(requests.at(-1)).toEqual({ source, candidateField: 'owner', limit: 100 })
})

it('filters candidates against the current draft and keeps the search, selection and object tabs independent', async () => {
  const text = (key: string) => ({ ...nameField,
    attributes: [{ key, role: 'value', kind: 'text', sortable: true, operators: ['eq'] }] })
  const links = { ...field, relation: 'parents', type: 'parent_many', targets: ['Person', 'Company'],
    attributes: [...field.attributes, { role: 'type', key: 'linksParentTypes', kind: 'json', sortable: false }] }
  const cardSchema = { ...schema, object: 'Order', fields: { region: text('region'), links } }
  const calls = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('Person/schema')) return Response.json({ ...schema, object: 'Person', fields: { city: text('city') } })
    if (url.endsWith('Company/query')) return Response.json({ items: [{ id: other, version: 1, values: { name: 'Annex' } }] })
    if (url.endsWith('Person/query')) return Response.json({ items: JSON.parse(String(init.body)).filter ? [] :
      [{ id: person, version: 1, values: { name: 'Anna' } }] })
    throw new Error(init.method + ' ' + url)
  })
  const last = (target: string) => {
    const request = calls.mock.calls.filter(([url]) => url.endsWith(target + '/query')).at(-1)
    return request && JSON.parse(String(request[1].body))
  }
  vi.stubGlobal('fetch', calls)
  const user = userEvent.setup()
  const change = vi.fn()
  const client = new QueryClient()
  const view = (revision: number) => <I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <FieldSet locale="en"><RecordInput dark={false} csrfToken="csrf" name="links" field={links} cardSchema={cardSchema}
      row={{ object: 'Order', id: task, values: { links: [] } }} revision={revision} mode="create" onChange={change} /></FieldSet>
  </QueryClientProvider></I18nProvider>
  const { rerender } = render(view(2))
  await user.click(screen.getByRole('button', { name: 'Search' }))
  const picker = within(await screen.findByRole('dialog'))
  expect(picker.getByRole('button', { name: 'Filters' })).toBeDisabled()
  await user.click(picker.getByRole('tab', { name: 'Person' }))
  await user.type(picker.getByRole('textbox', { name: 'Search' }), 'Ann')
  await user.click(await picker.findByRole('checkbox', { name: 'Anna, Person' }))
  await user.click(picker.getByRole('button', { name: 'Filters' }))
  const editor = within(await screen.findByRole('dialog', { name: 'Filter' }))
  await user.click(editor.getAllByRole('button', { name: 'Insert field' })[1])
  await user.click(await screen.findByRole('option', { name: 'Current card → region' }))
  await user.click(editor.getByRole('button', { name: 'Apply' }))
  const filter = { field: 'city', op: 'eq', value: { source: 'region' } }
  await waitFor(() => expect(last('Person')).toEqual({
    source: { object: 'Order', id: task, draftRevision: 2 }, candidateField: 'links', filter, search: 'Ann', limit: 100,
  }))
  expect(change).not.toHaveBeenCalled()
  rerender(view(3))
  await waitFor(() => expect(last('Person')).toMatchObject({ filter, source: { draftRevision: 3 } }))
  await user.click(picker.getByRole('tab', { name: 'Company' }))
  await picker.findByRole('checkbox', { name: 'Annex, Company' })
  expect(last('Company').filter).toBeUndefined()
  expect(last('Company').search).toBe('Ann')
  await user.click(picker.getByRole('tab', { name: 'Person' }))
  await user.click(await picker.findByRole('button', { name: /Remove · city/ }))
  expect(await picker.findByRole('checkbox', { name: 'Anna, Person' })).toBeChecked()
  expect(last('Person').filter).toBeUndefined()
  await user.click(picker.getByRole('button', { name: 'Apply' }))
  expect(change).toHaveBeenLastCalledWith({ links: [{ id: person, parentType: 'Person' }] })
})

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

it.each([false, true])('honours evaluated creation on a draft with base %s', async base => {
  const user = userEvent.setup()
  artistInput({ field: { ...artistField, conditionalCreation: true, settings: { allowCreateRelation: base } },
    row: { object: 'Contact', id: task, values: {}, ruleStates: { artists: { allowCreateRelation: !base } } } })
  await user.click(screen.getByRole('combobox'))
  expect(await screen.findByRole('option', { name: /Existing/ })).toBeVisible()
  if (base) expect(screen.queryByRole('option', { name: 'Create' })).toBeNull()
  else expect(await screen.findByRole('option', { name: 'Create' })).toBeVisible()
})
