import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ClientUpdate } from './ClientUpdate'
import { createI18n } from './i18n'

const revision = document.createElement('meta')
revision.name = 'mp-crm-revision'
revision.content = 'first'

function mount() {
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <ClientUpdate dark={false} />
  </QueryClientProvider></I18nProvider>)
}

afterEach(() => {
  revision.remove()
  vi.unstubAllGlobals()
})

it('does not contact the server outside a stamped document', () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  mount()
  window.dispatchEvent(new Event('focus'))
  expect(request).not.toHaveBeenCalled()
})

it('recovers after a missing stamp, prompts on a new revision and stops looking after an update', async () => {
  document.head.append(revision)
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ revision: 'first', version: '1.0' }))
    .mockResolvedValueOnce(Response.json({ revision: 'second', version: '1.0' }))
  vi.stubGlobal('fetch', request)
  mount()
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  expect(request).toHaveBeenCalledWith('/client-revision.json', expect.objectContaining({ cache: 'no-store', credentials: 'omit' }))
  window.dispatchEvent(new Event('pageshow'))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  expect(screen.queryByRole('status')).toBeNull()
  window.dispatchEvent(new Event('focus'))
  expect(await screen.findByRole('status')).toHaveTextContent('New version available · 1.0')
  fireEvent.click(screen.getByRole('button', { name: 'Reload page' }))
  expect(await screen.findByRole('alertdialog')).toHaveTextContent('Unsaved changes may be lost.')
  fireEvent.click(screen.getByRole('button', { name: 'Later' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  window.dispatchEvent(new Event('focus'))
  expect(request).toHaveBeenCalledTimes(3)
})
