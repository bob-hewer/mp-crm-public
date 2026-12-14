import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Activity } from './Activity'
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
      return Response.json({ items: [{ id: parent, text: 'Original', createdAt }] })
    }
    expect(url).toBe(root + '/comments')
    if (init.method === 'GET') return Response.json({
      items: [{ id: fileId, text: 'Newest', createdAt, replyTo: parent }], nextCursor: 'earlier+/',
    })
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    submitted.push(JSON.parse(String(init.body)))
    if (submitted.length === 1) throw new Error('lost response')
    return Response.json(submitted[0], { status: 201 })
  })
  const { container } = mount(<Activity {...props} widget="comments" focusComments={parent} />)
  const article = (await screen.findByText('Original')).closest('article')
  await waitFor(() => expect(article).toHaveFocus())
  await userEvent.click(screen.getAllByRole('button', { name: 'Reply' })[1])
  const text = screen.getByPlaceholderText('Add a comment')
  expect(text).toHaveFocus()
  const file = new File(['hello'], 'test.txt')
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type=file]')!, file)
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(await screen.findByRole('alert')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  expect(uploads).toEqual([file])
  expect(submitted).toHaveLength(2)
  expect(submitted[1]).toEqual(submitted[0])
  expect(submitted[0]).toEqual({ id: expect.any(String), text: '', replyTo: parent, attachments: [fileId] })
})

it('counts UTF-8 bytes and requires a successful reload after a conflicting comment', async () => {
  const attempts: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ items: [] })
    attempts.push(JSON.parse(String(init.body)).id)
    return Response.json({}, { status: attempts.length === 1 ? 409 : 201 })
  })
  mount(<Activity {...props} widget="comments" />)
  const text = await screen.findByPlaceholderText('Add a comment')
  const send = screen.getByRole('button', { name: 'Send' })
  fireEvent.change(text, { target: { value: 'я'.repeat(8193) } })
  expect(send).toBeDisabled()
  fireEvent.change(text, { target: { value: 'я'.repeat(8192) } })
  fireEvent.keyDown(text, { key: 'Enter', shiftKey: true })
  expect(attempts).toEqual([])
  fireEvent.keyDown(text, { key: 'Enter' })
  const reload = await screen.findByRole('button', { name: 'Refresh' })
  expect(send).toBeDisabled()
  await userEvent.click(reload)
  await waitFor(() => expect(send).toBeEnabled())
  await userEvent.click(send)
  await waitFor(() => expect(text).toHaveValue(''))
  expect(new Set(attempts).size).toBe(2)
})

it('preserves the field filter when paging the projected history', async () => {
  const paths: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    paths.push(url)
    return Response.json({ items: [{
      eventId: 3, at: createdAt, action: 'update', before: { name: 'Monday' }, after: { name: 'Tuesday' },
    }], nextBefore: 3 })
  })
  mount(<Activity {...props} widget="history" />)
  expect(await screen.findByText('Subject · Monday → Tuesday')).toBeVisible()
  await userEvent.click(screen.getByText('Filter'))
  await userEvent.click(screen.getByRole('combobox', { name: 'Field' }))
  await userEvent.click(await screen.findByRole('option', { name: 'Subject' }))
  await userEvent.click(await screen.findByRole('button', { name: 'More' }))
  await waitFor(() => expect(paths).toContain(root + '/history?field=name&before=3'))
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
  await userEvent.click(await screen.findByRole('button', { name: 'Comments' }))
  expect(await screen.findByRole('link', { name: 'invoice.csv' })).toHaveAttribute('href', '/api/web/attachments/' + fileId)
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
