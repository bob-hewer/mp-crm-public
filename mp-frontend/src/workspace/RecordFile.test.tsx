import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { RecordInput } from './RecordInput'

afterEach(() => vi.unstubAllGlobals())

it('stages a related node upload for a new record without claiming the root draft or a saved UUID', async () => {
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const file = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const upload = vi.fn(async (_url: string, _init: RequestInit) => {
    await pending
    return Response.json({ id: file, name: 'child.txt' })
  })
  vi.stubGlobal('fetch', upload)
  const onChange = vi.fn()
  const { container } = render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <RecordInput row={{ id, object: 'Entry', values: {} }} mode="createMember" csrfToken="test" name="files" dark={false}
      field={{ type: 'attachments', create: true, update: false, multiple: false,
        attributes: [{ key: 'files', role: 'value', kind: 'attachments', sortable: false }] }} onChange={onChange} />
  </QueryClientProvider></I18nProvider>)
  const bytes = new File(['bytes'], 'child.txt')
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [bytes] } })
  const status = await screen.findByText('Uploading file…')
  expect(status).toHaveClass('sr-only')
  expect(container.querySelector('input[type=file]')).toBeDisabled()
  finish()
  await waitFor(() => expect(onChange).toHaveBeenCalledWith({ files: [file] }))
  const [url, init] = upload.mock.calls[0]
  expect(Object.fromEntries(new URL(url, location.origin).searchParams)).toEqual({ object: 'Entry', field: 'files', name: 'child.txt' })
  expect(init.body).toBe(bytes)
})

it('stages the original bytes against the draft and keeps the complete image receipt', async () => {
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const value = { id, image: { width: 23, height: 45 } }
  const upload = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ id, name: 'first photo.png', value }))
  vi.stubGlobal('fetch', upload)
  const onChange = vi.fn()
  const { container } = render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <RecordInput row={{ id, object: 'Order', values: {} }} mode="create" csrfToken="test" name="picture" dark={false}
      field={{ type: 'image', create: true, update: true, multiple: false,
        attributes: [{ key: 'picture', role: 'value', kind: 'image', sortable: false }] }} onChange={onChange} />
  </QueryClientProvider></I18nProvider>)
  const file = new File(['bytes'], 'first photo.png')
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } })
  await waitFor(() => expect(onChange).toHaveBeenCalledWith({ picture: value }))
  const [url, init] = upload.mock.calls[0]
  expect(new URL(url, location.origin).searchParams.get('draftId')).toBe(id)
  expect(init.body).toBe(file)
  expect(init.headers).toMatchObject({ 'Content-Type': 'application/octet-stream' })
  const link = screen.getByLabelText('Download first photo.png')
  expect(link).toHaveAttribute('href', '/api/web/attachments/' + id)
  expect(link).toHaveAttribute('download', 'first photo.png')
  await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({ picture: null }))
  expect(upload).toHaveBeenCalledTimes(1)
})

it('allows authorized downloads without editing and omits the link and file ID after a denied lookup', async () => {
  const allowed = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const denied = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  vi.stubGlobal('fetch', async (url: string) => url === '/api/web/attachments/' + allowed + '/info'
    ? Response.json({ id: allowed, name: 'invoice.csv' }) : Response.json({}, { status: 403 }))
  const { container } = render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <RecordInput row={{ id: 'ce9100b6-47f4-4d37-b6ee-000000000001', object: 'Order', values: { files: [allowed, denied] } }}
      mode="saved" csrfToken="test" name="files" dark={false}
      field={{ type: 'attachments', create: true, update: false, multiple: false,
        attributes: [{ key: 'files', role: 'value', kind: 'attachments', sortable: false }] }} />
  </QueryClientProvider></I18nProvider>)
  expect(container.querySelector('a')).toBeNull()
  for (const status of screen.getAllByText('Loading…')) {
    expect(status).toHaveAttribute('role', 'status')
    expect(status).toHaveClass('sr-only')
  }
  const link = await screen.findByLabelText('Download invoice.csv')
  expect(link).toHaveAttribute('href', '/api/web/attachments/' + allowed)
  expect(link).toHaveAttribute('download', 'invoice.csv')
  expect(await screen.findByText(/Access denied/)).toBeVisible()
  expect(container).not.toHaveTextContent(denied)
  expect(container.querySelectorAll('a')).toHaveLength(1)
  expect(container.querySelector('input[type=file]')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  link.focus()
  expect(link.closest('[data-field-type=attachments]')).toHaveAttribute('data-field-mode', 'view')
})

it('rejects a multi-file drop before sending bytes and replaces the previous single attachment after a valid drop', async () => {
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const previous = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  const next = 'ce9100b6-47f4-4d37-b6ee-000000000004'
  const upload = vi.fn(async () => Response.json({ id: next, name: 'new.txt' }))
  vi.stubGlobal('fetch', (url: string) => url.endsWith('/info') ? Response.json({ id: previous, name: 'old.txt' }) : upload())
  const onChange = vi.fn()
  const { container } = render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <RecordInput row={{ id, object: 'Entry', values: { files: [previous] } }} mode="createMember" csrfToken="test" name="files" dark={false}
      field={{ type: 'attachments', settings: { maxItems: 1 }, create: true, update: true, multiple: true,
        attributes: [{ key: 'files', role: 'value', kind: 'uuid', sortable: false }] }} onChange={onChange} />
  </QueryClientProvider></I18nProvider>)
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!
  expect(input.multiple).toBe(false)
  const bytes = new File(['bytes'], 'new.txt')
  fireEvent.drop(input, { dataTransfer: { files: [bytes, bytes], types: ['Files'] } })
  expect(screen.getByRole('alert')).toHaveTextContent('one file')
  expect(upload).not.toHaveBeenCalled()
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.drop(input, { dataTransfer: { files: [bytes], types: ['Files'] } })
  await waitFor(() => expect(onChange).toHaveBeenCalledWith({ files: [next] }))
  expect(upload).toHaveBeenCalledTimes(1)
})

it('counts existing attachments against the limit and appends only an accepted batch', async () => {
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const previous = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  const next = 'ce9100b6-47f4-4d37-b6ee-000000000004'
  const upload = vi.fn(async () => Response.json({ id: next, name: 'new.txt' }))
  vi.stubGlobal('fetch', (url: string) => url.endsWith('/info') ? Response.json({ id: previous, name: 'old.txt' }) : upload())
  const onChange = vi.fn()
  const { container } = render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <RecordInput row={{ id, object: 'Entry', values: { files: [previous] } }} mode="createMember" csrfToken="test" name="files" dark={false}
      field={{ type: 'attachments', settings: { maxItems: 2 }, create: true, update: true, multiple: true,
        attributes: [{ key: 'files', role: 'value', kind: 'uuid', sortable: false }] }} onChange={onChange} />
  </QueryClientProvider></I18nProvider>)
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!
  expect(input.multiple).toBe(true)
  const file = new File(['bytes'], 'new.txt')
  fireEvent.change(input, { target: { files: [file, file] } })
  expect(screen.getByRole('alert')).toHaveTextContent('2')
  fireEvent.drop(input, { dataTransfer: { files: [file, file] } })
  expect(screen.getByRole('alert')).toHaveTextContent('2')
  expect(upload).not.toHaveBeenCalled()
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.drop(input, { dataTransfer: { files: [file] } })
  await waitFor(() => expect(onChange).toHaveBeenCalledWith({ files: [previous, next] }))
  expect(upload).toHaveBeenCalledTimes(1)
})
