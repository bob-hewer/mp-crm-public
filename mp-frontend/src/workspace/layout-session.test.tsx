import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { CardColumnsContext, type CardColumns } from '../ui/card/card-columns'
import { FieldSet } from '../ui/field-presentation'
import { CardLayout } from './CardLayout'
import { LayoutActions, LayoutCommandsProvider, LayoutSettings } from './layout-commands'
import { LayoutDraftsContext, useLayoutDrafts, useLayoutSession } from './layout-session'
import { describeLayout, layoutFields, type Schema } from './schema'

const schema: Schema = {
  revision: 'r1', object: 'Album', maxHops: 2, fields: {
    author: { type: 'short_text', create: true, update: true, multiple: false,
      attributes: [{ key: 'author', kind: 'text', role: 'value', sortable: true }] },
  },
}
const row = { object: schema.object, id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', values: { author: 'K.' } }

afterEach(() => vi.unstubAllGlobals())

function mount({ create = false, rejectFirst = false } = {}) {
  const reads: string[] = []
  const writes: { size: string; version: number; title: string }[] = []
  const dirty = vi.fn()
  const versions: Record<string, number> = { compact: 2 }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('/comments')) return Response.json({ canComment: false, canAttach: false, items: [] })
    if (!url.includes('/layouts/')) return Response.json({ items: [] })
    const size = url.split('/').at(-1)!
    if (init.method === 'GET') {
      reads.push(size)
      if (size === 'create') return new Response(null, { status: 404 })
      const content = describeLayout(schema)
      content[0].title = size
      return Response.json({ schema, layout: { content, version: versions[size], revision: schema.revision, fields: layoutFields(content) } })
    }
    const body = JSON.parse(String(init.body))
    writes.push({ size, version: body.version, title: body.content[0].title })
    if (body.version !== (versions[size] ?? 0)) return new Response(null, { status: 409 })
    if (rejectFirst && writes.length === 1) return new Response(null, { status: 503 })
    versions[size] = body.version + 1
    return Response.json({ ...body, version: body.version + 1 })
  })
  function Host() {
    const [columns, setColumns] = useState<CardColumns>(1)
    const [editing, configure] = useState(false)
    return <CardColumnsContext value={columns}>
      <button onClick={() => setColumns(columns === 1 ? 2 : 3)}>Switch size</button>
      <CardLayout dark={false} schema={schema} admin csrfToken="csrf"
        version={create ? undefined : 1} row={row} editing={editing} configure={configure}
        onLayoutChange={dirty} writable={false} issues={[]} />
    </CardColumnsContext>
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <FieldSet locale="en" usage="card">
      <LayoutCommandsProvider><LayoutSettings /><LayoutActions dark={false} /><Host /></LayoutCommandsProvider>
    </FieldSet>
  </QueryClientProvider></I18nProvider>)
  return { reads, writes, dirty, versions }
}

const click = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))
const tab = (name: string) => screen.findByRole('tab', { name })
async function rename(title: string) {
  await click('Tab options')
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
  const editor = await screen.findByRole('textbox', { name: 'Tab name' })
  fireEvent.change(editor, { target: { value: title } })
  fireEvent.keyDown(editor, { key: 'Enter' })
  expect(await tab(title)).toBeVisible()
}

it('keeps a single layout and its pending changes across resizes and retries', async () => {
  const { dirty, reads, writes } = mount({ rejectFirst: true })
  await click('Layout settings')
  expect(dirty).toHaveBeenLastCalledWith(false)
  await rename('Short')
  expect(dirty).toHaveBeenLastCalledWith(true)
  const current = await tab('Short')
  await click('Switch size')
  expect(await tab('Short')).toBe(current)
  await rename('Small')
  await click('Save')
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(writes).toEqual([{ size: 'compact', title: 'Small', version: 2 }])
  expect(dirty).toHaveBeenLastCalledWith(true)
  await click('Switch size')
  await tab('Small')
  expect(reads).toEqual(['compact'])
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  expect(writes.slice(1)).toEqual([{ size: 'compact', title: 'Small', version: 2 }])
  await waitFor(() => expect(dirty).toHaveBeenLastCalledWith(false))
})

it('keeps the original version after switching sizes and editing the same layout again', async () => {
  const { writes, versions } = mount()
  await click('Layout settings')
  await rename('Short')
  await click('Switch size')
  await tab('Short')
  versions.compact = 9
  await click('Switch size')
  await tab('Short')
  await rename('Small')
  await click('Save')
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(writes).toEqual([{ size: 'compact', title: 'Small', version: 2 }])
  expect(await tab('Small')).toBeVisible()
  await click('Cancel')
  expect(await tab('compact')).toBeVisible()
})

it('inherits the same saved layout for a draft and only publishes create', async () => {
  const { reads, writes } = mount({ create: true })
  await click('Layout settings')
  await rename('New')
  await click('Switch size')
  await tab('New')
  await rename('New album')
  await click('Switch size')
  await tab('New album')
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  expect(reads).toEqual(['create', 'compact'])
  expect(writes).toEqual([{ size: 'create', title: 'New album', version: 0 }])
})

it('leaves untouched layouts unpublished when switching size and saving', async () => {
  const { writes, dirty } = mount()
  await click('Layout settings')
  await click('Switch size')
  await tab('compact')
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  expect(writes).toEqual([])
  expect(dirty).not.toHaveBeenCalledWith(true)
})

it('leaves a reverted tab name unpublished', async () => {
  const { writes } = mount()
  await click('Layout settings')
  await rename('Temporary')
  await rename('compact')
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  expect(writes).toEqual([])
})

function workspace() {
  const client = new QueryClient()
  const changed = vi.fn()
  const configure = vi.fn()
  function Panel({ model, editing, admin }: { model: Schema; editing: boolean; admin: boolean }) {
    const session = useLayoutSession({ schema: model, csrfToken: 'csrf', admin, editing, configure, onLayoutChange: changed })
    const path = 'records/' + model.object + '/layouts/compact'
    return <>
      <button onClick={() => session.change(path, {
        layout: describeLayout(model), version: 3, revision: model.revision, queryKey: ['layout', model.object],
      })}>Edit</button>
      <button onClick={session.cancel}>Close card</button>
      {session.shared && session.draft(path) && <span>Pending {model.object}</span>}
    </>
  }
  function Workspace({ model, editing, admin }: { model?: Schema; editing: boolean; admin: boolean }) {
    const drafts = useLayoutDrafts('csrf', true)
    return <LayoutDraftsContext value={drafts}>
      {model && <Panel key={model.object} model={model} editing={editing} admin={admin} />}
      <button onClick={() => drafts.publish.mutate()} disabled={!drafts.dirty || !drafts.valid}>Publish</button>
      <button onClick={drafts.cancel}>Discard</button>
      {drafts.publish.isError && <span>Failed</span>}
    </LayoutDraftsContext>
  }
  const view = (model?: Schema, editing = true, admin = true) => <QueryClientProvider client={client}>
    <Workspace model={model} editing={editing} admin={admin} />
  </QueryClientProvider>
  const { rerender } = render(view(schema))
  return { client, changed, configure, show: (model?: Schema, editing?: boolean, admin?: boolean) =>
    rerender(view(model, editing, admin)) }
}

it('does not replace a newer layout with a delayed publication receipt', async () => {
  const { client } = workspace()
  const query = ['layout', 'Album']
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    client.setQueryData(query, { version: 5, layout: [] })
    return Response.json({ ...JSON.parse(String(init.body)), version: 4 })
  })
  await click('Edit')
  await click('Publish')
  await waitFor(() => expect(screen.queryByText('Pending Album')).toBeNull())
  expect(client.getQueryData(query)).toMatchObject({ version: 5 })
})

it('keeps workspace drafts after closing cards and retries only unpublished documents using their own schemas', async () => {
  const writes: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    writes.push(url + '/' + body.revision)
    if (writes.length === 2) return new Response(null, { status: 503 })
    return Response.json({ ...body, version: 4 })
  })
  const { client, show, changed, configure } = workspace()
  await click('Edit')
  await click('Close card')
  expect(configure).toHaveBeenCalledWith(false)
  const artist = { ...schema, object: 'Artist', revision: 'r2', fields: { label: schema.fields.author } }
  show(artist)
  await click('Edit')
  show(schema, false)
  expect(screen.getByText('Pending Album')).toBeVisible()
  expect(changed).not.toHaveBeenCalledWith(true)
  show()
  await click('Publish')
  await screen.findByText('Failed')
  expect(client.getQueryData(['layout', 'Album'])).toMatchObject({ version: 4 })
  show(schema)
  expect(screen.queryByText('Pending Album')).toBeNull()
  show(artist)
  expect(screen.getByText('Pending Artist')).toBeVisible()
  show()
  await click('Publish')
  await waitFor(() => expect(screen.getByText('Publish')).toBeDisabled())
  expect(client.getQueryData(['layout', 'Artist'])).toMatchObject({ version: 4 })
  expect(writes).toEqual(['/api/web/records/Album/layouts/compact/r1', '/api/web/records/Artist/layouts/compact/r2',
    '/api/web/records/Artist/layouts/compact/r2'])
})

it('only stages authorized edits and blocks a changed object revision until workspace cancellation', async () => {
  const { show } = workspace()
  show(schema, false)
  await click('Edit')
  show(schema, true, false)
  await click('Edit')
  expect(screen.getByText('Publish')).toBeDisabled()
  show(schema)
  await click('Edit')
  expect(screen.getByText('Publish')).toBeEnabled()
  show({ ...schema, revision: 'r3' })
  expect(screen.getByText('Publish')).toBeDisabled()
  expect(screen.getByText('Pending Album')).toBeVisible()
  show()
  expect(screen.getByText('Publish')).toBeDisabled()
  await click('Discard')
  show(schema)
  expect(screen.queryByText('Pending Album')).toBeNull()
})
