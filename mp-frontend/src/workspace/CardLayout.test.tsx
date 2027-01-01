import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import * as live from '../record-live'
import type { RecordProjection, RecordRequestError } from '../records'
import * as sectionView from '../ui/card/CardSection'
import { CardColumnsContext, type CardColumns } from '../ui/card/card-columns'
import { CardSchedule } from '../ui/card/CardSchedule'
import { RecordFields } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { Card } from './Card'
import { CardLayout } from './CardLayout'
import { LayoutFieldActions, LayoutTools, RelationTableMenu, SectionDialog } from './LayoutTools'
import { LayoutActions, LayoutCommandsProvider, LayoutSettings } from './layout-commands'
import {
  CardSectionsContext, blank, cardSections, dropInRow, moveSection, placeField, removePlacement, removeSection, setPlacement,
  swapFields, transferWidget,
} from './card-layout-model'
import { recordOpening } from './card-navigation'
import { useWorkspacePreferences } from './preferences'
import { usePersonalDocument } from './record-view-settings'
import { describeLayout, layoutDependencies, layoutFields, parseLayout, translateSchema, type Layout, type LayoutGroup, type Schema } from './schema'
import { detachedMembers } from './useMemberCreation'
import { useRelationColumns, useRelationPreference } from './useRelationColumns'
import { useTaskHeader } from './useTaskHeader'

const field = (name: string) => ({
  type: 'short_text', create: true, update: true, multiple: false,
  attributes: [{ key: name, kind: 'text', role: 'value', sortable: true }],
})
const schema: Schema = {
  revision: 'r1', object: 'Album', maxHops: 2, titleField: 'title', fields: { title: field('title'), author: field('author') },
}
const row = { object: schema.object, id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', values: { title: 'Blue', author: 'K.' } }
const compact = '/api/web/records/Album/layouts/compact'
const analytics = {
  id: 'tracks', object: 'Track', title: 'Tracks', kind: 'metric', op: 'count', relationField: 'album',
  filter: { field: 'name', op: 'contains', value: 'Blue' },
} as const

function response(content: Layout, version = 5, model = schema) {
  return Response.json({ schema: model, layout: { content, version, revision: model.revision, fields: layoutDependencies(content) } })
}
function mount(respond: (url: string, init: RequestInit) => Response, admin = true, record: RecordProjection = row,
  model = schema, onOpen?: (object: string, id: string) => void,
  fileTree = () => Response.json({ maxDepth: 3, items: [], total: 0 }), client = new QueryClient()) {
  function Host() {
    const [editing, configure] = useState(false)
    return <CardLayout dark={false} schema={model} admin={admin} csrfToken="csrf"
      version={2} row={record} editing={editing} configure={configure} writable={!!onOpen} onOpen={onOpen} issues={[]} />
  }
  const fetch = vi.fn(async (url: string, init: RequestInit) => respond(url, init))
  const path = '/api/web/records/' + model.object + '/' + record.id
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === path + '/comments' && init.method === 'GET') return Response.json({ canComment: true, canAttach: true, items: [] })
    if (url === path + '/history' && init.method === 'GET') return Response.json({ items: [] })
    if (url === path + '/attachment-tree' && init.method === 'POST') return fileTree()
    return fetch(url, init)
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <FieldSet locale="en" usage="card">
      <LayoutCommandsProvider><LayoutSettings /><LayoutActions dark={false} /><Host /></LayoutCommandsProvider>
    </FieldSet>
  </QueryClientProvider></I18nProvider>)
  return fetch
}
const command = async (name: string) => userEvent.click(await screen.findByRole('menuitem', { name }))
const click = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))
const fill = (name: string, value: string) => fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } })
afterEach(() => vi.unstubAllGlobals())

const nextID = '439d64f1-2432-4453-a3ba-911d5c9ca0cd'
const linked: Schema = { ...schema, fields: { ...schema.fields,
  artist: { ...field('artist'), type: 'relation', relation: 'one', targets: ['Artist'],
    settings: { label: 'Artist' }, attributes: [{ key: 'artistId', role: 'id', kind: 'uuid', sortable: false }] },
} }
const artist: Schema = { ...schema, object: 'Artist', fields: {
  title: field('title'), city: { ...field('cityValue'), settings: { label: 'City' } },
  internal: { ...field('internal'), settings: { presentation: { layoutEditor: false } } },
} }

it('declares a local dependency once and checks display paths independently of their leaf permissions', () => {
  const layout: Layout = [{ title: '', groups: [{ ...blank(0), rows: [['artist'], ['artist.title'], ['artist.city']] }] }]
  expect(layoutDependencies(layout)).toEqual(['artist'])
  expect(parseLayout(layout, ['artist'], linked)).toEqual(layout)
  expect(parseLayout(layout, [], linked)).toBeUndefined()
  for (const invalid of ['artist.city.more', 'artist.', 'artist.invalid/path', 'author.city']) {
    layout[0].groups[0].rows = [[invalid]]
    expect(parseLayout(layout, layoutDependencies(layout), linked)).toBeUndefined()
  }
})

it('toggles a related field in the main block and publishes its path separately from local dependencies', async () => {
  const fetch = mount((url, init) => {
    if (url.endsWith('Artist/schema')) return Response.json(artist)
    if (init.method === 'GET') return response(describeLayout(schema), 5, linked)
    return Response.json({ ...JSON.parse(String(init.body)), version: 6 })
  }, true, { ...row, relatedValues: { 'artist.cityValue': 'London' } }, linked)
  await click('Layout settings')
  await click('Main block')
  await command('Visible fields')
  const menu = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  await userEvent.click(menu.getByRole('menuitem', { name: 'Artist' }))
  const related = () => screen.findByRole('menu', { name: 'Artist' })
  await userEvent.click(await within(await related()).findByRole('button', { name: 'City', pressed: false }))
  expect(within(await related()).queryByRole('button', { name: 'internal' })).toBeNull()
  expect(await screen.findByText('London')).toBeVisible()
  await userEvent.keyboard('{Escape}')
  await userEvent.click(await menu.findByRole('button', { name: 'Artist.City', pressed: true }))
  expect(screen.queryByText('London')).toBeNull()
  await userEvent.click(menu.getByRole('menuitem', { name: 'Artist' }))
  await userEvent.click(await within(await related()).findByRole('button', { name: 'City', pressed: false }))
  await userEvent.keyboard('{Escape}{Escape}{Escape}')
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  const [, init] = fetch.mock.calls.find(([, options]) => options.method === 'PUT')!
  const body = JSON.parse(String(init.body))
  expect(body.fields).toEqual(['author', 'artist'])
  expect(body.content[0].groups[0].rows).toEqual([['author'], ['artist.city']])
  expect(screen.getByText('London')).toBeVisible()
})

it.each(['accepted', 'edited again'])('waits for the newest field before leaving a card (%s)', async outcome => {
  const stream = vi.spyOn(live, 'useLiveRecords').mockReturnValue({ status: 'ready', rows: [{ ...row, version: 1 }] })
  const pending: ((response: Response) => void)[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PATCH') return new Promise<Response>(resolve => pending.push(resolve))
    if (url === compact) return response(describeLayout(schema))
    if (url.endsWith('capabilities')) return Response.json({ revision: schema.revision,
      items: [{ id: row.id, version: 1, actions: ['update'] }] })
    if (url.endsWith('pipeline')) return new Response(null, { status: 404 })
    return Response.json({ items: [], total: 0, maxDepth: 3 })
  })
  const leave = { current: null as null | ((proceed: () => void) => void) }
  const open = vi.fn()
  const close = vi.fn()
  try {
    render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}><MemoryRouter>
      <Card schema={schema} id={row.id} admin draft={false} dark={false} csrfToken="csrf"
        opening={recordOpening(undefined, undefined, false)} requestLeave={leave} refresh={async () => {}} onClose={close} />
    </MemoryRouter></QueryClientProvider></I18nProvider>)
    const title = await screen.findByRole('textbox', { name: 'title' })
    const author = screen.getByRole('textbox', { name: 'author' })
    await userEvent.click(title)
    fill('title', 'Green')
    await userEvent.click(author)
    fill('author', 'Kim')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(pending).toHaveLength(1))
    leave.current!(open)
    await click('Close')
    await act(async () => pending[0](Response.json({ id: row.id, version: 2, values: { title: 'Green', author: 'K.' } })))
    expect(pending).toHaveLength(2)
    expect(open).not.toHaveBeenCalled()
    if (outcome === 'edited again') {
      await userEvent.click(title)
      fill('title', 'Gold')
    }
    await act(async () => pending[1](Response.json({ id: row.id, version: 3, values: { title: 'Green', author: 'Kim' } })))
    expect(close).not.toHaveBeenCalled()
    if (outcome === 'accepted') expect(open).toHaveBeenCalledOnce()
    else {
      expect(title).toHaveValue('Gold')
      expect(open).not.toHaveBeenCalled()
    }
  } finally { stream.mockRestore() }
})

it.each(['ready', 'revoked'])('never opens a superseded record while loading its replacement (%s)', async status => {
  const first: live.LiveRecords = { status: 'ready', rows: [{ ...row, version: 1 }] }
  let next: live.LiveRecords = { status: 'connecting', rows: [] }
  const stream = vi.spyOn(live, 'useLiveRecords').mockImplementation(options => options?.id === row.id ? first : next)
  let finishLayout!: () => void
  const layout = new Promise<void>(resolve => { finishLayout = resolve })
  const client = new QueryClient()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === compact) {
      await layout
      return response(describeLayout(schema))
    }
    if (url.endsWith('capabilities')) {
      const { ids: [id] } = JSON.parse(String(init.body))
      return Response.json({ revision: schema.revision, items: [{ id, version: 1, actions: ['update'] }] })
    }
    if (url.endsWith('pipeline')) return new Response(null, { status: 404 })
    return Response.json({ items: [], total: 0, maxDepth: 3 })
  })
  const card = (id: string) => <I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}><MemoryRouter>
    <Card schema={schema} id={id} admin draft={false} dark={false} csrfToken="csrf"
      opening={recordOpening(undefined, undefined, false)} requestLeave={null} refresh={async () => {}} onClose={vi.fn()} />
  </MemoryRouter></QueryClientProvider></I18nProvider>
  try {
    const { rerender, container } = render(card(row.id))
    await waitFor(() => expect(client.isFetching()).toBe(1))
    expect(container.querySelector('[data-record-panel]')).toBeNull()
    rerender(card(nextID))
    if (status === 'revoked') {
      next = { status, rows: [] }
      rerender(card(nextID))
      expect(await screen.findByRole('button', { name: 'Close' })).toBeEnabled()
      expect(screen.queryByRole('textbox')).toBeNull()
      return
    }
    finishLayout()
    await waitFor(() => expect(client.isFetching()).toBe(0))
    rerender(card(nextID))
    expect(container.querySelector('[data-record-panel]')).toBeNull()
    next = { status: 'ready', rows: [{ id: nextID, version: 1, values: { title: 'Green', author: 'A.' } }] }
    rerender(card(nextID))
    expect(await screen.findByRole('textbox', { name: 'author' })).toHaveValue('A.')
    expect(container.querySelectorAll('[data-record-panel]')).toHaveLength(1)
  } finally {
    finishLayout()
    stream.mockRestore()
  }
})

it.each([false, true])('requests linked card placements and keeps their compound wire keys read-only (draft %s)', async draft => {
  const content: Layout = [{ title: '', sections: [{ title: '', columns: 1 }, { title: 'Details', columns: 1 }],
    groups: [{ ...blank(0), rows: [['artist'], ['artist.city']] }, { ...blank(1), rows: [['artist.city'], ['artist.lost']] }] }]
  const initial = { id: row.id, version: 1, values: { ...row.values, artistId: nextID }, relationAccess: { artist: { canOpen: true } },
    relatedValues: { 'artist.cityValue': 'London', 'artist.lost': 'Hidden' } }
  const stream = vi.spyOn(live, 'useLiveRecords').mockReturnValue(draft ? { status: 'idle', rows: [] } : { status: 'ready', rows: [initial] })
  const reads: string[] = []
  const commits: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('capabilities')) return Response.json({ revision: schema.revision,
      items: [{ id: row.id, version: 1, actions: ['update'] }] })
    if (url.includes('/layouts/')) return response(content, 1, linked)
    if (url.endsWith('/Artist/schema')) return Response.json(artist)
    if (url.endsWith('/Artist/query')) {
      expect(JSON.parse(String(init.body))).toMatchObject({ fields: ['title', 'city'], candidateField: 'artist' })
      return Response.json({ items: [{ id: row.id, version: 1, values: { title: 'Jane', cityValue: 'Paris' } }] })
    }
    if (url.endsWith('/drafts/' + row.id + '/save')) {
      commits.push([init.method, JSON.parse(String(init.body))])
      return Response.json({ error: 'invalid_record', issues: [{ field: 'author', code: 'required' }] }, { status: 400 })
    }
    if (url.includes('/drafts/')) {
      reads.push(url)
      if (init.method === 'PATCH') {
        expect(JSON.parse(String(init.body))).toEqual({ revision: 1, values: { artistId: row.id } })
        return Response.json({ ...initial, revision: 2, values: { ...initial.values, artistId: row.id },
          relatedValues: { 'artist.cityValue': 'Paris updated' } })
      }
      return Response.json({ ...initial, revision: 1, relatedValues: url.includes('?') ? initial.relatedValues : undefined })
    }
    if (url.endsWith('pipeline')) return new Response(null, { status: 404 })
    return Response.json({ items: [] })
  })
  try {
    render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}><MemoryRouter>
      <Card schema={linked} id={row.id} admin draft={draft} dark={false} csrfToken="csrf"
        opening={recordOpening(undefined, undefined, false)} requestLeave={null} refresh={async () => {}} onClose={vi.fn()} />
    </MemoryRouter></QueryClientProvider></I18nProvider>)
    expect(await screen.findAllByText('London')).toHaveLength(2)
    expect(screen.getAllByText('Artist.City')).toHaveLength(2)
    expect(screen.queryByRole('textbox', { name: 'Artist.City' })).toBeNull()
    expect(screen.queryByText('Hidden')).toBeNull()
    if (draft) {
      expect(reads.at(-1)).toMatch(/\?relatedFields=artist.city$/)
      await click('Clear')
      expect(screen.queryByText('London')).toBeNull()
      await userEvent.click(await screen.findByRole('combobox'))
      await userEvent.click(await screen.findByRole('option', { name: 'Jane' }))
      expect(await screen.findAllByText('Paris')).toHaveLength(2)
      expect(screen.queryByText('London')).toBeNull()
      await click('Save')
      await screen.findAllByRole('alert')
      expect(commits).toEqual([['POST', { revision: 2 }]])
      expect(await screen.findAllByText('Paris updated')).toHaveLength(2)
      expect(reads.at(-1)).toMatch(/\?relatedFields=artist.city$/)
    } else expect(stream).toHaveBeenLastCalledWith(expect.objectContaining({
      query: { fields: Object.keys(linked.fields), relatedFields: ['artist.city'] },
    }))
  } finally { stream.mockRestore() }
})

type Display = {
  id?: string; columns?: CardColumns; user?: string; draft?: boolean; focusComments?: string; issues?: RecordRequestError['issues']
  tasksEnabled?: boolean; historyEnabled?: boolean
}

function reader(layout: Layout, discussion = () => Response.json({ canComment: true, canAttach: true, items: [] }), model = schema, sample: RecordProjection = row) {
  const client = new QueryClient()
  const writes: Record<string, unknown>[] = []
  const readComments = vi.fn(discussion)
  let personal = { revision: 1, values: { cardWidth: 760 } }
  const snapshot = () => ({ canManage: false, workspace: { revision: 2, formatVersion: 1, values: {} }, personal })
  client.setQueryData(['web', 'workspace', 'first'], snapshot())
  client.setQueryData(['web', 'workspace', 'second'], { ...snapshot(), personal: { revision: 0, values: {} } })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/workspace/preferences') {
      const body = JSON.parse(String(init.body))
      expect(init.method).toBe('PUT')
      expect(body).toMatchObject({ workspaceRevision: 2, revision: personal.revision, values: { cardWidth: 760 } })
      writes.push(body.values)
      personal = { revision: personal.revision + 1, values: body.values }
      return Response.json(snapshot())
    }
    if (url.endsWith('/comments')) return readComments()
    if (url === '/api/web/tags') return Response.json({ version: 1, items: [
      { key: 'design', label: 'Design', color: '#64748b', active: true },
    ] })
    if (url.includes('/layouts/')) return response(layout, 5, model)
    if (url.endsWith('/history') || url.endsWith('/tasks/query')) return Response.json({ items: [] })
    if (url.endsWith('/attachment-tree')) return Response.json({ items: [], maxDepth: 3 })
    throw new Error(url)
  })
  function Host({ id = row.id, user = 'first', draft, focusComments, issues = [], tasksEnabled, historyEnabled }: Display) {
    const prefs = useWorkspacePreferences(user, 'csrf')
    const sections = usePersonalDocument('cardSections', cardSections, prefs)
    return <CardSectionsContext.Provider value={sections}>
      <CardLayout key={id + draft} dark={false} schema={model} admin={false}
        csrfToken="csrf" version={draft ? undefined : 2} row={{ ...sample, id }} editing={false} configure={vi.fn()}
        writable={false} issues={issues} focusComments={focusComments} tasksEnabled={tasksEnabled} historyEnabled={historyEnabled} />
    </CardSectionsContext.Provider>
  }
  const show = (display: Display) => <I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <CardColumnsContext value={display.columns ?? 1}>
      <FieldSet locale="en" usage="card"><Host key={display.user} {...display} /></FieldSet>
    </CardColumnsContext>
  </QueryClientProvider></I18nProvider>
  const view = render(show({}))
  return { writes, readComments, show: (display: Display) => view.rerender(show(display)) }
}

const described: Schema = { ...schema, descriptionField: 'description', tagField: 'tags', fields: {
  ...schema.fields, description: { ...field('description'), type: 'rich_text' }, publisher: field('publisher'),
  tags: { ...field('tags'), type: 'multi_enum', multiple: true },
} }
const album = { ...row, values: { ...row.values, description: null, publisher: 'Records', tags: [] } }

it('pins the primary checklist in existing layouts and leaves other checklists configurable', async () => {
  const checklist = { type: 'checklist', multiple: true, create: true, update: true, attributes: [
    { key: 'checklistText', kind: 'text', role: 'text', sortable: false },
    { key: 'checklistChecked', kind: 'boolean', role: 'checked', sortable: false },
  ] }
  const model = { ...described, fields: { ...described.fields, checklist, packing: { ...checklist,
    attributes: checklist.attributes.map(attr => ({ ...attr, key: attr.key.replace('checklist', 'packing') })),
  } } }
  expect(layoutFields(describeLayout(model))).toContain('packing')
  expect(layoutFields(describeLayout(model))).not.toContain('checklist')
  const layout = describeLayout(schema)
  const { show } = reader(layout, undefined, model, { ...album, values: {
    ...album.values, checklist: [{ text: 'Call back', checked: true }], packing: [],
  } })
  for (const display of [{}, { columns: 2 }, { columns: 3 }, { draft: true }] as const) {
    show(display)
    expect(await screen.findByRole('checkbox', { name: 'Call back' })).toBeChecked()
    expect(document.querySelector('[data-card-checklist] + [data-card-description]')).toBeTruthy()
    expect(document.querySelectorAll('[data-placement=checklist]')).toHaveLength(1)
  }
  expect(layoutFields(layout)).toEqual(['author'])
})

it('leaves no extra divider for an empty read-only checklist', async () => {
  const model = { ...described, fields: { ...described.fields,
    checklist: { ...field('checklist'), type: 'checklist', multiple: true, update: false },
  } }
  reader(describeLayout(schema), undefined, model, { ...album, values: { ...album.values, checklist: [] } })
  expect(await screen.findByRole('textbox', { name: 'description' })).toBeVisible()
  expect(document.querySelector('[data-card-checklist]')).toBeNull()
})

it('adds the schema description to older saved and creation layouts before tags', async () => {
  const layout = describeLayout(schema)
  const { show } = reader(layout, undefined, described, album)
  const fields = () => [...document.querySelectorAll<HTMLElement>('[data-card-block="main"] [data-placement]')]
    .map(item => item.dataset.placement)
  for (const display of [{}, { columns: 2 }, { columns: 3 }, { draft: true }] as const) {
    show(display)
    const editor = await screen.findByRole('textbox', { name: 'description' })
    expect(editor.closest('[data-card-description]')).toBeTruthy()
    expect(fields()).toEqual(['author', 'description', 'tags'])
    if ('draft' in display) expect(editor).toHaveAttribute('contenteditable', 'true')
    else expect(editor).toHaveAttribute('aria-readonly', 'true')
  }
  expect(layoutFields(layout)).not.toContain('description')
})

it('honours the saved editor boundary and ignores obsolete placements outside the main block', async () => {
  const layout: Layout = [{ title: '', sections: [{ title: '', columns: 1 }, { title: 'Details', columns: 1 }], groups: [
    { ...blank(0), rows: [['author'], ['description'], ['publisher']] },
    { ...blank(1), rows: [['description']] },
  ] }]
  mount(() => response(layout, 5, described), true, album, described, vi.fn())
  const editor = await screen.findByRole('textbox', { name: 'description' })
  expect(editor).toHaveAttribute('contenteditable', 'true')
  expect(document.querySelectorAll('[data-placement="description"]')).toHaveLength(1)
  const main = editor.closest<HTMLElement>('[data-card-block="main"]')!
  expect([...main.querySelectorAll<HTMLElement>('[data-placement]')].map(item => item.dataset.placement))
    .toEqual(['author', 'description', 'publisher', 'tags'])
  await click('Layout settings')
  expect(main.querySelector('[data-placement="description"] [data-placement-handle]')).toBeNull()
  expect(main.querySelector('[data-placement="publisher"] [data-placement-handle]')).toBeTruthy()
  await click('Main block')
  await command('Visible fields')
  const menu = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  expect(menu.queryByRole('button', { name: 'description' })).toBeNull()
  await userEvent.click(menu.getByRole('button', { name: 'author', pressed: true }))
  await userEvent.click(await menu.findByRole('button', { name: 'author', pressed: false }))
  expect([...main.querySelectorAll<HTMLElement>('[data-placement]')].map(item => item.dataset.placement))
    .toEqual(['author', 'description', 'publisher', 'tags'])
})

it('does not reintroduce a hidden description from an imported placement', async () => {
  const layout: Layout = [{ title: 'Other', groups: [{ ...blank(0), rows: [['author'], ['description']] }] }]
  reader(layout, undefined, described, { ...album, ruleStates: { description: { visible: false } } })
  expect(await screen.findByText('K.')).toBeVisible()
  expect(document.querySelector('[data-card-description], [data-placement="description"]')).toBeNull()
})

it('uses compact visibility for saved records and create visibility for drafts without a pinned group', async () => {
  const layout: Layout = [{ title: 'Details', groups: [{ ...blank(0), rows: [['author']] }] }]
  const model = { ...described, fields: { ...described.fields, description: {
    ...described.fields.description, settings: { presentation: { compact: false, detail: true, create: true } },
  } } }
  const { show } = reader(layout, undefined, model, album)
  expect(await screen.findByText('K.')).toBeVisible()
  expect(document.querySelector('[data-card-description]')).toBeNull()
  show({ columns: 3 })
  expect(document.querySelector('[data-card-description]')).toBeNull()
  show({ draft: true })
  expect(await screen.findByDisplayValue('K.')).toBeVisible()
  expect((await screen.findByRole('textbox', { name: 'description' })).closest('[data-card-block="main"]')).toBeTruthy()
})

it('keeps the imported primary block and managed tags above every tab without an empty Data section', async () => {
  const model: Schema = { ...schema, tagField: 'tags', fields: { ...schema.fields,
    tags: { type: 'multi_enum', multiple: true, create: true, update: true,
      settings: { presentation: { list: false, layoutEditor: false, compact: false, detail: false, create: false } },
      attributes: [{ key: 'tags', role: 'value', kind: 'text', sortable: false }] },
  } }
  const first: LayoutGroup = { title: '', style: 'linear', width: 'full', labelWidth: 160, widget: 'fields',
    rows: [['author']], settings: { author: { labelWidth: 150 } } }
  const main: Layout[number] = { title: '', titleKey: 'main', sections: [
    { title: '', columns: 1 }, { title: 'Data', columns: 1, collapsed: true },
  ], groups: [first, { ...first, section: 1, settings: undefined, rows: [['tags']] }] }
  const tabs: Layout = [main, { title: 'Other', groups: [{ ...first, settings: undefined, widget: 'history', rows: [] }] }]
  const { show } = reader(tabs, undefined, model, { ...row, values: { ...row.values, tags: ['design'] } })
  const primary = (await screen.findByText('K.')).closest<HTMLElement>('[data-card-block="main"]')!
  const tags = await within(primary).findByText('Design')
  expect(tags.closest('[data-card-tags]')).toBeTruthy()
  expect(within(primary).queryByRole('button', { name: 'Add tag' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Data' })).toBeNull()
  expect(screen.queryByRole('tab', { name: 'Other' })).toBeNull()
  const tabsElement = screen.getByRole('tab', { name: 'History' })
  expect(primary.compareDocumentPosition(tabsElement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  await userEvent.click(tabsElement)
  expect(screen.getByText('Design')).toBe(tags)
  expect(within(primary).getByText('K.')).toBeVisible()
  show({ columns: 3 })
  expect(await screen.findByText('Design')).toBe(tags)
  expect(tabsElement).toHaveAttribute('aria-selected', 'true')
})

it('retains the discussion across imported v5 contact tabs and separates identically titled placements', async () => {
  // ConvertPresentation emits a section per service. The source selects
  // the second tab and its service list does not include comments.
  const contact = { ...schema, object: 'Contact', titleField: 'name', fields: { name: field('name'), email: field('email') } }
  const email: LayoutGroup = { title: '', style: 'linear', width: 'full', labelWidth: 160, widget: 'fields', rows: [['email']] }
  const services = ['tasks', 'files', 'history'] as const
  const { show, readComments } = reader([
    { title: 'Other', sections: [{ title: 'Data', columns: 1, collapsed: true }], groups: [email] },
    { title: 'General', start: true, sections: [{ title: 'Data', columns: 1 }, ...services.map(() => ({ title: '', columns: 1 }))],
      groups: [email, ...services.map((widget, index) => ({ ...email, widget, section: index + 1, rows: [] }))] },
  ], undefined, contact, { object: 'Contact', id: row.id, values: { name: 'Example', email: 'test@example.com' } })
  const editor = await screen.findByRole('textbox', { name: 'Record comment' })
  expect(screen.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.queryByRole('tab', { name: 'Tasks' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'History' })).toBeNull()
  show({ tasksEnabled: true })
  await click('Data')
  for (const name of ['Tasks', 'Files', 'History']) {
    await userEvent.click(screen.getByRole('tab', { name }))
    expect(screen.getByRole('tabpanel', { name })).toBeVisible()
    expect(screen.getByRole('textbox', { name: 'Record comment' })).toBe(editor)
  }
  await userEvent.click(screen.getByRole('tab', { name: 'Other' }))
  await click('Data')
  expect(screen.getByText('test@example.com')).toBeVisible()
  expect(screen.getByText('test@example.com').closest('[data-field-layout]')).toHaveAttribute('data-field-layout', 'tile')
  expect(screen.getByRole('textbox', { name: 'Record comment' })).toBe(editor)
  expect(readComments).toHaveBeenCalledTimes(1)
  show({ id: nextID, historyEnabled: false })
  await screen.findByRole('tab', { name: 'General' })
  expect(screen.getByRole('button', { name: 'Data' })).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('tab', { name: 'History' })).toBeNull()
  expect(screen.queryByRole('tab', { name: 'Tasks' })).toBeNull()
  expect(screen.getByRole('tab', { name: 'Files' })).toBeVisible()
  await userEvent.click(screen.getByRole('tab', { name: 'Other' }))
  expect(screen.getByRole('button', { name: 'Data' })).toHaveAttribute('aria-expanded', 'true')
  expect(readComments).toHaveBeenCalledTimes(2)
})

it('remembers sibling sections, widgets and the fallback thread independently per reader and layout', async () => {
  const widget = { ...blank(0), title: 'Inner', rows: [['author']] }
  const { show, writes } = reader([{ title: 'Parts', sections: [
    { title: 'Part', columns: 1 }, { title: 'Part', columns: 1, collapsed: true },
  ], groups: [widget, { ...widget, section: 1 }] }])
  const parts = () => screen.getAllByRole('button', { name: 'Part' })
  await screen.findByRole('textbox', { name: 'Record comment' })
  expect(parts()[1]).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('button', { name: 'Tab options' })).toBeNull()
  await click('Inner')
  await userEvent.click(parts()[0])
  await userEvent.click(parts()[1])
  await click('Comments')
  show({ id: nextID })
  await screen.findByRole('button', { name: 'Comments' })
  expect(parts()[0]).toHaveAttribute('aria-expanded', 'false')
  expect(parts()[1]).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByRole('button', { name: 'Comments' })).toHaveAttribute('aria-expanded', 'false')
  expect(screen.getByRole('button', { name: 'Inner' })).toHaveAttribute('aria-expanded', 'true')
  await waitFor(() => expect(writes.at(-1)).toMatchObject({ cardSections: { 'Album.compact': {
    version: 5, open: { '0.widget.0': false, '0.section.0': false, '0.section.1': true, comments: false },
  } } }))
  show({ id: nextID, columns: 2 })
  expect(parts()[0]).toHaveAttribute('aria-expanded', 'false')
  expect(parts()[1]).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByRole('button', { name: 'Comments' })).toHaveAttribute('aria-expanded', 'false')
  for (const display of [{ user: 'second' }, { draft: true }]) {
    show(display)
    await screen.findAllByRole('button', { name: 'Part' })
    expect(parts()[0]).toHaveAttribute('aria-expanded', 'true')
    expect(parts()[1]).toHaveAttribute('aria-expanded', 'false')
    if (display.draft) expect(screen.queryByRole('button', { name: 'Comments' })).toBeNull()
  }
  show({})
  await screen.findAllByRole('button', { name: 'Part' })
  await userEvent.click(parts()[0])
  expect(screen.getAllByRole('button', { name: 'Inner' })[0]).toHaveAttribute('aria-expanded', 'false')
})

it('hides an unavailable implicit thread and does not request it for drafts', async () => {
  const { readComments, show } = reader([{ title: '', groups: [{ ...blank(0), rows: [['author']] }] }],
    () => new Response(null, { status: 403 }))
  await screen.findByText('K.')
  await waitFor(() => expect(readComments).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(document.querySelector('[data-card-block="comments"]')).toBeNull())
  expect(screen.queryByRole('textbox', { name: 'Record comment' })).toBeNull()
  show({ draft: true })
  await screen.findByRole('tab')
  expect(readComments).toHaveBeenCalledTimes(1)
})

it('keeps named discussions in the dock across deep links and reveals field errors without saving the reveal', async () => {
  const { show, writes, readComments } = reader([
    { title: 'Intro', groups: [blank(0)] },
    { title: 'Data', sections: [{ title: 'Bio', collapsed: true, columns: 1 }],
      groups: [{ ...blank(0), title: 'By', collapsed: true, rows: [['author']] }] },
    { title: 'Notes', sections: [{ title: 'Messages', collapsed: true, columns: 1 }],
      groups: [{ ...blank(0, 'comments'), title: 'Thread', collapsed: true }] },
  ])
  await screen.findByRole('tab', { name: 'Intro' })
  const editor = await screen.findByRole('textbox', { name: 'Record comment' })
  expect(editor.closest('[data-card-block="comments"]')).toBeTruthy()
  expect(screen.queryByRole('tab', { name: 'Notes' })).toBeNull()
  await userEvent.click(screen.getByRole('tab', { name: 'Files' }))
  show({ focusComments: nextID })
  expect(screen.getByRole('textbox', { name: 'Record comment' })).toBe(editor)
  expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true')
  expect(readComments).toHaveBeenCalledTimes(1)
  show({ issues: [{ code: 'required', field: 'author', object: row.object, id: row.id }] })
  expect(await screen.findByText('K.')).toBeVisible()
  expect(screen.getByRole('tab', { name: 'Data' })).toHaveAttribute('aria-selected', 'true')
  show({ issues: [] })
  expect(screen.getByText('K.')).toBeVisible()
  expect(writes).toEqual([])
})

it('adds service counts to a field-only layout and hides a forbidden file tree without changing the editor', async () => {
  const layout: Layout = [{ title: 'Intro', groups: [{ ...blank(0), rows: [['author']] }] }]
  const fileTree = vi.fn(() => new Response(null, { status: 403 }))
  const fetch = mount(() => response(layout), true, row, schema, undefined, fileTree)
  const editor = await screen.findByRole('textbox', { name: 'Record comment' })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fileTree).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(screen.getByRole('tab', { name: 'History' })).toHaveAccessibleDescription('0'))
  expect(screen.queryByRole('tab', { name: 'Files' })).toBeNull()
  expect(screen.getByRole('tab', { name: 'Intro' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByRole('textbox', { name: 'Record comment' })).toBe(editor)
  await click('Layout settings')
  expect(screen.getAllByRole('tab')).toHaveLength(2)
  expect(screen.getByRole('tab', { name: 'History' })).toBeVisible()
  expect(screen.getByRole('tab', { name: 'Intro' })).toBeVisible()
})

it.each([true, false])('uses primary fields and one links section in imported task layouts (booking %s)', async canBook => {
  const many = { type: 'relation_many', multiple: true, create: true, update: true,
    relation: 'many', attributes: [], targets: ['PlanningResource'] }
  const dependency = { ...many, targets: ['Task'] }
  const model = translateSchema({ ...schema, object: 'Task', fields: {
    title: field('title'),
    completedAt: { ...field('completedAt'), type: 'datetime', update: false, create: false },
    isCrmRoot: { ...field('isCrmRoot'), type: 'boolean', update: false, create: false },
    status: { ...field('status'), type: 'enum', settings: { options: ['open', 'in_progress', 'completed'] } },
    requestedPerformers: many, requestedResources: many,
    relatedTasks: dependency, predecessors: dependency, successors: { ...dependency, update: false, create: false },
  } }, 'en')
  const layout: Layout = [{ title: '', groups: [
    { ...blank(0), rows: [['status'], ['isCrmRoot'], ['predecessors']], settings: { predecessors: { title: 'After' } } },
    blank(0, 'taskContexts'),
    { ...blank(0), rows: [['requestedPerformers'], ['requestedResources'], ['completedAt']] },
  ] }]
  const record = { object: 'Task', id: row.id, relationAccess: { board: { canOpen: true } },
    values: { title: 'Order', boardId: nextID, completedAt: '2026-02-13T10:15:00Z',
    isCrmRoot: true, status: 'completed',
    predecessors: [{ id: nextID, name: 'Proofread', canOpen: true }], successors: [],
    requestedPerformers: [{ id: '439d64f1-2432-4453-a3ba-911d5c9ca0cd', name: 'Director', canOpen: true }],
    requestedResources: [{ id: '439d64f1-2432-4453-a3ba-911d5c9ca0ce', name: 'Studio', canOpen: true }],
  } }
  const client = new QueryClient()
  const readable = canBook ? ['Booking', 'Occupancy', 'PlanningResource'] : ['PlanningResource']
  const catalog = { revision: model.revision, items: readable.map(object => ({ object, navigation: false, actions: ['read'] })) }
  client.setQueryData(['crm', 'catalog', undefined], catalog)
  const fetch = mount(url => {
    if (url.endsWith('/TaskBoard/query')) return Response.json({ items: [{ id: nextID, version: 1,
      values: { resources: [...record.values.requestedPerformers, ...record.values.requestedResources] } }] })
    if (url === '/api/web/tasks/contexts') return Response.json({ items: [{ id: row.id, object: 'Deal', title: 'Design' }] })
    if (url === '/api/web/records') return Response.json(catalog)
    if (url.endsWith('/layouts/compact')) return response(layout, 3, model)
    throw new Error(url)
  }, false, record, model, undefined, undefined, client)
  await screen.findByText('Design')
  for (const name of ['completedAt', 'isCrmRoot', 'status']) {
    expect(document.querySelector('[data-placement="' + name + '"]')).toBeNull()
  }
  expect(document.querySelector('[data-placement="requestedPerformers"]')).toBeNull()
  expect(await screen.findByText('Proofread')).toBeVisible()
  expect(screen.getByText('Blocking tasks')).toBeVisible()
  expect(document.querySelectorAll('[data-placement="relatedTasks"]')).toHaveLength(1)
  expect(screen.getByText('Waiting tasks')).toBeVisible()
  expect(document.querySelectorAll('[data-placement="predecessors"]')).toHaveLength(1)
  expect(screen.queryByRole('button', { name: 'Add waiting task' })).toBeNull()
  expect(screen.queryByText('Completed')).toBeNull()
  if (!canBook) {
    expect(screen.queryByRole('tab', { name: 'Resources' })).toBeNull()
    expect(screen.queryByText('Director')).toBeNull()
    expect(screen.queryByText('Studio')).toBeNull()
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/TaskBoard/query'))).toBe(false)
    return
  }
  await userEvent.click(await screen.findByRole('tab', { name: 'Resources' }))
  await screen.findByText('Director')
  await screen.findByText('Studio')
  for (const name of ['requestedPerformers', 'requestedResources']) {
    expect(document.querySelector('[role=tabpanel] [data-placement="' + name + '"]')).toBeVisible()
  }
})

it('opens and edits a task list template independently from the common card and keeps the root link intact', async () => {
  const task = { ...schema, object: 'Task' }
  const project = '2f3dbe68-bb32-48a5-b80a-123456789ac1'
  const note = '2f3dbe68-bb32-48a5-b80a-123456789ac2'
  const layout: Layout = [{ formatVersion: 2, title: '', sections: [{ title: '', columns: 1 }, { title: 'Details', columns: 1 }],
    groups: [blank(0), blank(0, 'taskContexts'), { ...blank(1), rows: [['author']] }] }]
  expect(parseLayout(layout, ['author'], schema)).toBeUndefined()
  expect(parseLayout(layout, ['author'], task)).toEqual(layout)
  const open = vi.fn()
  const path = '/api/web/records/Task/layouts/compactList' + row.id.replaceAll('-', '')
  const fetch = mount((url, init) => {
    if (url === '/api/web/tasks/contexts') return Response.json({
      items: [{ id: project, object: 'Project', title: 'Moon' },
        { id: note, object: 'Note', title: 'Bluebird', removable: true }],
      templates: { compact: path.split('/').at(-1) },
    })
    if (url === '/api/web/records') return Response.json({ revision: task.revision, items: [] })
    if (url !== path) throw new Error(url)
    if (init.method === 'GET') return response(layout, 8, task)
    return Response.json({ ...JSON.parse(String(init.body)), version: 9 })
  }, true, { ...row, object: 'Task' }, task, open)
  await userEvent.click(await screen.findByRole('link', { name: 'Moon' }))
  expect(open).toHaveBeenCalledWith('Project', project)
  expect(screen.getByText('Moon').closest('[data-field-layout]')).toHaveAttribute('data-field-layout', 'linear')
  expect(screen.queryByText('Bluebird')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Unlink' })).toBeNull()
  await click('Layout settings')
  expect(document.querySelector('[data-widget=taskContexts]')).toBeNull()
  await userEvent.click(within(document.querySelector<HTMLElement>('[data-layout-section="1"]')!).getByText('Details'))
  fill('Section name', 'Location')
  await userEvent.keyboard('{Enter}')
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  const [, write] = fetch.mock.calls.find(([url, init]) => url === path && init.method === 'PUT')!
  const body = JSON.parse(String(write.body))
  expect(body.version).toBe(8)
  expect(body.content[0].sections[1].title).toBe('Location')
  expect(body.content[0].groups[0].rows).toEqual([['@crm']])
  expect(body.content[0].groups[1].rows).toEqual([['author']])
  expect(body.fields).toEqual(['author'])
  expect(parseLayout(body.content, body.fields, task)).toEqual(body.content)
  expect(parseLayout(body.content, body.fields, schema)).toBeUndefined()
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/layouts/compact'))).toBe(false)
})

it.each(['crm:Deal', 'inbox', undefined])('respects authorized task scope %s without a link or a template', async scope => {
  const model = { ...schema, object: 'Task', fields: { ...schema.fields, note: field('note'), shared: field('shared') },
    taskFieldScopes: { author: 'crm:Deal', note: 'inbox' } }
  const layout: Layout = [{ title: '', groups: [{ ...blank(0), rows: [['shared'], ['author'], ['note']] }] }]
  mount(url => {
    if (url === '/api/web/tasks/contexts') return Response.json({ items: [], scope })
    if (url.endsWith('/layouts/compact')) return response(layout, 3, model)
    throw new Error(url)
  }, false, { ...row, object: 'Task', values: { ...row.values, note: 'Personal', shared: 'Common' } }, model)
  await screen.findByText('Common')
  expect(!!screen.queryByText('K.')).toBe(scope === 'crm:Deal')
  expect(!!screen.queryByText('Personal')).toBe(scope === 'inbox')
})

it('falls back to the common task layout if the template is no longer available', async () => {
  const model = { ...schema, object: 'Task' }
  const layout: Layout = [{ title: '', groups: [{ ...blank(0), rows: [['author']] }] }]
  const fetch = mount(url => {
    if (url === '/api/web/tasks/contexts') return Response.json({ items: [], templates: { compact: 'compactInbox' } })
    if (url.endsWith('/layouts/compactInbox')) return new Response(null, { status: 404 })
    if (url.endsWith('/layouts/compact')) return response(layout, 3, model)
    throw new Error(url)
  }, false, { ...row, object: 'Task' }, model)
  await screen.findByText('K.')
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/tasks/contexts', '/api/web/records/Task/layouts/compactInbox',
    '/api/web/records/Task/layouts/compact'])
})

it('restricts a card metric to its current record and never queries a removed relation', async () => {
  const album = { ...field('album'), type: 'relation', targets: ['Album'], relation: 'one',
    attributes: [{ key: 'albumId', role: 'id', kind: 'uuid', sortable: true, operators: ['has'] }] }
  const source = { ...schema, object: 'Track', fields: { name: field('name'), album } }
  const layout: Layout = [{ title: '', groups: [
    { ...blank(0, 'analytics'), analytics, title: 'Tracks' },
    { ...blank(0, 'analytics'), analytics: { ...analytics, id: 'old', relationField: 'removed' }, title: 'Old' },
  ] }]
  const reads: unknown[] = []
  vi.stubGlobal('WebSocket', class { close() {} })
  mount((url, init) => {
    if (url === compact) return response(layout)
    if (url === '/api/web/records/Track/schema') return Response.json(source)
    if (url === '/api/web/presentation/analytics') {
      reads.push(JSON.parse(String(init.body)))
      return Response.json({ scope: { revision: 'r1', acl: 1, cursor: 1, objects: ['Track'] },
        groups: [{ keys: [], values: [27], drilldown: {} }] })
    }
    throw new Error(url)
  })
  await screen.findByText('27')
  await screen.findByText(/source has changed/)
  expect(reads).toEqual([{ object: 'Track', kind: 'metric', measures: [{ op: 'count' }], query: {
    filter: { op: 'and', args: [analytics.filter, { field: 'album', op: 'has', value: row.id }] },
  } }])
})

it('binds a same-object widget to only the open record, even when it also has a filter', async () => {
  const filter = { field: 'title', op: 'eq', value: 'Blue' }
  const widget = { id: 'self', title: 'This album', object: 'Album', kind: 'metric', op: 'count', currentRecord: true, filter } as const
  const layout: Layout = [{ title: '', groups: [
    { ...blank(0, 'analytics'), analytics: widget, title: widget.title },
    { ...blank(0, 'analytics'), analytics: { ...widget, id: 'wrong', object: 'Track' }, title: 'Wrong' },
  ] }]
  const reads: unknown[] = []
  vi.stubGlobal('WebSocket', class { close() {} })
  mount((url, init) => {
    if (url === compact) return response(layout)
    if (url === '/api/web/records/Album/schema') return Response.json(schema)
    if (url === '/api/web/records/Track/schema') return Response.json({ ...schema, object: 'Track' })
    if (url === '/api/web/presentation/analytics') {
      reads.push(JSON.parse(String(init.body)))
      return Response.json({ scope: { revision: 'r1', acl: 1, cursor: 1, objects: ['Album'] },
        groups: [{ keys: [], values: [1] }] })
    }
    throw new Error(url)
  })
  await screen.findByText('1')
  await screen.findByText(/source has changed/)
  expect(reads).toEqual([{ object: 'Album', recordId: row.id, kind: 'metric', measures: [{ op: 'count' }], query: { filter } }])
})

it('drops an unlinked new node only after the last reference in the draft disappears', () => {
  const child = { object: 'Artist', id: '8570cdd4-ec3b-41fd-92b5-48a685fd58a7', values: {} }
  const relation = { ...field('artists'), multiple: true, relation: 'many' }
  const owner = { ...schema, fields: {
    ...schema.fields, artists: relation, guests: relation, lead: { ...field('lead'), relation: 'one',
      attributes: [{ key: 'leadId', role: 'id', kind: 'uuid', sortable: false }] },
  } }
  const members = [{ id: child.id }]
  const draft = { id: row.id, revision: 1, related: [child], values: { artists: members, guests: members } }
  expect(detachedMembers(owner, draft, { artists: [] })).toEqual([])
  expect(detachedMembers(owner, draft, { artists: [], guests: [], leadId: child.id })).toEqual([])
  expect(detachedMembers(owner, draft, { artists: [], guests: [], title: child.id })).toEqual([child.id])
  const another = { ...child, id: '895cbe1a-d723-48f5-9551-1b3e4465de1a', values: { mentorId: child.id } }
  expect(detachedMembers(owner, { ...draft, related: [child, another] }, { artists: [], guests: [] })).toEqual([])
  expect(detachedMembers(owner, draft, { title: 'changed' })).toEqual([])
  const nested = { ...draft, related: [child, another], values: { leadId: another.id } }
  expect(detachedMembers(owner, nested, { leadId: null })).toEqual([child.id, another.id])
  expect(detachedMembers(owner, nested, { leadId: child.id })).toEqual([another.id])
  expect(detachedMembers(owner, nested, {}, [{ ...another, values: { mentorId: null } }])).toEqual([child.id])
})

it('keeps section order, field overrides and dependencies consistent across tab moves', () => {
  const model = { ...schema, titleField: undefined }
  const layout = describeLayout(model)
  const tab = layout[0]
  tab.sections = [{ title: 'A', columns: 1 }, { title: 'B', columns: 3 }]
  tab.groups.push(blank(1))
  setPlacement(tab.groups[0], 'title', { style: 'tile', units: 2 })
  placeField(layout, { tab: 0, group: 1 }, 'title', true)
  expect(tab.groups[0].settings).toEqual({ title: { style: 'tile', units: 2 } })
  expect(tab.groups[1].settings).toBeUndefined()
  setPlacement(tab.groups[1], 'title', { title: 'Alias', units: 3 })
  expect(layoutFields(layout)).toEqual(['title', 'author'])
  expect(parseLayout(layout, ['title', 'author'], model)).toEqual(layout)
  expect(parseLayout(layout, ['title', 'author', 'title'], model)).toBeUndefined()
  const alias = { tab: 0, group: 1, field: 'title' }
  const author = { tab: 0, group: 0, field: 'author' }
  expect(swapFields(layout, alias, author, model)).toBeUndefined()
  expect(transferWidget(layout, alias, 0, 0)).toEqual(alias)
  removePlacement(tab.groups[0], 'title')
  const swapped = swapFields(layout, alias, author, model)!
  expect(swapped[0].groups[0].settings).toEqual({ title: { title: 'Alias' } })
  expect(swapped[0].groups[1].settings).toEqual({ author: { units: 3 } })
  expect(swapped[0].groups[0].rows).toEqual([['title']])
  expect(tab.groups[0].rows).toEqual([['author']])
  moveSection(tab, 1, 0)
  expect(tab.sections[0].title).toBe('B')
  expect(tab.groups[1].section).toBe(0)
  transferWidget(layout, { tab: 0, group: 1 }, 1, 0)
  removeSection(tab, 0)
  expect(layout[1].groups[1].settings?.title?.units).toBe(3)
  placeField(layout, { tab: 0, group: 0 }, 'title', false)
  expect(layout[1].groups[1].rows).toEqual([['title']])
  expect(parseLayout(layout, ['title', 'author'], model)).toEqual(layout)
})

it('moves the local placement between widgets of the same section and rejects duplicate rows there', () => {
  const model = { ...schema, titleField: undefined }
  const layout = describeLayout(model)
  const { groups } = layout[0]
  groups.push(blank(0))
  setPlacement(groups[0], 'title', { title: 'Local' })
  placeField(layout, { tab: 0, group: 1 }, 'title', true)
  expect(groups[0].rows).toEqual([['author']])
  expect(groups[0].settings).toBeUndefined()
  expect(groups[1].settings?.title).toEqual({ title: 'Local' })
  groups[0].rows.push(['title'])
  expect(parseLayout(layout, ['title', 'author'], model)).toBeUndefined()
})

it('rejects invalid section references, detached overrides, duplicate starts and non-relations in a relation widget', () => {
  const layout = describeLayout(schema)
  const item = layout[0].groups[0]
  const valid = () => parseLayout(layout, ['author'], schema)
  item.section = 2
  expect(valid()).toBeUndefined()
  delete item.section
  item.settings = { hidden: { title: 'Old' } }
  expect(valid()).toBeUndefined()
  delete item.settings
  item.widget = 'relations'
  expect(valid()).toBeUndefined()
  item.widget = 'fields'
  layout[0].start = true
  layout[1].start = true
  expect(valid()).toBeUndefined()
  delete layout[0].start
  expect(valid()).toEqual(layout)
})

it('drops a tile in available space and prunes the empty source row without losing its label', () => {
  const model = { ...schema, fields: { ...schema.fields, publisher: field('publisher') } }
  const layout: Layout = [{ title: 'Details', groups: [
    { ...blank(0), rows: [['author']], settings: { author: { title: 'Author', units: 3 } } },
    { ...blank(0), rows: [['publisher']], settings: { publisher: { units: 2 } } },
  ] }]
  const from = { tab: 0, group: 0, row: 0, field: 'author' }
  const target = { tab: 0, group: 1, row: 0 }
  expect(dropInRow(layout, from, target, model, 0)).toBeUndefined()
  const next = dropInRow(layout, from, target, model, 2)!
  expect(next[0].groups[0].rows).toEqual([])
  expect(next[0].groups[0].settings).toBeUndefined()
  expect(next[0].groups[1].rows).toEqual([['publisher', 'author']])
  expect(next[0].groups[1].settings).toEqual({ author: { title: 'Author', units: 2 }, publisher: { units: 2 } })
  expect(layout[0].groups[0].rows).toEqual([['author']])
  expect(parseLayout(next, layoutFields(next), model)).toEqual(next)
})

it('adds linear fields in new rows without exposing a manual row command', async () => {
  const model = { ...schema, fields: { ...schema.fields, publisher: field('publisher'), artist: field('artist') } }
  const fetch = mount((_, init) => init.method === 'GET' ? response(describeLayout(schema))
    : Response.json({ ...JSON.parse(String(init.body)), version: 6 }), true, row, model)
  await click('Layout settings')
  await click('Main block')
  await command('Visible fields')
  await userEvent.click(await screen.findByRole('button', { name: 'publisher', pressed: false }))
  expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull()
  expect(document.querySelector('[data-layout-row="1"] [data-placement="publisher"]')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Add row' })).toBeNull()
  await userEvent.click(await screen.findByRole('button', { name: 'artist', pressed: false }))
  await userEvent.keyboard('{Escape}{Escape}')
  expect(document.querySelector('[data-layout-row="2"] [data-placement="artist"]')).toBeVisible()
  expect(fetch).toHaveBeenCalledTimes(1)
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  const body = JSON.parse(String(fetch.mock.calls[1][1].body))
  expect(body.content[0].groups[0].rows).toEqual([['author'], ['publisher'], ['artist']])
})

it('renders the same placements in edit mode, previews a new section and publishes against the captured version', async () => {
  const fetch = mount((url, init) => {
    expect(url).toBe(compact)
    if (init.method === 'GET') return response(describeLayout(schema))
    return Response.json({ ...JSON.parse(String(init.body)), version: 6 })
  })
  await screen.findByText('Blue')
  const fieldNode = screen.getByText('Blue').closest('[data-placement]')
  expect(fieldNode?.closest('[data-card-title]')).toBeTruthy()
  expect(screen.getByText('K.').closest('[data-card-block="main"]')).toBeTruthy()
  expect(screen.queryByRole('tab', { name: 'Comments' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Comments' })).toHaveAttribute('aria-expanded', 'true')
  await click('Layout settings')
  expect(screen.getByText('Blue').closest('[data-placement]')).toBe(fieldNode)
  expect(screen.queryByRole('dialog')).toBeNull()
  await click('Main block')
  await command('Visible fields')
  expect(await screen.findByRole('button', { name: 'author', pressed: true })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'title', pressed: false })).toBeNull()
  expect(screen.queryByRole('textbox', { name: 'Section name' })).toBeNull()
  await userEvent.keyboard('{Escape}{Escape}')
  await click('Tab options')
  await userEvent.hover(await screen.findByRole('menuitem', { name: 'Add' }))
  await command('Add section')
  const container = document.querySelector<HTMLElement>('[data-layout-section="1"]')!
  const section = within(container)
  await userEvent.click(section.getByText('Section 2'))
  fill('Section name', 'Shipping')
  await userEvent.keyboard('{Enter}')
  expect(screen.queryByRole('textbox', { name: 'Widget name' })).toBeNull()
  await userEvent.click(container.querySelector('[data-layout-menu=section]')!)
  expect(screen.getByRole('menuitemcheckbox', { name: 'Expanded on open' })).toBeChecked()
  expect(screen.queryByRole('spinbutton')).toBeNull()
  await command('Visible fields')
  await userEvent.click(within(await screen.findByRole('menu', { name: 'Visible fields' })).getByRole('button', { name: 'author' }))
  await userEvent.keyboard('{Escape}{Escape}')
  expect(section.getByRole('button', { name: 'Field menu · author' })).toBeInTheDocument()
  fireEvent.keyDown(container.querySelector('[data-placement-handle]')!, { key: 'F2' })
  fill('Field label on this card', 'Recipient')
  await userEvent.keyboard('{Enter}')
  expect(fetch).toHaveBeenCalledTimes(1)
  await screen.findByText('Recipient')
  const toggle = screen.getByRole('button', { name: 'Shipping', expanded: true })
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await userEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  const [, init] = fetch.mock.calls[1]
  expect(init.method).toBe('PUT')
  expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
  const body = JSON.parse(String(init.body))
  expect(body).toMatchObject({ version: 5, revision: 'r1', fields: ['author'] })
  expect(body.content[0].groups[0].rows).toEqual([['author']])
  expect(body.content[0].groups[1]).toMatchObject({ title: '', style: 'tile', rows: [['author']] })
  expect(body.content[0].groups[1].settings.author.title).toBe('Recipient')
  expect(body.content[0].sections[1].title).toBe('Shipping')
})

it('adds a section without converting the original tile row to an implicit main block', async () => {
  const model = { ...schema, fields: { ...schema.fields, publisher: field('publisher') } }
  const tile: LayoutGroup = { ...blank(0), style: 'tile', rows: [['author', 'publisher']],
    settings: { author: { units: 3 }, publisher: { units: 1 } } }
  const layout: Layout = [{ title: 'Overview', groups: [tile] }]
  const fetch = mount((_, init) => init.method === 'GET' ? response(layout, 5, model)
    : Response.json({ ...JSON.parse(String(init.body)), version: 6 }), true, row, model)
  await click('Layout settings')
  await click('Tab options')
  await userEvent.hover(await screen.findByRole('menuitem', { name: 'Add' }))
  await command('Add section')
  expect(document.querySelectorAll('[data-layout-section="0"] [data-placement]')).toHaveLength(2)
  expect(document.querySelectorAll('[data-card-block="main"] [data-placement]')).toHaveLength(0)
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  const body = JSON.parse(String(fetch.mock.calls[1][1].body))
  expect(body.content[0].groups[0]).toMatchObject(tile)
  expect(body.content[0].sections.map((part: { title: string }) => part.title)).toEqual(['Section 1', 'Section 2'])
})

it('preserves the section menu and hides values when all its fields are conditionally hidden', async () => {
  const layout: Layout = [{ title: 'Overview', sections: [{ title: 'Credits', columns: 1 }],
    groups: [{ ...blank(0), rows: [['author']] }] }]
  mount(() => response(layout), true, { ...row, ruleStates: { author: { visible: false } } })
  expect(await screen.findByText('Credits')).toBeVisible()
  await click('Layout settings')
  await click('Section menu · Credits')
  await command('Visible fields')
  expect(await screen.findByRole('button', { name: 'author', pressed: true })).toBeVisible()
  expect(screen.queryByText('K.')).toBeNull()
})

it('adds a main block to a named imported page on demand and drops all layout changes on cancel', async () => {
  const layout = [{ title: 'Overview', sections: [{ title: 'Original', columns: 1 }], groups: [blank(0)] }]
  const fetch = mount(() => response(layout))
  await click('Layout settings')
  await click('Main block')
  await command('Visible fields')
  await userEvent.click(await screen.findByRole('button', { name: 'author', pressed: false }))
  await userEvent.keyboard('{Escape}{Escape}')
  expect(screen.getByText('K.').closest('[data-card-block="main"]')).toBeTruthy()
  await userEvent.click(screen.getByText('Original'))
  fill('Section name', 'Discard')
  await userEvent.keyboard('{Escape}')
  expect(screen.getByText('Original')).toBeVisible()
  expect(screen.getByRole('tab', { name: 'Files' })).toBeVisible()
  await click('Cancel')
  expect(screen.queryByText('K.')).toBeNull()
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([[compact, 'GET']])
})

it('moves the boundary between two tiles and keeps the edit on conflict until cancelled', async () => {
  const model = { ...schema, fields: { ...schema.fields, publisher: field('publisher') } }
  const layout = describeLayout(model)
  layout[0].groups[0].style = 'tile'
  layout[0].groups[0].rows = [['author', 'title', 'publisher'], ['title']]
  layout[0].groups[0].settings = { title: { title: 'Old name', units: 3 } }
  const fetch = mount((_, init) => {
    if (init.method === 'GET') return response(layout, 5, model)
    return new Response(null, { status: 409 })
  }, true, row, model)
  await click('Layout settings')
  expect(screen.getByText('Blue').closest('[data-card-title]')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Field options title' })).toBeNull()
  const grip = await screen.findByRole('separator', { name: 'Resize field author' })
  expect(grip).toHaveAttribute('aria-valuenow', '2')
  expect(grip).toHaveAttribute('aria-valuemax', '3')
  fireEvent.keyDown(grip, { key: 'ArrowRight' })
  expect(grip).toHaveAttribute('aria-valuenow', '3')
  const neighbor = screen.getByRole('separator', { name: 'Resize field publisher' })
  expect(neighbor).toHaveAttribute('aria-valuenow', '1')
  fireEvent.keyDown(grip, { key: 'ArrowLeft' })
  fireEvent.keyDown(grip, { key: 'ArrowLeft' })
  expect(grip).toHaveAttribute('aria-valuenow', '1')
  await click('Save')
  await screen.findByRole('alert')
  const body = JSON.parse(String(fetch.mock.calls[1][1].body))
  expect(body.fields).toEqual(['author', 'publisher'])
  expect(body.content[0].groups[0].rows).toEqual([['author', 'publisher']])
  expect(body.content[0].groups[0].settings).toEqual({ author: { units: 1 }, publisher: { units: 3 } })
  expect(screen.getByRole('separator', { name: 'Resize field author' })).toHaveAttribute('aria-valuenow', '1')
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  await click('Cancel')
  await screen.findByRole('button', { name: 'Layout settings' })
  expect(screen.queryByRole('alert')).toBeNull()
  await click('Layout settings')
  expect(await screen.findByRole('separator', { name: 'Resize field author' })).toHaveAttribute('aria-valuenow', '2')
  expect(fetch.mock.calls.filter(([, init]) => init.method !== 'GET').map(([url, init]) => [url, init.method])).toEqual([[compact, 'PUT']])
})

it('uses the full authorized schema for a title-only card with an empty published projection', async () => {
  const layout = [{ title: 'Overview', groups: [blank(0)] }]
  mount(() => response(layout, 3, { ...schema, titleField: undefined, fields: {} }))
  expect((await screen.findByText('Blue')).closest('[data-card-title]')).toBeTruthy()
  expect(screen.queryByText('K.')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  await click('Layout settings')
  expect(screen.queryByRole('button', { name: 'Field options title' })).toBeNull()
})

it('omits a rule-hidden title in the pinned heading and the layout editor', async () => {
  mount(() => response(describeLayout(schema)), true, { ...row, ruleStates: { title: { visible: false } } })
  expect(await screen.findByText('K.')).toBeVisible()
  expect(screen.queryByRole('heading', { name: 'Blue' })).toBeNull()
  await click('Layout settings')
  expect(screen.queryByText('Blue')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Field options title' })).toBeNull()
})

it('uses the designated first tab and never offers publication to a reader', async () => {
  const layout = describeLayout(schema)
  layout.unshift({ title: 'First', groups: [blank(0)] })
  layout[1].start = true
  mount(() => response(layout), false)
  expect(await screen.findByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.queryByRole('button', { name: 'Layout settings' })).toBeNull()
  expect(screen.getByText('Blue')).toBeInTheDocument()
})

it('falls back to the permitted fields without overwriting an unknown renderer', async () => {
  const layout = describeLayout(schema)
  layout[0].groups[0].section = 9
  mount(() => response(layout))
  expect((await screen.findByText(/This layout requires another renderer/)).closest('[role]')).toHaveAttribute('role', 'status')
  expect(screen.queryByRole('button', { name: 'Layout settings' })).toBeNull()
  expect(screen.getByText('Blue')).toBeInTheDocument()
})

async function editRelations(layout: Layout, group: number, relation: 'many' | 'parents', targets: string[], fieldName?: string) {
  const links = { ...field('tracks'), type: 'relation_many', multiple: true, relation, targets }
  const source = { ...schema, fields: {
    ...schema.fields, tracks: links, owner: { ...links, relation: 'one', multiple: false },
    hidden: { ...links, settings: { presentation: { layoutEditor: false } } },
  } }
  let latest = layout
  const client = new QueryClient()
  function Host() {
    const [draft, update] = useState(layout)
    const [adding, add] = useState(!fieldName)
    const table = draft[0].groups.findIndex(item => item.settings?.tracks?.relationView === 'table')
    const index = table < 0 ? group : table
    const apply = (next: Layout) => { latest = next; update(next) }
    return <>
      {adding && <SectionDialog kind="relation" tab={0} dark={false} schema={source} csrfToken="csrf"
        layout={draft} close={() => add(false)} add={next => { apply(next); add(false) }} />}
      {table >= 0 ? <LayoutTools dark={false} schema={source} caption="Section" csrfToken="csrf" layout={draft}
        location={{ tab: 0, group: index }} main={false} capacity={4} kind="section" onApply={apply} />
        : <LayoutFieldActions dark={false} schema={source} caption="tracks" csrfToken="csrf"
        layout={draft} location={{ tab: 0, group: index, field: 'tracks' }} main={false} apply={apply} />}
    </>
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <Host />
  </QueryClientProvider></I18nProvider>)
  if (fieldName) await click(layout[0].groups[group].settings?.tracks?.relationView === 'table' ? 'Section' : 'Field menu · ' + fieldName)
  return {
    get groups() { return latest[0].groups },
    get sections() { return latest[0].sections },
    openField: () => click('Section'),
  }
}

const artistLink = {
  ...field('artist'), type: 'relation', settings: { label: 'Artist' }, relation: 'one', targets: ['Artist'],
  attributes: [{ key: 'artistId', role: 'id', kind: 'uuid', sortable: false }],
}
const tracks = { ...schema, object: 'Track', fields: {
  title: { ...field('title'), attributes: [{ key: 'title', role: 'value', kind: 'text', sortable: true, operators: ['eq'] }] },
  artist: artistLink, writer: { ...artistLink, settings: { label: 'Writer' } },
} }

it.each(['direct', 'independent', 'conflict'])('saves a configured priority from a non-task header without duplicating it in a published layout (%s)', async mode => {
  const model: Schema = { ...schema, views: { priorityEnabled: true, priorityField: 'urgency' }, fields: {
    ...schema.fields, urgency: { ...field('urgency'), type: 'enum', settings: { label: 'Urgency', options: [
      { key: 'normal', label: 'Regular' }, { key: 'high', label: 'High' },
      { key: 'asap', label: 'Express', color: '#563398', icon: 'bolt' },
    ] } },
    status: { ...field('status'), type: 'enum' }, deadline: { ...field('deadline'), type: 'datetime' },
  } }
  const layout: Layout = [{ title: 'Details', groups: [{ ...blank(0), rows: [['author'], ['urgency']] }] }]
  const initial = { id: row.id, version: 1, values: { ...row.values, urgency: null, status: 'open', deadline: null },
    ruleStates: { urgency: { optionKeys: ['normal', 'asap'] } } }
  const stream = vi.spyOn(live, 'useLiveRecords').mockReturnValue({ status: 'ready', rows: [initial] })
  const changes = vi.fn()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PATCH') {
      changes(JSON.parse(String(init.body)))
      if (mode !== 'direct' && changes.mock.calls.length === 1) {
        const current = { ...initial, version: 2, values: { ...initial.values, author: 'Other', urgency: mode === 'conflict' ? 'normal' : null } }
        return Response.json({ error: 'record_version_conflict', current }, { status: 409 })
      }
      return Response.json({ ...initial, version: mode === 'direct' ? 2 : 3, values: { ...initial.values, urgency: 'asap' } })
    }
    if (url.endsWith('capabilities')) return Response.json({ revision: schema.revision,
      items: [{ id: row.id, version: 1, actions: ['update'] }] })
    if (url === compact) return response(layout, 1, model)
    if (url.endsWith('pipeline')) return new Response(null, { status: 404 })
    if (url.endsWith('comments')) return Response.json({ canComment: true, canAttach: true, items: [] })
    if (url.includes('favorites')) return Response.json({ items: [] })
    throw new Error(url)
  })
  try {
    render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}><MemoryRouter>
      <Card schema={model} id={row.id} admin draft={false} dark={false} csrfToken="csrf"
        opening={recordOpening(undefined, undefined, false)} requestLeave={null} refresh={async () => {}} onClose={vi.fn()} />
    </MemoryRouter></QueryClientProvider></I18nProvider>)
    await screen.findByRole('textbox', { name: 'author' })
    const priority = screen.getByRole('combobox', { name: 'Urgency' })
    expect(priority).toHaveTextContent('Regular')
    expect(priority.closest('[data-card-timing]')).toBeVisible()
    expect(stream).toHaveBeenCalledWith(expect.objectContaining({ query: { fields: expect.arrayContaining(['urgency']) } }))
    expect(document.querySelector('[data-placement="urgency"], [data-card-timing] [role=checkbox], [data-card-schedule]')).toBeNull()
    expect(changes).not.toHaveBeenCalled()
    await userEvent.click(priority)
    const express = await screen.findByRole('option', { name: 'Express' })
    expect(screen.queryByRole('option', { name: 'High' })).toBeNull()
    expect(express.querySelector('.tag-frame')).toHaveStyle('--color-control-accent: #563398')
    await userEvent.click(express)
    if (mode === 'conflict') await userEvent.click(await screen.findByRole('button', { name: /Replace with mine/i }))
    await waitFor(() => expect(changes).toHaveBeenCalledTimes(mode === 'direct' ? 1 : 2))
    expect(changes).toHaveBeenLastCalledWith({ version: mode === 'direct' ? 1 : 2, values: { urgency: 'asap' } })
  } finally { stream.mockRestore() }
})

it('hides the disabled priority binding and preserves an unrelated ordinary field named priority', async () => {
  const model: Schema = { ...schema, views: { priorityEnabled: false, priorityField: 'urgency' }, fields: {
    ...schema.fields, urgency: { ...field('urgency'), type: 'enum', settings: { options: ['normal'] } }, priority: field('priority'),
  } }
  reader([{ title: 'Details', groups: [{ ...blank(0), rows: [['priority'], ['urgency']] }] }], undefined, model,
    { ...row, values: { ...row.values, priority: 'Independent', urgency: 'normal' } })
  expect(await screen.findByText('Independent')).toBeVisible()
  expect(document.querySelector('[data-placement="urgency"]')).toBeNull()
})

it('respects priority visibility, record grants and historical choices while allowing selection on a draft', async () => {
  const model: Schema = { ...schema, object: 'Task', fields: { priority: { ...field('priority'), type: 'enum',
    settings: { optionSource: { kind: 'catalog' }, options: [
      { key: 'normal', label: 'Normal' }, { key: 'medium', label: 'Medium' },
      { key: 'urgent', label: 'Urgent', active: false },
    ] },
  } } }
  const update = vi.fn()
  function Host({ record, draft = false, pending = false }: { record: RecordProjection; draft?: boolean; pending?: boolean }) {
    const header = useTaskHeader({ schema: model, row: record, dark: false, csrfToken: 'csrf', draft,
      disabled: false, pending, locale: 'en', grants: [], onChange: update, refresh: vi.fn() })
    return header.task?.priority
  }
  const task = { ...row, object: 'Task' }
  const show = (record: RecordProjection, draft?: boolean) => <Host record={record} draft={draft} />
  const { rerender } = render(show(task), { wrapper: ({ children }) => <I18nProvider i18n={createI18n(['en'])}>
    <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
  </I18nProvider> })
  expect(screen.queryByRole('combobox')).toBeNull()
  rerender(show({ ...task, values: { priority: 'urgent' }, ruleStates: { priority: { visible: false } } }))
  expect(screen.queryByRole('combobox')).toBeNull()
  rerender(show({ ...task, values: { priority: 'urgent' } }))
  expect(screen.getByRole('combobox')).toHaveTextContent('Urgent')
  expect(screen.getByRole('combobox')).toBeDisabled()
  rerender(show({ ...task, values: { priority: 'removed' } }))
  expect(screen.getByRole('combobox')).toHaveTextContent('Normal')
  expect(update).not.toHaveBeenCalled()
  rerender(<Host record={task} draft pending />)
  const priority = screen.getByRole('combobox')
  expect(priority).toBeDisabled()
  expect(priority).toHaveClass('data-disabled:opacity-100!')
  rerender(show(task, true))
  expect(priority).toBeEnabled()
  await userEvent.click(screen.getByRole('combobox'))
  await userEvent.click(await screen.findByRole('option', { name: 'Medium' }))
  expect(update).toHaveBeenCalledExactlyOnceWith({ priority: 'medium' })
})

it.each(['deadline', 'reminder', 'revoked'])('keeps a reminder edit separate from a live task change (%s)', async mode => {
  const model = { ...schema, object: 'Task', schedule: { deadline: 'deadline' }, fields: {
    deadline: { ...field('deadline'), type: 'datetime' },
    reminderMinutes: { ...field('reminderMinutes'), type: 'integer' },
    reminderOffsets: { ...field('reminderOffsets'), type: 'string_array', multiple: true },
  } }
  const initial = { id: row.id, object: 'Task', version: 1, values: {
    deadline: '2026-02-01T10:00:00Z', reminderMinutes: 0, reminderOffsets: ['15'],
  } }
  const current = { ...initial, version: 2, values: { ...initial.values, deadline: '2026-02-02T10:00:00Z',
    reminderOffsets: mode === 'reminder' ? ['45'] : ['15'] } }
  const updates = vi.fn()
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    updates(body)
    return Response.json({ ...current, version: 3, values: { ...current.values, ...body.values } })
  })
  function Header({ item }: { item: typeof initial }) {
    const header = useTaskHeader({ schema: model, row: item, draft: false, dark: false, csrfToken: 'csrf',
      locale: 'en', grants: mode === 'revoked' && item === current ? [] : ['update'], disabled: false,
      pending: false, onChange: vi.fn(), refresh: vi.fn() })
    return <>{header.feedback}{header.task?.schedule &&
      <CardSchedule key={header.task.recordKey} dark={false} locale="en" {...header.task.schedule} />}</>
  }
  const client = new QueryClient()
  const i18n = createI18n(['en'])
  const show = (item: typeof initial) => <I18nProvider i18n={i18n}><QueryClientProvider client={client}>
    <RecordFields snapshot={item} object="Task" csrfToken="csrf" error="Error" conflict="Conflict">
      <Header item={item} />
    </RecordFields>
  </QueryClientProvider></I18nProvider>
  const { rerender } = render(show(initial))
  const user = userEvent.setup()
  const toggle = screen.getByRole('button', { name: 'Dates and reminders' })
  await user.click(toggle)
  const offset = await screen.findByRole('textbox', { name: 'Reminder offset' })
  await user.clear(offset)
  await user.type(offset, '25')
  rerender(show(current))
  if (mode === 'revoked') {
    expect(screen.queryByRole('textbox', { name: 'Reminder offset' })).toBeNull()
    expect(updates).not.toHaveBeenCalled()
    return
  }
  expect(screen.getByRole('textbox', { name: 'Reminder offset' })).toHaveValue('25')
  await user.click(toggle)
  if (mode === 'reminder') {
    const replace = await screen.findByRole('button', { name: /Replace with mine/i })
    expect(updates).not.toHaveBeenCalled()
    await user.click(replace)
  }
  await waitFor(() => expect(updates).toHaveBeenCalledExactlyOnceWith({ version: 2, values: { reminderOffsets: ['25'] } }))
})

it('keeps the task schedule editor through unrelated saves and resets it for new dates or records', () => {
  const client = new QueryClient()
  const i18n = createI18n(['en'])
  const model = { ...schema, object: 'Task', schedule: { deadline: 'deadline' }, fields: {
    title: field('title'), deadline: { ...field('deadline'), type: 'datetime', componentOnly: true },
  } }
  const initial = { ...row, object: 'Task', version: 1, values: { title: 'Call', deadline: '2026-02-01T10:00:00Z' } }
  const { result, rerender } = renderHook((current: typeof initial) => useTaskHeader({
    dark: false, csrfToken: 'csrf', schema: model, row: current, draft: false, disabled: false, pending: false,
    locale: 'en', grants: ['update'], onChange: vi.fn(), refresh: vi.fn(),
  }).task, { initialProps: initial, wrapper: ({ children }) => <I18nProvider i18n={i18n}>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  </I18nProvider> })
  expect(result.current?.schedule).toBeDefined()
  const key = result.current?.recordKey
  rerender({ ...initial, version: 2, values: { ...initial.values, title: 'Call back' } })
  expect(result.current?.recordKey).toBe(key)
  rerender({ ...initial, version: 3, values: { ...initial.values, deadline: '2026-02-02T10:00:00Z' } })
  expect(result.current?.recordKey).not.toBe(key)
  rerender({ ...initial, id: nextID })
  expect(result.current?.recordKey).not.toBe(key)
})

it('gives a legacy single collection one visible-fields menu and the target object accent', async () => {
  const model = { ...schema, fields: { ...schema.fields, tracks: {
    ...field('tracks'), type: 'relation_many', multiple: true, relation: 'many', targets: ['Track'], settings: { label: 'Artists' },
    attributes: [{ key: 'id', role: 'id', kind: 'uuid', sortable: false }],
  } } }
  const content: Layout = [{ title: 'Details', sections: [{ title: 'Artists', columns: 1 }],
    groups: [{ ...blank(0, 'relations'), rows: [['tracks']], settings: { tracks: { relationView: 'tags', units: 3 } } }] }]
  const client = new QueryClient()
  client.setQueryData(['crm', 'catalog', undefined], { revision: 'r1', items: [
    { object: 'Track', actions: ['read'], navigation: true, color: '#16a34a' },
  ] })
  mount(url => url === compact ? response(content, 1, model) : Response.json({ items: [] }), true,
    { ...row, values: { ...row.values, tracks: [{ id: nextID, name: 'Anna', canOpen: true }] } }, model, undefined, undefined, client)
  const link = await screen.findByRole('link', { name: 'Anna' })
  await click('Layout settings')
  const section = link.closest('[data-layout-section]')!
  expect(section.querySelectorAll('[data-layout-menu=section]')).toHaveLength(1)
  expect(section.querySelectorAll('[data-layout-menu=widget]')).toHaveLength(0)
  expect(section.querySelectorAll('[data-layout-menu=field]')).toHaveLength(1)
  expect(link.closest<HTMLElement>('.tag-frame')!.style.getPropertyValue('--color-control-accent')).toBe('#16a34a')
  expect(link).not.toHaveClass('crm-link')
  await click('Section menu · Artists')
  await userEvent.hover(screen.getByRole('menuitem', { name: 'Visible fields' }))
  expect(await screen.findByRole('button', { name: 'Artists', pressed: true })).toBeVisible()
})

it.each([
  { targets: ['Track'], relation: 'many', automatic: true },
  { targets: ['Track'], relation: 'parents', automatic: true },
  { targets: ['Track', 'Artist'], relation: 'parents', automatic: false },
])('follows catalog changes for a table with an unambiguous target ($relation $targets)', async ({ targets, relation, automatic }) => {
  const model = { ...schema, fields: { ...schema.fields, tracks: {
    ...field('tracks'), type: 'relation_many', multiple: true, relation, targets,
    attributes: [{ key: 'id', role: 'id', kind: 'uuid', sortable: false }],
  } } }
  const widget = { ...blank(0, 'relations'), rows: [['tracks']] }
  setPlacement(widget, 'tracks', { relationView: 'table' })
  const content: Layout = [{ title: 'Details', sections: [{ title: 'Songs', columns: 1 }], groups: [widget] }]
  const client = new QueryClient()
  const catalog = (color?: string) => client.setQueryData(['crm', 'catalog', undefined], { revision: 'r1', items: [
    { object: 'Album', color: 'red' }, { object: 'Track', color }, { object: 'Artist', color: 'violet' },
  ] })
  catalog('#16a34a')
  // The DOM emulator does not parse color-mix. Observe the input to the real heading renderer.
  const renderSection = vi.spyOn(sectionView, 'CardSection')
  const heading = () => renderSection.mock.calls.filter(([props]) => props.title === 'Songs').at(-1)?.[0]
  try {
    mount(url => url === compact ? response(content, 1, model) : Response.json(tracks),
      false, row, model, undefined, undefined, client)
    await screen.findByRole('button', { name: 'Songs' })
    if (!automatic) {
      expect(heading()).toHaveProperty('color', undefined)
      await userEvent.click(screen.getByRole('combobox', { name: 'Object type' }))
      await userEvent.click(await screen.findByRole('option', { name: 'Track' }))
    }
    expect(heading()).toHaveProperty('color', '#16a34a')
    catalog('emerald')
    await waitFor(() => expect(heading()).toHaveProperty('color', 'emerald'))
    catalog()
    await waitFor(() => expect(heading()).toHaveProperty('color', undefined))
  } finally {
    renderSection.mockRestore()
  }
})

it.each([
  [undefined, 'Object color', 'No color', 'neutral'],
  ['neutral', 'No color', 'emerald', 'emerald'],
  ['emerald', 'emerald', 'Object color', undefined],
] as const)('changes the table section tint from %s (%s) to %s', async (color, previous, next, saved) => {
  vi.stubGlobal('fetch', async () => Response.json(tracks))
  const widget = { ...blank(0, 'relations'), rows: [['tracks']] }
  setPlacement(widget, 'tracks', { relationView: 'table' })
  const editor = await editRelations([{ title: 'Music', sections: [{ title: 'Songs', columns: 1, color }],
    groups: [widget] }], 0, 'many', ['Track'], 'tracks')
  await userEvent.hover(await screen.findByRole('menuitem', { name: 'Color' }))
  expect(await screen.findByRole('menuitemradio', { name: previous })).toBeChecked()
  await userEvent.click(screen.getByRole('menuitemradio', { name: next }))
  if (saved) expect(editor.sections?.[0].color).toBe(saved)
  else expect(editor.sections?.[0]).not.toHaveProperty('color')
})

it('keeps a single multi-relation field in its section without a nested disclosure', async () => {
  const model = { ...schema, fields: { ...schema.fields, tracks: {
    ...field('tracks'), type: 'relation_many', multiple: true, relation: 'many', targets: ['Track'], settings: { label: 'Artists' },
    attributes: [{ key: 'id', role: 'id', kind: 'uuid', sortable: false }],
  } } }
  const content: Layout = [{ title: 'Details', sections: [{ title: 'Credits', columns: 1 }],
    groups: [{ ...blank(0, 'relations'), collapsed: true, rows: [['tracks']] }] }]
  mount(url => url === compact ? response(content, 1, model) : Response.json({ items: [] }), false,
    { ...row, values: { ...row.values, tracks: [{ id: nextID, name: 'Anna', canOpen: true }] } }, model)
  const credits = await screen.findByRole('button', { name: 'Credits' })
  expect(credits).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryByRole('button', { name: 'Related records' })).toBeNull()
  expect(screen.getByText('Artists')).toBeVisible()
  expect(screen.getByText('Anna')).toBeVisible()
  await userEvent.click(credits)
  expect(credits).toHaveAttribute('aria-expanded', 'false')
})

it.each(['shared', 'dedicated'])('keeps card commands, relation counts and totals stable during autosave and drops revoked access in a %s section', async section => {
  const model = { ...schema, fields: { ...schema.fields, tracks: {
    ...field('tracks'), type: 'relation_many', multiple: true, relation: 'many', targets: ['Track'],
    attributes: [{ key: 'id', role: 'id', kind: 'uuid', sortable: false }],
  } } }
  const dedicated = section === 'dedicated'
  const widget = dedicated ? { ...blank(1, 'relations'), title: 'Tracks', collapsed: true, rows: [['tracks']] }
    : { ...blank(0), rows: [['author', 'tracks']] }
  const layout: Layout = dedicated
    ? [{ title: 'Details', sections: [{ title: '', columns: 1 }, { title: 'Tracks', columns: 1 }],
      groups: [{ ...blank(0), rows: [['author']] }, widget] }]
    : [{ title: 'Details', groups: [widget] }]
  setPlacement(widget, 'tracks', { relationView: 'table', tables: { Track: {
    columns: ['title'], sort: [{ field: 'title' }], totals: { title: 'count' },
  } } })
  const scope = { revision: schema.revision, acl: 1, cursor: 1, objects: ['Album', 'Track'] }
  const initial = { id: row.id, version: 1, values: { ...row.values, tracks: [{ id: nextID, name: 'Intro', canOpen: true }] } }
  const accepted = { ...initial, version: 2, values: { ...initial.values, author: 'K.L.' } }
  const stream = vi.spyOn(live, 'useLiveRecords').mockReturnValue({ status: 'ready', rows: [initial] })
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480)
  let releasePatch!: () => void
  let releaseRefresh!: () => void
  const patch = new Promise<void>(resolve => { releasePatch = resolve })
  const refresh = new Promise<void>(resolve => { releaseRefresh = resolve })
  let version = 1
  const changes = vi.fn()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'PATCH') {
      changes(JSON.parse(String(init.body)))
      await patch
      return Response.json(accepted)
    }
    if (url.endsWith('capabilities')) {
      if (version === 2) await refresh
      return Response.json({ revision: schema.revision, items: [{ id: row.id, version, actions: version === 3 ? [] : ['read', 'update', 'relate', 'delete'] }] })
    }
    if (url === compact) return response(layout, 1, model)
    if (url.endsWith('Track/schema')) return Response.json({ ...tracks, fields: { title: { ...tracks.fields.title, update: false } } })
    if (url.endsWith('presentation/analytics')) {
      if (version === 2) await refresh
      if (version === 3) return new Response(null, { status: 403 })
      const { kind } = JSON.parse(String(init.body))
      return Response.json(kind === 'metric' ? { scope, groups: [{ keys: [], values: ['1'] }] }
        : { scope, records: { items: [{ id: nextID, version: 1, values: {} }], total: 1 } })
    }
    if (url.endsWith('pipeline')) return new Response(null, { status: 404 })
    if (url.endsWith('comments')) return Response.json({ canComment: true, canAttach: true, items: [] })
    if (url.includes('favorites')) return Response.json({ items: [] })
    throw new Error(url)
  })
  const client = new QueryClient()
  client.setQueryData(['crm', 'catalog', undefined], { revision: schema.revision, items: [{ object: 'Track', actions: ['read', 'create'] }] })
  const i18n = createI18n(['en'])
  const card = () => <I18nProvider i18n={i18n}><QueryClientProvider client={client}><MemoryRouter>
    <Card schema={model} id={row.id} admin draft={false} dark={false} csrfToken="csrf"
      opening={recordOpening(undefined, undefined, false)} requestLeave={null} refresh={async () => {}} onClose={vi.fn()} />
  </MemoryRouter></QueryClientProvider></I18nProvider>
  const { rerender } = render(card())
  try {
    const create = await screen.findByRole('button', { name: 'Create' })
    if (dedicated) {
      const heading = await screen.findByRole('heading', { name: 'Tracks 1' })
      const toolbar = within(heading.parentElement!)
      expect(toolbar.getByRole('button', { name: 'Create' })).toBe(create)
      expect(within(heading).getByText('1')).toBeVisible()
      expect(toolbar.getByRole('button', { name: 'More relation actions' })).toBeVisible()
      const expand = within(heading).getByRole('button', { name: 'Expand tracks' })
      expect(expand.previousElementSibling).toBe(within(heading).getByText('1'))
      expect(screen.getAllByRole('button', { name: 'Expand tracks' })).toEqual([expand])
      expect(screen.queryByText('tracks')).toBeNull()
    } else {
      expect(screen.getByText('tracks')).toBeVisible()
      const table = create.closest('[data-section-kind=table]')
      expect(table).not.toBeNull()
      const below = screen.getByRole('textbox', { name: 'author' }).closest('[data-section-kind=ordinary]')
      expect(table!.nextElementSibling).toBe(below)
    }
    const close = screen.getByRole('button', { name: 'Close' })
    await screen.findByText('Filled values · 1')
    const author = screen.getByRole('textbox', { name: 'author' })
    const next = screen.getByRole('textbox', { name: 'title' })
    await userEvent.click(author)
    fireEvent.change(author, { target: { value: 'K.L.' } })
    await userEvent.click(next)
    await waitFor(() => expect(changes).toHaveBeenCalledWith({ version: 1, values: { author: 'K.L.' } }))
    expect(create).toBeDisabled()
    expect(close).not.toHaveAttribute('aria-disabled', 'true')
    version = 2
    stream.mockReturnValue({ status: 'ready', rows: [accepted] })
    rerender(card())
    await act(async () => releasePatch())
    expect(close).not.toHaveAttribute('aria-disabled', 'true')
    expect(next).toHaveFocus()
    expect(create).toBeVisible()
    expect(create).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Record actions' }).closest('[inert]')).toBeTruthy()
    expect(screen.getByText('Filled values · 1')).toBeVisible()
    expect(screen.queryByText(/^Loading|^…$/)).toBeNull()
    releaseRefresh()
    await waitFor(() => expect(create).toBeEnabled())
    version = 3
    stream.mockReturnValue({ status: 'ready', rows: [{ ...accepted, version, values: { ...accepted.values, tracks: [] } }] })
    rerender(card())
    expect(screen.queryByText('Filled values · 1')).toBeNull()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Record actions' })).toBeNull())
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull()
  } finally {
    stream.mockRestore()
    width.mockRestore()
  }
})
const artists = { ...schema, object: 'Artist', fields: {
  title: { ...field('title'), settings: { translations: { en: 'Name' } } },
  balance: { ...field('balance'), type: 'currency', settings: { label: 'Fee' }, attributes: [
    { key: 'balanceValue', kind: 'decimal', role: 'value', sortable: true, operators: ['eq'] },
    { key: 'balanceCurrency', kind: 'text', role: 'currency', sortable: true },
  ] },
  hidden: { ...field('hidden'), settings: { presentation: { list: false } } }, manager: artistLink,
} }

it('scopes personal relation columns by layout, target and size while retaining imported keys', async () => {
  const client = new QueryClient()
  const initialProps = { scope: 'Album.compact', target: 'Track', expanded: true, imported: undefined as string | undefined }
  const { result, rerender } = renderHook(({ scope, target, expanded, imported }) =>
    useRelationPreference(scope, 'tracks', target, expanded, imported), {
    initialProps, wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  expect(result.current).toBe('relatedTable.Album.compact.tracks.Track')
  rerender({ ...initialProps, scope: 'Album.detail', target: 'Recording', expanded: false })
  expect(result.current).toBe('relatedTable.Album.detail.tracks.Recording.embedded')
  const imported = '9c62ff67-fda6-419b-bd63-619d5959c205'
  rerender({ ...initialProps, imported })
  expect(result.current).toBe('relatedTable.' + imported)
  const long = { ...initialProps, scope: 'A'.repeat(120) + '.compact', target: 'B'.repeat(100) }
  rerender(long)
  await waitFor(() => expect(result.current).toMatch(/^relatedTable\.[0-9a-f]{64}$/))
  const base = result.current
  rerender({ ...long, expanded: false })
  expect(result.current).toBe(base + '.embedded')
})

it('projects imported to-one columns with prefixed read-only attributes from the current target schema', async () => {
  const fetch = vi.fn(async (_url: string) => Response.json(artists))
  vi.stubGlobal('fetch', fetch)
  const base = { ...tracks, fields: {
    ...tracks.fields, parent: { ...artistLink, relation: 'parent', targets: ['Person'] },
    labelOnly: { ...artistLink, targets: ['Manager'], attributes: [{ key: 'managerName', role: 'name', kind: 'text', sortable: false }] },
    group: { ...artistLink, relation: 'many', multiple: true, targets: ['Group'] },
  } }
  const settings = { columns: ['title'], widths: { title: 110 },
    expandedColumns: ['artist.balance', 'artist.manager', 'artist.hidden', 'artist.manager.title', 'missing.title',
      'parent.title', 'labelOnly.title', 'group.title', 'title', 'writer.title'],
    expandedWidths: { 'artist.balance': 203, 'artist.manager': 302 },
  }
  const client = new QueryClient()
  const { result, rerender } = renderHook(expanded => useRelationColumns(base, settings, expanded), {
    initialProps: false,
    wrapper: ({ children }) => <I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
      {children}
    </QueryClientProvider></I18nProvider>,
  })
  expect(result.current).toMatchObject({ columns: ['title'], widths: { title: 110 }, relatedFields: [] })
  expect(fetch).not.toHaveBeenCalled()
  rerender(true)
  await waitFor(() => expect(result.current?.loading).toBe(false))
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/records/Artist/schema'])
  expect(result.current?.columns).toEqual(['artist.balance', 'title', 'writer.title'])
  expect(result.current?.relatedFields).toEqual(['artist.balance', 'writer.title'])
  expect(result.current?.widths).toEqual({ 'artist.balance': 203 })
  expect(result.current?.fields['writer.title'].settings?.label).toBe('Writer.Name')
  expect(result.current?.fields['artist.balance']).toMatchObject({
    type: 'currency', create: false, update: false, settings: { label: 'Artist.Fee' },
    attributes: [
      { key: 'artist.balanceValue', role: 'value', sortable: false },
      { key: 'artist.balanceCurrency', role: 'currency', sortable: false },
    ],
  })
  expect(result.current?.fields['artist.balance'].attributes[0].operators).toBeUndefined()
  expect(result.current?.available).not.toContain('artist.title')
  expect(result.current?.available).not.toContain('artist.hidden')
  expect(result.current?.available).not.toContain('artist.manager')
})

it('lets an administrator add a related field without an imported column path', async () => {
  const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('/Track/schema') ? tracks : artists))
  vi.stubGlobal('fetch', fetch)
  const widget = { ...blank(0), rows: [['tracks']] }
  setPlacement(widget, 'tracks', { relationView: 'table', tables: { Track: { columns: ['title'] } } })
  const editor = await editRelations([{ title: 'Music', groups: [widget] }], 0, 'many', ['Track'], 'tracks')
  await command('Visible fields')
  expect(screen.queryByRole('menuitem', { name: /Columns|Include columns from/ })).toBeNull()
  const menu = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/records/Track/schema'])
  expect(menu.getByRole('button', { name: 'Artist', pressed: false })).toBeVisible()
  await userEvent.click(menu.getByRole('menuitem', { name: 'Artist' }))
  const related = within(await screen.findByRole('menu', { name: 'Artist' }))
  await userEvent.click(await related.findByRole('button', { name: 'Fee', pressed: false }))
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/records/Track/schema', '/api/web/records/Artist/schema'])
  expect(menu.getAllByRole('button', { pressed: true }).map(node => node.textContent)).toEqual(['title', 'Artist.Fee'])
  expect(menu.queryByRole('button', { name: /^(Fee|Name)$/ })).toBeNull()
  expect(related.getByRole('button', { name: 'Fee', pressed: true })).toBeVisible()
  expect(related.getByRole('button', { name: 'Name', pressed: false })).toBeVisible()
  expect(related.queryByRole('button', { name: /^(manager|hidden)$/ })).toBeNull()
  expect(editor.groups[0].settings?.tracks.tables?.Track?.columns).toEqual(['title', 'artist.balance'])
})

it('keeps linked fields available after hiding them in the same column menu', async () => {
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/Track/schema') ? tracks : artists))
  const widget = { ...blank(0), rows: [['tracks']] }
  const settings = { columns: ['title', 'artist.hidden', 'artist.balance'], widths: { 'artist.balance': 208 } }
  setPlacement(widget, 'tracks', { relationView: 'table', tables: { Track: settings } })
  const editor = await editRelations([{ title: 'Music', groups: [widget] }], 0, 'many', ['Track'], 'tracks')
  await command('Visible fields')
  await click('Artist.Fee')
  expect(editor.groups[0].settings?.tracks.tables?.Track).toMatchObject({
    columns: ['title', 'artist.hidden'], widths: settings.widths, expandedColumns: settings.columns,
  })
  expect(screen.queryByRole('button', { name: 'Artist.Fee' })).toBeNull()
  await userEvent.click(screen.getByRole('menuitem', { name: 'Artist' }))
  const related = within(await screen.findByRole('menu', { name: 'Artist' }))
  await userEvent.click(await related.findByRole('button', { name: 'Fee', pressed: false }))
  expect(screen.getByRole('button', { name: 'Artist.Fee', pressed: true })).toBeVisible()
  expect(editor.groups[0].settings?.tracks.tables?.Track).toMatchObject(settings)
})

it('edits imported table columns independently and retains inaccessible paths, criteria and hidden widths', async () => {
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/Track/schema') ? tracks : artists))
  const widget = { ...blank(0), rows: [['tracks']] }
  const settings = {
    columns: ['title', 'artist.hidden', 'artist.balance'], widths: { title: 130, 'artist.hidden': 100, 'artist.balance': 150 },
    expandedColumns: ['artist.title', 'title'], expandedWidths: { 'artist.title': 310 },
    totals: { title: 'count' as const }, filter: { field: 'title', op: 'eq', value: 'Debut' }, sort: [{ field: 'title', desc: true }],
  }
  setPlacement(widget, 'tracks', { relationView: 'table', tables: { Track: settings } })
  const editor = await editRelations([{ title: 'Music', groups: [widget] }], 0, 'many', ['Track'], 'tracks')
  await command('Visible fields')
  const compact = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  expect(compact.queryByText(/hidden/)).toBeNull()
  await userEvent.click(compact.getByRole('button', { name: 'title', pressed: true }))
  expect(compact.getByRole('button', { name: 'Artist.Fee', pressed: true })).toBeDisabled()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('menuitemcheckbox', { name: 'Expanded table' })).toBeNull()
  await userEvent.keyboard('{Escape}')
  const updated = editor.groups[0].settings?.tracks.tables?.Track
  expect(updated).toEqual({ ...settings, columns: ['artist.balance', 'artist.hidden'] })
  const change = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <RelationTableMenu dark={false} schema={tracks} csrfToken="csrf" expanded settings={updated} change={change} />
  </QueryClientProvider></I18nProvider>)
  await click('Related table options')
  await command('Visible fields')
  const expanded = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  expect(expanded.getByRole('button', { name: 'Artist.Name', pressed: true })).toBeVisible()
  await userEvent.click(expanded.getByRole('menuitem', { name: 'Artist' }))
  const related = within(await screen.findByRole('menu', { name: 'Artist' }))
  expect(related.getByRole('button', { name: 'Name', pressed: true })).toBeVisible()
  await userEvent.click(await related.findByRole('button', { name: 'Fee', pressed: false }))
  expect(change.mock.calls[0][0]).toEqual({
    ...updated, expandedColumns: ['artist.title', 'title', 'artist.balance'],
  })
})

it('applies filter and sort changes explicitly without pinning a default set of columns', async () => {
  const fetch = vi.fn(async (_url: string) => Response.json(tracks))
  vi.stubGlobal('fetch', fetch)
  const widget = { ...blank(0), rows: [['tracks']] }
  const filter = { field: 'title', op: 'eq', value: 'Debut' }
  setPlacement(widget, 'tracks', { relationView: 'table', tables: { Track: { filter } } })
  const editor = await editRelations([{ title: 'Music', groups: [widget] }], 0, 'many', ['Track'], 'tracks')
  await command('Filter')
  const first = within(await screen.findByRole('dialog', { name: 'Filter' }))
  const draft = first.getByRole('combobox', { name: 'Value' })
  fireEvent.change(draft, { target: { value: 'Cancelled' } })
  expect(draft).toHaveValue('Cancelled')
  await userEvent.click(first.getByRole('button', { name: 'Close' }))
  await editor.openField()
  await command('Filter')
  const second = within(await screen.findByRole('dialog', { name: 'Filter' }))
  const value = second.getByRole('combobox', { name: 'Value' })
  expect(value).toHaveValue('Debut')
  fireEvent.change(value, { target: { value: 'Single' } })
  await userEvent.click(second.getByRole('button', { name: 'Apply' }))
  await editor.openField()
  await command('Sort order')
  const order = within(await screen.findByRole('dialog', { name: 'Sort order' }))
  await userEvent.click(order.getByRole('button', { name: 'Add field' }))
  await userEvent.click(order.getByRole('combobox', { name: 'Direction' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Descending' }))
  await userEvent.click(order.getByRole('button', { name: 'Apply' }))
  expect(editor.groups[0].settings?.tracks.tables?.Track).toEqual({
    filter: { ...filter, value: 'Single' }, sort: [{ field: 'title', desc: true }],
  })
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/records/Track/schema'])
})

it.each(['denied', 'outdated'])('keeps imported widths when the related schema is %s', async reason => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/Track/schema')) return Response.json(tracks)
    return reason === 'denied' ? new Response(null, { status: 403 }) : Response.json({ ...artists, revision: 'previous' })
  })
  const widget = { ...blank(0), rows: [['tracks']] }
  const settings = { columns: ['artist.balance', 'title'], widths: { 'artist.balance': 208, title: 144 } }
  setPlacement(widget, 'tracks', { relationView: 'table', tables: { Track: settings } })
  const editor = await editRelations([{ title: 'Music', groups: [widget] }], 0, 'many', ['Track'], 'tracks')
  await screen.findByText(/Some related fields could not be loaded/)
  await command('Visible fields')
  const columns = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  expect(columns.queryByText(/balance|Fee/)).toBeNull()
  await userEvent.click(columns.getByRole('button', { name: 'Writer', pressed: false }))
  expect(editor.groups[0].settings?.tracks.tables?.Track).toEqual({
    ...settings, columns: [...settings.columns, 'writer'], expandedColumns: settings.columns,
  })
})

it('limits ordinary to-many fields to tags or a list', async () => {
  const tile = { ...blank(0), rows: [['tracks', 'author']] }
  await editRelations([{ title: 'Music', groups: [tile] }], 0, 'many', ['Track'], 'tracks')
  await command('Show related records as')
  expect((await screen.findAllByRole('menuitemradio')).map(item => item.textContent)).toEqual(['List', 'Tags'])
})

it('adds a separate table section and keeps field choices per target', async () => {
  const target = { ...schema, object: 'Track', fields: {
    title: { ...field('title'), attributes: [{ key: 'title', role: 'value', kind: 'text', sortable: true, operators: ['eq'] }] },
    year: field('year'), hidden: { ...field('hidden'), settings: { presentation: { list: false } } },
  } }
  const fetch = vi.fn(async (url: string) => Response.json(url === '/api/web/records/Track/schema'
    ? target : { ...schema, object: 'Recording', fields: { title: field('title'), code: field('code') } }))
  vi.stubGlobal('fetch', fetch)
  const existing = { ...blank(0), rows: [['tracks']] }
  setPlacement(existing, 'tracks', { title: 'Featured', relationView: 'tags' })
  const editor = await editRelations([{ title: 'Music', sections: [{ title: 'Info', columns: 1 }, { title: 'Tracks', columns: 1 }],
    groups: [existing, { ...blank(1), rows: [['author']] }] }], 1, 'parents', ['Track', 'Recording'])
  await click('tracks')
  await editor.openField()
  expect(screen.queryByRole('menuitem', { name: 'Show related records as' })).toBeNull()
  await userEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Allow adding records' }))
  await command('Visible fields')
  const settings = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  expect(settings.queryByRole('button', { name: 'hidden' })).toBeNull()
  await userEvent.click(settings.getByRole('button', { name: 'year', pressed: true }))
  await userEvent.keyboard('{Escape}')
  await command('Related object')
  await userEvent.click(await screen.findByRole('menuitemradio', { name: 'Recording' }))
  await command('Visible fields')
  const second = within(await screen.findByRole('menu', { name: 'Visible fields' }))
  expect(second.queryByRole('button', { name: 'year' })).toBeNull()
  await userEvent.click(second.getByRole('button', { name: 'title', pressed: true }))
  await userEvent.keyboard('{Escape}')
  expect(screen.getByRole('menuitemcheckbox', { name: 'Allow adding records' })).not.toBeChecked()
  const { groups } = editor
  expect(groups[0]).toEqual(existing)
  expect(groups[2]).toMatchObject({ section: 2, widget: 'relations', hideTitle: true, rows: [['tracks']], settings: { tracks: {
    relationView: 'table', allowAdd: false, tables: {
      Track: { columns: ['title'] }, Recording: { columns: ['code'] },
    },
  } } })
})

it('keeps the existing relation placement independent and retries loading table columns', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ...schema, object: 'Track' }))
  vi.stubGlobal('fetch', fetch)
  const existing = { ...blank(0), rows: [['tracks'], ['author']] }
  setPlacement(existing, 'tracks', { title: 'Favorites', allowAdd: false })
  const editor = await editRelations([{ title: 'Music', groups: [existing] }], 0, 'many', ['Track'])
  const choices = within(await screen.findByRole('dialog', { name: 'Add relation' }))
  expect(choices.queryByRole('button', { name: /owner|hidden/ })).toBeNull()
  await userEvent.click(choices.getByRole('button', { name: 'tracks' }))
  await editor.openField()
  await command('Retry')
  await command('Visible fields')
  expect((await screen.findByRole('menu', { name: 'Visible fields' }))).toBeVisible()
  await userEvent.keyboard('{Escape}')
  const { groups } = editor
  expect(groups[0]).toEqual(existing)
  expect(groups[1]).toMatchObject({ section: 1, rows: [['tracks']], settings: { tracks: { relationView: 'table' } } })
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/records/Track/schema', '/api/web/records/Track/schema'])
})

it('uses the empty placeholder on a new tab for its first table section', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ ...schema, object: 'Track' }))
  const editor = await editRelations([{ title: 'Music', groups: [{ ...blank(0), rows: [[]] }] }], 0, 'many', ['Track'])
  await click('tracks')
  await editor.openField()
  await screen.findByRole('menuitem', { name: 'Visible fields' })
  const { groups } = editor
  expect(groups).toHaveLength(1)
  expect(groups[0]).toMatchObject({ section: 0, widget: 'relations', hideTitle: true, rows: [['tracks']] })
})
