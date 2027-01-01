import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { Editor } from '@tiptap/react'
import userEvent from '@testing-library/user-event'
import { createRef, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Activity, useActivityCounts } from './Activity'
import { useCardRelations } from './useCardRelations'
import { Presence } from './Presence'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const parent = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const fileId = 'ce9100b6-47f4-4d37-b6ee-000000000002'
const name = { type: 'short_text', create: true, update: true, multiple: false, settings: { label: 'Subject' },
  attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] }
const schema = { object: 'Album', revision: 'r1', maxHops: 1, titleField: 'name', fields: { name } }
const props = { schema, id, dark: false, csrfToken: 'csrf' }
const root = '/api/web/records/Album/' + id
const createdAt = '2026-03-08T12:00:00Z'

function mount(content: ReactNode) {
  return render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    {content}
  </QueryClientProvider></I18nProvider>)
}

afterEach(() => vi.unstubAllGlobals())

it('hides the empty comment prompt while the editor has focus', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ canComment: true, canAttach: true, items: [] }))
  mount(<Activity {...props} widget="comments" />)
  const editor = await screen.findByRole('textbox', { name: 'Record comment' })
  expect(screen.getByText('Comment')).toBeVisible()
  await userEvent.click(editor)
  expect(screen.queryByText('Comment')).toBeNull()
  act(() => editor.blur())
  expect(screen.getByText('Comment')).toBeVisible()
})

it('accepts a drop on an empty unfocused comment and waits for Send before staging', async () => {
  const file = new File(['hello'], 'test.txt')
  const writes: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ canComment: true, canAttach: true, items: [] })
    writes.push(url)
    if (url.startsWith('/api/web/attachments?')) {
      expect(init.body).toBe(file)
      return Response.json({ id: fileId })
    }
    const body = JSON.parse(String(init.body))
    expect(body).toEqual({ id: expect.any(String), text: '', attachments: [fileId] })
    return Response.json(body, { status: 201 })
  })
  mount(<Activity {...props} widget="comments" />)
  const editor = await screen.findByRole('textbox', { name: 'Record comment' })
  expect(editor).not.toHaveFocus()
  const dataTransfer = { files: [file], types: ['Files'] }
  fireEvent.dragEnter(editor, { dataTransfer })
  expect(screen.getByText('Drop files here')).toBeVisible()
  expect(editor).not.toHaveFocus()
  fireEvent.drop(editor, { dataTransfer })
  expect(screen.queryByText('Drop files here')).toBeNull()
  expect(editor).toHaveFocus()
  expect(screen.getByText(file.name)).toBeVisible()
  expect(writes).toHaveLength(0)
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(writes).toEqual([expect.stringMatching(/^\/api\/web\/attachments\?/), root + '/comments']))
  await waitFor(() => expect(screen.queryByText(file.name)).toBeNull())
})

it('requests older pages to focus a linked comment, stages the reply file once and keeps the entire command on retry', async () => {
  const submitted: object[] = []
  const uploads: Blob[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('/api/web/attachments?')) {
      const params = new URL(url, location.href).searchParams
      expect(Object.fromEntries(params)).toEqual({ object: 'Album', recordId: id, field: '$comment', name: 'test.txt' })
      expect(new Headers(init.headers).get('Content-Type')).toBe('application/octet-stream')
      uploads.push(init.body as Blob)
      return Response.json({ id: fileId })
    }
    if (url === root + '/comments?before=earlier%2B%2F') {
      return Response.json({ canComment: true, canAttach: true, items: [{ version: 1, id: parent, text: 'Original', createdAt }] })
    }
    expect(url).toBe(root + '/comments')
    if (init.method === 'GET') return Response.json({
      canComment: true, canAttach: true, items: [{ version: 1, id: fileId, text: 'Newest', createdAt, replyTo: parent }], nextCursor: 'earlier+/',
    })
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    submitted.push(JSON.parse(String(init.body)))
    if (submitted.length === 1) throw new Error('lost response')
    return Response.json(submitted[0], { status: 201 })
  })
  const { container } = mount(<Activity {...props} widget="comments" focusComments={parent} />)
  const article = (await screen.findByText('Original')).closest('article')!
  await waitFor(() => expect(article).toHaveFocus())
  await userEvent.click(within(article).getByRole('button', { name: 'Reply' }))
  const text = screen.getByRole('textbox', { name: 'Record comment' })
  expect(text).toHaveFocus()
  const file = new File(['hello'], 'test.txt')
  fireEvent.drop(text, { dataTransfer: { files: Array(21).fill(file), types: ['Files'] } })
  expect(screen.getByRole('alert')).toHaveTextContent('20')
  expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  expect(uploads).toHaveLength(0)
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type=file]')!, file)
  expect(screen.queryByRole('alert')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(await screen.findByRole('alert')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Retry sending' }))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  expect(uploads).toEqual([file])
  expect(submitted).toHaveLength(2)
  expect(submitted[1]).toEqual(submitted[0])
  expect(submitted[0]).toEqual({ id: expect.any(String), text: '', replyTo: parent, attachments: [fileId] })
})

it('round trips the shared formatting controls, Unicode, a mention and a dropped file in one comment', async () => {
  const sent: object[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('/api/web/attachments?')) return Response.json({ id: fileId })
    if (init.method === 'GET') return Response.json({ canComment: true, canAttach: true, items: sent.map(item => ({ ...item, createdAt, version: 1, mentions: [] })) })
    sent.push(JSON.parse(String(init.body)))
    return Response.json(sent[0], { status: 201 })
  })
  mount(<Activity {...props} widget="comments" />)
  const field = await screen.findByRole('textbox', { name: 'Record comment' })
  const editor = 'editor' in field && field.editor
  if (!(editor instanceof Editor)) throw Error('Comment editor missing')
  act(() => field.focus())
  await userEvent.click(screen.getByRole('button', { name: 'Formatting' }))
  expect(within(screen.getByRole('group', { name: 'Formatting' })).getAllByRole('button')).toHaveLength(5)
  act(() => { editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'mention', attrs: { id: parent, label: 'Hidden label' } },
    { type: 'text', text: ' 🟢 ' },
    { type: 'text', text: 'Да', marks: [{ type: 'bold' }, { type: 'italic' }] },
    { type: 'hardBreak' },
    { type: 'text', text: 'нет', marks: [{ type: 'strike' }] },
    { type: 'text', text: '42', marks: [{ type: 'code' }] },
    { type: 'text', text: 'сайт', marks: [{ type: 'link', attrs: { href: 'https://example.org/' } }] },
  ] }] }) })
  fireEvent.drop(field, { dataTransfer: { files: [new File(['hello'], 'notes.txt')], types: ['Files'] } })
  expect(screen.getByText('notes.txt')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  const message = await screen.findByRole('article')
  expect(sent).toEqual([{ id: expect.any(String), attachments: [fileId], mentions: [parent], text: '🟢 Да\nнет42сайт',
    format: [{ from: 2, to: 4, bold: true, italic: true }, { from: 5, to: 8, strike: true },
      { from: 8, to: 10, code: true }, { from: 10, to: 14, href: 'https://example.org/' }] }])
  expect(message.querySelector('strong em')).toHaveTextContent('Да')
  expect(message.querySelector('s')).toHaveTextContent('нет')
  expect(message.querySelector('code')).toHaveTextContent('42')
  expect(within(message).getByRole('link')).toHaveAttribute('href', 'https://example.org/')
  expect(message).not.toHaveTextContent('Hidden label')
})

it('counts UTF-8 bytes and requires a successful reload after a conflicting comment', async () => {
  const attempts: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ canComment: true, canAttach: true, items: [] })
    attempts.push(JSON.parse(String(init.body)).id)
    return Response.json({}, { status: attempts.length === 1 ? 409 : 201 })
  })
  mount(<Activity {...props} widget="comments" />)
  const text = await screen.findByRole('textbox', { name: 'Record comment' })
  const editor = 'editor' in text && text.editor
  if (!(editor instanceof Editor)) throw Error('Comment editor missing')
  act(() => text.focus())
  const send = screen.getByRole('button', { name: 'Send' })
  act(() => { editor.commands.setContent('я'.repeat(8193)) })
  expect(send).toBeDisabled()
  act(() => { editor.commands.setContent('я'.repeat(8192)) })
  expect(send).toBeEnabled()
  fireEvent.keyDown(text, { key: 'Enter', shiftKey: true })
  expect(attempts).toEqual([])
  expect(send).toBeDisabled()
  act(() => { editor.commands.setContent('я'.repeat(8192)) })
  fireEvent.keyDown(text, { key: 'Enter' })
  const reload = await screen.findByRole('button', { name: 'Refresh' })
  expect(send).toBeDisabled()
  await userEvent.click(reload)
  act(() => text.focus())
  await waitFor(() => expect(send).toBeEnabled())
  await userEvent.click(send)
  await waitFor(() => expect(text).toHaveTextContent(/^$/))
  expect(new Set(attempts).size).toBe(2)
})

it('refreshes service counts on a new record version and never carries a count into another record or draft', async () => {
  const client = new QueryClient()
  const draft: { record: string; version?: number } = { record: id }
  let originals = 9
  const calls = vi.fn(async (url: string) => {
    if (url.includes(parent)) return new Response(null, { status: 403 })
    if (url.endsWith('tasks/query')) return Response.json({ items: [], total: 0 })
    if (url.endsWith('history')) return Response.json({ items: [] })
    return Response.json({ items: [], maxDepth: 3, total: originals })
  })
  vi.stubGlobal('fetch', calls)
  const { result, rerender } = renderHook(({ record, version }: typeof draft) => {
    const row = { id: record, version: version ?? 0, values: {} }
    useCardRelations(schema, { status: 'ready', rows: version ? [row] : [] })
    return useActivityCounts({ ...props, row, version, tasksEnabled: record === id, historyEnabled: record === id })
  }, { initialProps: draft, wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
  expect(calls).not.toHaveBeenCalled()
  rerender({ record: id, version: 1 })
  await waitFor(() => expect(result.current).toMatchObject({ files: 9, tasks: 0, history: 0 }))
  expect(calls).toHaveBeenCalledTimes(3)
  originals = 8
  rerender({ record: id, version: 2 })
  await waitFor(() => expect(result.current.files).toBe(8))
  expect(calls).toHaveBeenCalledTimes(6)
  rerender({ record: parent, version: 1 })
  expect(result.current.files).toBeNull()
  await waitFor(() => expect(result.current.filesDenied).toBe(true))
  expect(result.current.files).toBeUndefined()
  expect(calls).toHaveBeenCalledTimes(7)
})

it('reveals each changed field independently and keeps both description versions intact', async () => {
  const description = { ...name, type: 'rich_text', settings: { label: 'Description' },
    attributes: [{ key: 'description', role: 'value', kind: 'json', sortable: false }] }
  const doc = (text: string) => ({ schemaVersion: 1, doc: {
    type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  } })
  const before = 'Before ' + 'a'.repeat(500)
  const after = 'After ' + 'b'.repeat(500)
  vi.stubGlobal('fetch', async () => Response.json({ items: [{
    eventId: 1, at: createdAt, action: 'update',
    before: { name: 'Monday', description: doc(before) }, after: { name: 'Tuesday', description: doc(after) },
  }] }))
  mount(<Activity {...props} schema={{ ...schema, descriptionField: 'description', fields: { name, description } }} widget="history" />)
  const entry = within(await screen.findByRole('listitem'))
  expect(entry.getByText('Changed')).toBeVisible()
  expect(entry.getByRole('time')).toHaveAttribute('datetime', new Date(createdAt).toISOString())
  const title = entry.getByRole('button', { name: 'Subject', expanded: false })
  const body = entry.getByRole('button', { name: 'Description', expanded: false })
  expect(entry.queryByText(/Monday|Before|After/)).toBeNull()
  body.focus()
  await userEvent.keyboard('{Enter}')
  expect(body).toHaveAttribute('aria-expanded', 'true')
  expect(entry.getByText(before + ' → ' + after)).toBeVisible()
  expect(entry.queryByText(/Monday/)).toBeNull()
  await userEvent.click(title)
  expect(entry.getByText('Monday → Tuesday')).toBeVisible()
  expect(entry.getByText(before + ' → ' + after)).toBeVisible()
  body.focus()
  await userEvent.keyboard(' ')
  expect(body).toHaveAttribute('aria-expanded', 'false')
  expect(entry.queryByText(/Before|After/)).toBeNull()
  expect(entry.getByText('Monday → Tuesday')).toBeVisible()
})

it('preserves the field filter when paging the projected history', async () => {
  const paths: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    paths.push(url)
    if (url.includes('before=3')) return Response.json({ items: [{
      eventId: 2, at: createdAt, action: 'update', before: { name: 'Sunday' }, after: { name: 'Monday' },
    }], nextBefore: 2 })
    if (url.includes('before=2')) return Response.json({}, { status: 403 })
    return Response.json({ items: [{
      eventId: 3, at: createdAt, action: 'update', before: { name: 'Monday' }, after: { name: 'Tuesday' },
    }], nextBefore: 3 })
  })
  mount(<Activity {...props} widget="history" />)
  const first = within(await screen.findByRole('listitem'))
  await userEvent.click(first.getByRole('button', { name: 'Subject', expanded: false }))
  expect(first.getByText('Monday → Tuesday')).toBeVisible()
  const filter = screen.getByRole('button', { name: 'Filter' })
  expect(filter).toHaveAttribute('aria-expanded', 'false')
  await userEvent.click(filter)
  await userEvent.click(screen.getByRole('combobox', { name: 'Field' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Subject' }))
  await userEvent.click(filter)
  expect(filter).toHaveAttribute('aria-expanded', 'false')
  await userEvent.click(await screen.findByRole('button', { name: 'More' }))
  await waitFor(() => expect(paths).toContain(root + '/history?field=name&before=3'))
  await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2))
  const older = within(screen.getAllByRole('listitem')[1])
  await userEvent.click(older.getByRole('button', { name: 'Subject', expanded: false }))
  expect(older.getByText('Sunday → Monday')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'More' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Access denied')
  expect(screen.queryByRole('listitem')).toBeNull()
})

it('keeps the root identity when opening comment files and renders the authorized download', async () => {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(url).toBe(root + '/attachment-tree')
    const { field } = JSON.parse(String(init.body))
    return Response.json({
      maxDepth: 3, items: field === '$comment' ? [{ kind: 'file', id: fileId, name: 'invoice.csv', size: 20 }] :
        [{ kind: 'comments', field: '$comment' }],
    })
  })
  mount(<Activity {...props} widget="files" />)
  const folder = await screen.findByRole('row', { name: 'Comments' })
  expect(folder).toHaveAttribute('aria-expanded', 'false')
  await userEvent.click(folder)
  const download = await screen.findByLabelText('Download invoice.csv')
  expect(download).toHaveAttribute('href', '/api/web/attachments/' + fileId)
  expect(download).toHaveAttribute('download')
  await userEvent.click(folder)
  await waitFor(() => expect(screen.queryByLabelText('Download invoice.csv')).toBeNull())
})

it('pages a related folder on demand and drops its whole projection on a denied response', async () => {
  const path = [{ field: 'artists', object: 'Artist', id: parent }]
  const requests: object[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/records/Artist/schema') return Response.json({
      ...schema, object: 'Artist', fields: { docs: { ...name, settings: { translations: { en: 'Documents' } } } },
    })
    expect(url).toBe(root + '/attachment-tree')
    const body = JSON.parse(String(init.body))
    requests.push(body)
    if (body.offset) return Response.json({}, { status: 403 })
    if (body.field === 'artists') return Response.json({ maxDepth: 3, items: [{ kind: 'record', object: 'Artist', id: parent, name: 'Band' }] })
    if (body.field === 'docs') return Response.json({
      maxDepth: 3, items: [{ kind: 'file', id: fileId, name: 'invoice.csv', size: 20 }], nextOffset: 1,
    })
    return Response.json({ maxDepth: 3, items: body.path ? [{ kind: 'attachments', field: 'docs', label: 'docs' }]
      : [{ kind: 'relation', field: 'artists', label: 'artists' }] })
  })
  const fields = { artists: { ...name, settings: { label: 'Artists' } }, docs: { ...name, settings: { label: 'Wrong folder' } } }
  mount(<Activity {...props} schema={{ ...schema, fields }} widget="files" />)
  const folder = await screen.findByRole('row', { name: 'Artists' })
  expect(requests).toEqual([{ offset: 0, includeTotal: true }])
  await userEvent.click(folder)
  await userEvent.click(await screen.findByRole('row', { name: 'Band' }))
  await userEvent.click(await screen.findByRole('row', { name: 'Documents' }))
  expect(await screen.findByLabelText('Download invoice.csv')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'More' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Access denied')
  expect(screen.queryByLabelText('Download invoice.csv')).toBeNull()
  expect(requests).toEqual([{ offset: 0, includeTotal: true }, { field: 'artists', offset: 0 }, { path, offset: 0 },
    { path, field: 'docs', offset: 0 }, { path, field: 'docs', offset: 1 }])
})

it('rebuilds the visible task tree across pages and opens a leaf without offering a write', async () => {
  const open = vi.fn()
  const leaf = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  const detached = 'ce9100b6-47f4-4d37-b6ee-000000000004'
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/records') return Response.json({ revision: 'r1', items: [] })
    expect(url).toBe('/api/web/tasks/query')
    const body = JSON.parse(String(init.body))
    expect(body).toMatchObject({ scope: 'card', object: schema.object, id })
    expect(body.includeTotal).toBe(body.offset ? undefined : true)
    if (body.offset === 2) return Response.json({ items: [
      { id: fileId, version: 1, values: { name: 'Mix', parentTaskId: parent } },
      { id: detached, version: 1, values: { name: 'Artwork', parentTaskId: parent, status: 'cancelled' },
        ruleStates: { parentTask: { visible: false }, status: { visible: false } } },
    ] })
    return Response.json({ items: [{
      id: parent, version: 1, values: { name: 'Record', status: 'in_progress', deadline: createdAt, assigneeName: 'Hidden' },
      ruleStates: { assignee: { visible: false } },
    }, { id: leaf, version: 1, values: { name: 'Master', status: 'completed', parentTaskId: fileId } }], nextOffset: 2 })
  })
  mount(<Activity {...props} widget="tasks" onOpen={open} />)
  const list = await screen.findByRole('list', { name: 'Tasks' })
  expect(list).toHaveTextContent('In progress')
  expect(list).toHaveTextContent('2026')
  expect(list).not.toHaveTextContent('Hidden')
  expect(list).not.toHaveTextContent('Unassigned')
  const [openTask, doneTask] = within(list).getAllByRole('checkbox')
  expect(openTask).toBeDisabled()
  expect(openTask).not.toBeChecked()
  expect(doneTask).toBeDisabled()
  expect(doneTask).toBeChecked()
  const levels = () => within(list).getAllByRole('listitem').map(item => item.getAttribute('aria-level'))
  expect(levels()).toEqual(['1', '1'])
  await userEvent.click(screen.getByRole('button', { name: 'More' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Collapse subtasks Mix · 1/1' }))
  expect(levels()).toEqual(['1', '2', '1'])
  expect(list).not.toHaveTextContent('Master')
  await userEvent.click(screen.getByRole('button', { name: 'Collapse subtasks Record · 0/1' }))
  expect(list).toHaveTextContent('Artwork')
  expect(list).not.toHaveTextContent('Mix')
  await userEvent.click(screen.getByRole('button', { name: 'Expand subtasks Record · 0/1' }))
  await userEvent.click(screen.getByRole('button', { name: 'Expand subtasks Mix · 1/1' }))
  expect(levels()).toEqual(['1', '2', '3', '1'])
  expect(within(list).getAllByRole('checkbox')).toHaveLength(2)
  expect(open).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Master' }))
  expect(open).toHaveBeenCalledWith('Task', leaf)
})

it.each(['Album', 'Task'])('adds a task in the %s card and refreshes the same list', async object => {
  const child = object === 'Task'
  const task = { id: fileId, version: 1, values: { name: 'Follow up' } }
  const writes: unknown[] = []
  let saved = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('tasks/query')) {
      expect(JSON.parse(String(init.body))).toMatchObject(child ? { scope: 'subtree', id } : { scope: 'card', object, id })
      return Response.json({ items: saved ? [task] : [] })
    }
    if (url.endsWith('/records')) return Response.json({
      revision: 'r1', items: [{ object: 'Task', navigation: false, actions: ['read', 'create', 'relate', 'update'] }],
    })
    if (url.endsWith('Task/schema')) return Response.json({ ...schema, object: 'Task', fields: { name,
      parentTask: { ...name, type: 'relation', relation: 'one', targets: ['Task'],
        attributes: [{ key: 'parentTaskId', role: 'id', kind: 'uuid', sortable: false }] },
    } })
    if (url.endsWith('/Task/drafts')) return Response.json({ id: fileId, revision: 1, values: {} })
    const body = JSON.parse(String(init.body))
    writes.push(body)
    if (url.endsWith('/drafts/' + fileId)) return Response.json({ id: fileId, revision: 2, values: body.values })
    expect(url).toBe('/api/web/records/Task/drafts/' + fileId + '/save')
    saved = true
    return Response.json(task)
  })
  mount(<Activity {...props} schema={{ ...schema, object }} widget="tasks" row={{ id, object, values: {} }} canRelate />)
  const title = await screen.findByRole('textbox', { name: child ? 'Add subtask' : 'Add task' })
  await userEvent.click(title)
  await userEvent.keyboard('Follow up{Enter}')
  expect(await screen.findByRole('button', { name: 'Follow up' })).toBeVisible()
  expect(writes).toEqual([
    { revision: 1, values: { name: 'Follow up', ...(child && { parentTaskId: id }) } },
    { revision: 2, ...(!child && { taskContext: { object, id } }) },
  ])
})

it('reports focus for editable record fields only, clears it on blur and deduplicates viewers', async () => {
  const panel = createRef<HTMLDivElement>()
  const report = vi.fn()
  const discussion = { report, peers: [{ userId: parent }, { userId: parent, field: 'name' }], comments: 0, personal: 0 }
  const { unmount } = mount(<div ref={panel}>
    <Presence {...props} discussion={discussion} panel={panel} writable />
    <div data-placement="name"><input aria-label="Subject" /></div>
    <div data-placement="comments"><textarea aria-label="Discussion" /></div>
  </div>)
  expect(screen.getByRole('button', { name: 'Viewing this record · 1' })).toBeVisible()
  const subject = screen.getByLabelText('Subject')
  subject.focus()
  await waitFor(() => expect(report).toHaveBeenLastCalledWith('name'))
  screen.getByLabelText('Discussion').focus()
  await waitFor(() => expect(report).toHaveBeenLastCalledWith(''))
  subject.focus()
  await waitFor(() => expect(report).toHaveBeenLastCalledWith('name'))
  unmount()
  expect(report.mock.calls).toEqual([['name'], [''], ['name'], ['']])
})

it('shows the discussion without write controls when the feed is read-only', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ canComment: false, canAttach: false,
    items: [{ id: parent, version: 1, text: 'Visible', createdAt }] }))
  mount(<Activity {...props} widget="comments" />)
  expect(await screen.findByText('Visible')).toBeVisible()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: /Reply|Edit comment|Delete comment|Attach files/ })).toBeNull()
})

it('retains the edited draft on conflict and refreshes the formatted comment', async () => {
  const writes: object[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ canComment: true, canAttach: false,
      items: [{ id: parent, version: writes.length ? 2 : 1, text: writes.length ? 'Peer' : 'Mine',
        format: [{ from: 0, to: 4, bold: true }], createdAt, canEdit: true }] })
    expect(url).toBe(root + '/comments/' + parent)
    expect(init.method).toBe('PATCH')
    writes.push(JSON.parse(String(init.body)))
    return Response.json({}, { status: 409 })
  })
  mount(<Activity {...props} widget="comments" />)
  await userEvent.click(await screen.findByRole('button', { name: 'Edit comment' }))
  const dialog = within(screen.getByRole('dialog'))
  const field = dialog.getByRole('textbox')
  expect(field.querySelector('strong')).toHaveTextContent('Mine')
  if (!('editor' in field && field.editor instanceof Editor)) throw Error('Missing editor')
  const editor = field.editor
  act(() => { editor.commands.setContent('<strong>Revised</strong>') })
  await userEvent.click(dialog.getByRole('button', { name: 'Save' }))
  expect(writes).toEqual([{ version: 1, text: 'Revised', format: [{ from: 0, to: 7, bold: true }] }])
  expect(await dialog.findByRole('alert')).toHaveTextContent('changed')
  expect(field).toHaveTextContent('Revised')
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
  const article = await screen.findByRole('article')
  await waitFor(() => expect(article.querySelector('[role=document] strong')).toHaveTextContent('Peer'))
  expect(article).toHaveTextContent('Edited')
})

it('rechecks the initial discussion read when a comment arrives on the open task', async () => {
  const discussion = { report: vi.fn(), peers: [], comments: 1, personal: 0 }
  const task = { ...props, schema: { ...schema, object: 'Task' } }
  const stale = new Promise<Response>(() => {})
  vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(stale).mockResolvedValueOnce(Response.json({
    canComment: true, canAttach: false, items: [{ id: parent, version: 1, text: 'Approved', createdAt }],
  })))
  mount(<>
    <Activity {...task} widget="comments" />
    <Presence {...task} discussion={discussion} panel={createRef<HTMLDivElement>()} writable />
  </>)
  expect(await screen.findByText('Approved')).toBeVisible()
})

it('distinguishes restricted history from unlinking and opens visible targets', async () => {
  const buyer = { ...name, type: 'relation', relation: 'one', targets: ['Album'], settings: { label: 'Buyer' },
    attributes: [{ key: 'buyerId', role: 'id', kind: 'uuid', sortable: false }] }
  const onOpen = vi.fn()
  vi.stubGlobal('fetch', async () => Response.json({ items: [{
    eventId: 1, at: createdAt, action: 'update', before: {}, after: { buyerId: parent },
    relationChanges: { buyer: { removed: [], hiddenBefore: true, added: [{ object: 'Album', id: parent, name: 'Payment' }] } },
  }] }))
  mount(<Activity {...props} schema={{ ...schema, fields: { buyer } }} widget="history" onOpen={onOpen} />)
  await userEvent.click(await screen.findByRole('button', { name: 'Buyer' }))
  expect(screen.getByRole('listitem')).toHaveTextContent('Unavailable → Payment')
  const link = screen.getByRole('link', { name: 'Payment' })
  expect(link).toHaveAttribute('href', '/crm/Album/record/' + parent)
  expect(link).toHaveClass('crm-link')
  link.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
  expect(onOpen).not.toHaveBeenCalled()
  await userEvent.click(link)
  expect(onOpen).toHaveBeenCalledWith('Album', parent)
})

it('groups multi-link changes and distinguishes equal titles across target types', async () => {
  const peers = { ...name, type: 'relation_many', relation: 'parents', multiple: true, settings: { label: 'Peers' } }
  vi.stubGlobal('fetch', async () => Response.json({ items: [{
    eventId: 1, at: createdAt, action: 'update', before: {}, after: {},
    relationChanges: { peers: { removed: [{ object: 'Album', id: parent, name: 'April' }],
      added: [{ object: 'Task', id: parent, name: 'April' }] } },
  }] }))
  mount(<Activity {...props} schema={{ ...schema, fields: { peers } }} widget="history" />)
  await userEvent.click(await screen.findByRole('button', { name: 'Peers' }))
  expect(screen.getByRole('listitem')).toHaveTextContent(/Added.*April.*Task.*Removed.*April.*Album/)
})
