import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import type { RecordProjection } from '../records'
import { CardLayout } from './CardLayout'
import { LayoutDialog } from './LayoutDialog'
import {
  blank, moveSection, placeField, removePlacement, removeSection, setPlacement, swapFields, transferWidget,
} from './card-layout-model'
import { describeLayout, layoutFields, parseLayout, type Layout, type Schema } from './schema'

const field = (name: string) => ({
  type: 'short_text', create: true, update: true, multiple: false,
  attributes: [{ key: name, kind: 'text', role: 'value', sortable: true }],
})
const schema: Schema = {
  revision: 'r1', object: 'Album', maxHops: 2, titleField: 'title', fields: { title: field('title'), author: field('author') },
}
const row = { object: schema.object, id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', values: { title: 'Blue', author: 'K.' } }
const compact = '/api/web/records/Album/layouts/compact'
const detail = '/api/web/records/Album/layouts/detail'
function response(content: Layout, version = 5) {
  return Response.json({ schema, layout: { content, version, revision: schema.revision, fields: layoutFields(content) } })
}
function mount(respond: (url: string, init: RequestInit) => Response, admin = true, record: RecordProjection = row) {
  function Host() {
    const [editing, configure] = useState(false)
    return <CardLayout dark={false} schema={schema} expanded={false} admin={admin} csrfToken="csrf"
      version={2} row={record} editing={editing} configure={configure} writable={false} issues={[]} />
  }
  const fetch = vi.fn(async (url: string, init: RequestInit) => respond(url, init))
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    url === '/api/web/records/Album/' + row.id + '/comments' && init.method === 'GET'
      ? Promise.resolve(Response.json({ items: [] })) : fetch(url, init))
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <Host />
  </QueryClientProvider></I18nProvider>)
  return fetch
}
const click = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))
const fill = (name: string, value: string) => fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } })
afterEach(() => vi.unstubAllGlobals())

it('keeps section order, field overrides and dependencies consistent across tab moves', () => {
  const layout = describeLayout(schema)
  const tab = layout[0]
  tab.sections = [{ title: 'A', columns: 1 }, { title: 'B', columns: 3 }]
  tab.groups.push(blank(1))
  setPlacement(tab.groups[0], 'title', { style: 'tile', units: 2 })
  placeField(layout, { tab: 0, group: 1 }, 'title', true)
  expect(tab.groups[0].settings).toEqual({ title: { style: 'tile', units: 2 } })
  expect(tab.groups[1].settings).toBeUndefined()
  setPlacement(tab.groups[1], 'title', { title: 'Alias', units: 3 })
  expect(layoutFields(layout)).toEqual(['title', 'author'])
  expect(parseLayout(layout, ['title', 'author'], schema)).toEqual(layout)
  expect(parseLayout(layout, ['title', 'author', 'title'], schema)).toBeUndefined()
  const alias = { tab: 0, group: 1, field: 'title' }
  const author = { tab: 0, group: 0, field: 'author' }
  expect(swapFields(layout, alias, author, schema)).toBeUndefined()
  expect(transferWidget(layout, alias, 0, 0)).toEqual(alias)
  removePlacement(tab.groups[0], 'title')
  const swapped = swapFields(layout, alias, author, schema)!
  expect(swapped[0].groups[0].settings).toEqual({ title: { title: 'Alias', units: 3 } })
  expect(swapped[0].groups[1].settings).toBeUndefined()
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
  expect(parseLayout(layout, ['title', 'author'], schema)).toEqual(layout)
})

it('moves the local placement between widgets of the same section and rejects duplicate rows there', () => {
  const layout = describeLayout(schema)
  const { groups } = layout[0]
  groups.push(blank(0))
  setPlacement(groups[0], 'title', { title: 'Local' })
  placeField(layout, { tab: 0, group: 1 }, 'title', true)
  expect(groups[0].rows).toEqual([['author']])
  expect(groups[0].settings).toBeUndefined()
  expect(groups[1].settings?.title).toEqual({ title: 'Local' })
  groups[0].rows.push(['title'])
  expect(parseLayout(layout, ['title', 'author'], schema)).toBeUndefined()
})

it('rejects invalid section references, detached overrides, duplicate starts and non-relations in a relation widget', () => {
  const layout = describeLayout(schema)
  const item = layout[0].groups[0]
  const valid = () => parseLayout(layout, ['title', 'author'], schema)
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
  await click('Card layout')
  expect(screen.getByText('Blue').closest('[data-placement]')).toBe(fieldNode)
  await click('Widget 1')
  await click('Add section')
  fill('Section name', 'Shipping')
  fill('Widget name', 'Customer')
  const dialog = within(screen.getByRole('dialog'))
  await userEvent.click(dialog.getByRole('combobox', { name: 'Field' }))
  await userEvent.click(await screen.findByRole('option', { name: /title/ }))
  await click('Add row')
  fill('Field label on this card', 'Recipient')
  await click('Apply')
  expect(fetch).toHaveBeenCalledTimes(1)
  await screen.findByText('Recipient')
  const toggle = screen.getByRole('button', { name: 'Shipping' })
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await userEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await click('Layout options')
  await click('Publish layout')
  await screen.findByRole('button', { name: 'Card layout' })
  const [, init] = fetch.mock.calls[1]
  expect(init.method).toBe('PUT')
  expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
  const body = JSON.parse(String(init.body))
  expect(body).toMatchObject({ version: 5, revision: 'r1', fields: ['title', 'author'] })
  expect(body.content[0].groups[0].rows).toEqual([['title'], ['author']])
  expect(body.content[0].groups[1].rows).toEqual([['title']])
  expect(body.content[0].groups[1].settings.title.title).toBe('Recipient')
  expect(body.content[0].sections[1].title).toBe('Shipping')
})

it('copies the other published variant into a preview without writing it, then discards the preview', async () => {
  const source = describeLayout(schema)
  source[0].title = 'Large'
  const fetch = mount(url => url === detail ? response(source, 19) : new Response(null, { status: 404 }))
  await click('Card layout')
  await click('Layout options')
  await click('Copy from · Full card')
  expect(await screen.findByRole('dialog', { name: 'Copy from' })).toHaveAccessibleDescription(/Replace the current preview/)
  await click('Confirm')
  await screen.findByDisplayValue('Large')
  await click('Apply')
  await screen.findByRole('tab', { name: 'Large' })
  await click('Layout options')
  await click('Reset layout')
  await screen.findByRole('tab', { name: 'Details' })
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([[compact, 'GET'], [detail, 'GET']])
})

it('keeps unsaved layout options after cancelling a replacement or failing to load the other variant', async () => {
  const fetch = mount(() => new Response(null, { status: 404 }))
  await click('Card layout')
  await click('Layout options')
  fill('Tab name', 'Local preview')
  await click('Use default layout')
  const replace = await screen.findByRole('dialog', { name: 'Use default layout' })
  await userEvent.click(within(replace).getByRole('button', { name: 'Cancel' }))
  expect(await screen.findByRole('textbox', { name: 'Tab name' })).toHaveValue('Local preview')
  await click('Copy from · Full card')
  await click('Confirm')
  expect(await screen.findByText('No compatible published layout for that card size.')).toBeVisible()
  expect(screen.getByRole('textbox', { name: 'Tab name' })).toHaveValue('Local preview')
  await click('Use default layout')
  await click('Confirm')
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Tab name' })).not.toHaveValue('Local preview'))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method])).toEqual([[compact, 'GET'], [detail, 'GET']])
})

it('resizes a placement by keyboard, retains the edit on conflict and only deletes by the saved version', async () => {
  const layout = describeLayout(schema)
  layout[0].groups[0].rows = [['title', 'author']]
  const fetch = mount((_, init) => {
    if (init.method === 'GET') return response(layout)
    return new Response(null, { status: init.method === 'PUT' ? 409 : 204 })
  })
  await click('Card layout')
  expect(screen.getByText('Blue').closest('[data-card-title]')).toBeNull()
  const grip = await screen.findByRole('separator', { name: 'Resize field title' })
  fireEvent.keyDown(grip, { key: 'ArrowRight' })
  expect(grip).toHaveAttribute('aria-valuenow', '2')
  await click('Layout options')
  await click('Publish layout')
  await screen.findByRole('alert')
  expect(JSON.parse(String(fetch.mock.calls[1][1].body)).content[0].groups[0].settings.title.units).toBe(2)
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  await click('Unpublish layout')
  expect(await screen.findByRole('dialog', { name: 'Unpublish layout' })).toHaveAccessibleDescription(/Restore the default layout for everyone/)
  await click('Confirm')
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(fetch.mock.calls[2][0]).toBe(compact + '?version=5')
  expect(fetch.mock.calls[2][1].method).toBe('DELETE')
})

it('omits a rule-hidden title in the pinned heading and the layout editor', async () => {
  mount(() => response(describeLayout(schema)), true, { ...row, ruleStates: { title: { visible: false } } })
  expect(await screen.findByText('K.')).toBeVisible()
  expect(screen.queryByRole('heading', { name: 'Blue' })).toBeNull()
  await click('Card layout')
  expect(screen.queryByText('Blue')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Field options title' })).toBeNull()
})

it('uses the designated first tab and never offers publication to a reader', async () => {
  const layout = describeLayout(schema)
  layout.unshift({ title: 'First', groups: [blank(0)] })
  layout[1].start = true
  mount(() => response(layout), false)
  expect(await screen.findByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.queryByRole('button', { name: 'Card layout' })).toBeNull()
  expect(screen.getByText('Blue')).toBeInTheDocument()
})

it('falls back to the permitted fields without overwriting an unknown renderer', async () => {
  const layout = describeLayout(schema)
  layout[0].groups[0].section = 9
  mount(() => response(layout))
  expect((await screen.findByText(/This layout requires another renderer/)).closest('[role]')).toHaveAttribute('role', 'status')
  expect(screen.queryByRole('button', { name: 'Card layout' })).toBeNull()
  expect(screen.getByText('Blue')).toBeInTheDocument()
})

function editRelations(layout: Layout, group: number, relation: 'many' | 'parents', targets: string[]) {
  const links = { ...field('tracks'), type: 'relation_many', multiple: true, relation, targets }
  const source = { ...schema, fields: {
    ...schema.fields, tracks: links, owner: { ...links, relation: 'one', multiple: false },
    hidden: { ...links, settings: { presentation: { layoutEditor: false } } },
  } }
  const apply = vi.fn<(layout: Layout, index: number) => void>()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <LayoutDialog dark={false} schema={source} variant="compact" csrfToken="csrf" layout={layout} location={{ tab: 0, group }}
      busy={false} version={1} onApply={apply} onClose={vi.fn()} onPublish={vi.fn()} onDiscard={vi.fn()} />
  </QueryClientProvider></I18nProvider>)
  return apply
}

it('adds an independent to-many table and keeps columns and widths per target through view changes', async () => {
  const target = { ...schema, object: 'Track', fields: {
    title: field('title'), year: field('year'), hidden: { ...field('hidden'), settings: { presentation: { list: false } } },
  } }
  const fetch = vi.fn(async (url: string) => Response.json(url === '/api/web/records/Track/schema'
    ? target : { ...schema, object: 'Recording', fields: { title: field('title') } }))
  vi.stubGlobal('fetch', fetch)
  const existing = { ...blank(0), rows: [['tracks']] }
  setPlacement(existing, 'tracks', { title: 'Featured', relationView: 'tags' })
  const apply = editRelations([{ title: 'Music', sections: [{ title: 'Info', columns: 1 }, { title: 'Tracks', columns: 1 }],
    groups: [existing, { ...blank(1), rows: [['title']] }] }], 1, 'parents', ['Track', 'Recording'])
  await click('Add to-many relation')
  const view = screen.getByRole('combobox', { name: 'Show related records as' })
  expect(view).toHaveTextContent('Table')
  await userEvent.click(screen.getByRole('switch', { name: 'Allow adding records' }))
  await click('Columns')
  const settings = within(await screen.findByRole('dialog', { name: 'Columns' }))
  expect(settings.queryByRole('checkbox', { name: 'hidden' })).toBeNull()
  await userEvent.click(settings.getByRole('checkbox', { name: 'year' }))
  await userEvent.click(settings.getByRole('button', { name: 'Column settings · title' }))
  expect(settings.queryByRole('combobox', { name: /Pin column|Column total|Row height/ })).toBeNull()
  fill('Width in pixels', '39')
  expect(settings.getByRole('button', { name: 'Apply' })).toBeDisabled()
  fill('Width in pixels', '211')
  await userEvent.click(settings.getByRole('button', { name: 'Apply' }))
  await userEvent.click(screen.getByRole('combobox', { name: 'Related object' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Recording' }))
  await click('Columns')
  const second = within(await screen.findByRole('dialog', { name: 'Columns' }))
  await userEvent.click(second.getByRole('button', { name: 'Column settings · title' }))
  expect(second.getByRole('textbox', { name: 'Width in pixels' })).toHaveValue('')
  fill('Width in pixels', '123')
  await userEvent.click(second.getByRole('button', { name: 'Apply' }))
  for (const option of ['List', 'Tags', 'Table']) {
    await userEvent.click(view)
    await userEvent.click(await screen.findByRole('option', { name: option }))
    expect(screen.getByRole('switch', { name: 'Allow adding records' })).not.toBeChecked()
  }
  await click('Apply')
  const { groups } = apply.mock.calls[0][0][0]
  expect(groups[0]).toEqual(existing)
  expect(groups[2]).toMatchObject({ section: 1, widget: 'relations', hideTitle: true, rows: [['tracks']], settings: { tracks: {
    relationView: 'table', allowAdd: false, tables: {
      Track: { columns: ['title'], widths: { title: 211 } }, Recording: { columns: ['title'], widths: { title: 123 } },
    },
  } } })
})

it('moves a local relation into a table and retries loading columns without losing its label', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ...schema, object: 'Track' }))
  vi.stubGlobal('fetch', fetch)
  const existing = { ...blank(0), rows: [['tracks'], ['title']] }
  setPlacement(existing, 'tracks', { title: 'Favorites', allowAdd: false })
  const apply = editRelations([{ title: 'Music', groups: [existing] }], 0, 'many', ['Track'])
  await userEvent.click(await screen.findByRole('combobox', { name: 'To-many relation' }))
  expect(screen.queryByRole('option', { name: /owner|hidden/ })).toBeNull()
  await userEvent.click(await screen.findByRole('option', { name: /tracks.*Move/i }))
  await click('Add to-many relation')
  await click('Retry')
  await click('Columns')
  await userEvent.click(within(await screen.findByRole('dialog', { name: 'Columns' })).getByRole('button', { name: 'Cancel' }))
  await click('Apply')
  const { groups } = apply.mock.calls[0][0][0]
  expect(groups[0].rows).toEqual([['title']])
  expect(groups[1].settings?.tracks).toEqual({ title: 'Favorites', allowAdd: false, relationView: 'table' })
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/records/Track/schema', '/api/web/records/Track/schema'])
})

it('uses the empty group of a new section for a to-many table without adding an empty row above it', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ ...schema, object: 'Track' }))
  const apply = editRelations([{ title: 'Music', groups: [{ ...blank(0), rows: [['title']] }] }], 0, 'many', ['Track'])
  await click('Add section')
  await click('Add to-many relation')
  await screen.findByRole('button', { name: 'Columns' })
  await click('Apply')
  const { groups } = apply.mock.calls[0][0][0]
  expect(groups).toHaveLength(2)
  expect(groups[1]).toMatchObject({ section: 1, widget: 'relations', hideTitle: true, rows: [['tracks']] })
})
