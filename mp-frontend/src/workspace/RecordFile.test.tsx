import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { RecordInput } from './RecordInput'

afterEach(() => vi.unstubAllGlobals())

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
})
