import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { WorkspaceSearch } from './WorkspaceSearch'

function match(object: string, index: number) {
  const id = '439d64f1-2432-4453-a3ba-' + String(index).padStart(12, '0')
  return { object, row: { id, version: 1, values: { name: object + ' ' + index } } }
}

function Location() {
  return <p>{useLocation().pathname}</p>
}

async function mount(response: (init: RequestInit) => Response | Promise<Response>, compact = false) {
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('/api/web/search')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    return response(init)
  })
  vi.stubGlobal('fetch', mock)
  const items = ['Album', 'Artist'].map(object => ({ object, label: object + 's', navigation: true, actions: ['read'] }))
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <MemoryRouter>
      <WorkspaceSearch dark={false} csrfToken="csrf" compact={compact} items={items} current="Album" />
      <Location />
    </MemoryRouter>
  </QueryClientProvider></I18nProvider>)
  if (compact) await userEvent.click(screen.getByRole('combobox', { name: 'Search' }))
  const box = await screen.findByLabelText('Search', { selector: 'input' })
  if (!compact) await userEvent.click(box)
  return { mock, box, change: (value: string) => fireEvent.input(box, { target: { value } }) }
}
afterEach(() => vi.unstubAllGlobals())

it.each(['Albums', 'Other objects'])('previews five matches per group and shows all of %s without another search', async scope => {
  const items = ['Album', 'Artist'].flatMap(object => Array.from({ length: 6 }, (_, index) => match(object, index)))
  const { change, mock } = await mount(() => Response.json({ items }))
  change('   ')
  expect(await screen.findByText('Enter part of a record title.')).toBeVisible()
  change('x'.repeat(257))
  expect(await screen.findByText(/256 characters/)).toBeVisible()
  expect(mock).not.toHaveBeenCalled()
  change('  a ')
  const group = await screen.findByRole('group', { name: scope })
  expect(JSON.parse(String(mock.mock.calls[0][1].body))).toEqual({
    search: 'a', limit: 200, includeAvatar: false, includeCover: false,
  })
  const groups = within(screen.getByRole('listbox')).getAllByRole('group')
  expect(groups.map(node => within(node).getAllByRole('option').length)).toEqual([6, 6])
  await userEvent.click(within(group).getByRole('option', { name: /All results.*6/ }))
  const dialog = within(await screen.findByRole('dialog'))
  const object = scope === 'Albums' ? 'Album' : 'Artist'
  const table = dialog.getByRole('table', { name: object + 's' })
  expect(within(table).getAllByRole('link')).toHaveLength(6)
  const target = '/crm/' + object + '/record/' + match(object, 5).row.id
  const link = dialog.getByRole('link', { name: object + ' 5' })
  expect(link).toHaveAttribute('href', target)
  await userEvent.click(link)
  expect(await screen.findByText(target)).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(mock).toHaveBeenCalledOnce()
})

it('opens a server result by keyboard in the compact menu and cancels an obsolete query', async () => {
  const hit = match('Artist', 2)
  const { mock, change, box } = await mount(init => JSON.parse(String(init.body)).search === 'old'
    ? new Promise<Response>(() => {}) : Response.json({ items: [hit] }), true)
  change('old')
  await waitFor(() => expect(mock).toHaveBeenCalledOnce())
  await userEvent.keyboard('{Control>}a{/Control}artist')
  const option = await screen.findByRole('option', { name: /Artist 2.*Artists/ })
  await waitFor(() => expect(option).toHaveAttribute('data-highlighted'))
  expect(mock.mock.calls[0][1].signal?.aborted).toBe(true)
  expect(box).toHaveFocus()
  await userEvent.keyboard('{Enter}')
  expect(await screen.findByText('/crm/Artist/record/' + hit.row.id)).toBeVisible()
})

it('retries a failed query, explains the server cap and clears matches immediately on edit', async () => {
  let failed = true
  const { change } = await mount(() => failed
    ? Response.json({ error: 'unavailable' }, { status: 503 })
    : Response.json({ items: Array.from({ length: 200 }, (_, index) => match('Album', index)) }))
  change('album')
  const retry = await screen.findByRole('button', { name: 'Retry' })
  failed = false
  await userEvent.click(retry)
  expect(await screen.findByText(/first 200 results/)).toBeVisible()
  expect(screen.getAllByRole('option')).toHaveLength(6)
  change('s')
  expect(screen.queryByRole('option')).toBeNull()
})

it('restores focus without opening an empty popup after viewing all matches', async () => {
  const { change, box, mock } = await mount(() => Response.json({ items: [match('Album', 1)] }))
  change('Album')
  await userEvent.click(await screen.findByRole('option', { name: /All results/ }))
  const dialog = within(await screen.findByRole('dialog'))
  await userEvent.click(dialog.getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(box).toHaveFocus())
  expect(box).toHaveValue('')
  expect(box).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(mock).toHaveBeenCalledOnce()
  await userEvent.click(box)
  expect(await screen.findByText('Enter part of a record title.')).toBeVisible()
})

it('keeps the compact trigger keyboard accessible after moving the input into the popup', async () => {
  const client = new QueryClient()
  const view = (compact: boolean) => <I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <MemoryRouter><WorkspaceSearch dark={false} csrfToken="csrf" compact={compact} items={[]} /></MemoryRouter>
  </QueryClientProvider></I18nProvider>
  const { rerender } = render(view(false))
  expect(screen.getByRole('combobox', { name: 'Search' }).tagName).toBe('INPUT')
  rerender(view(true))
  const trigger = screen.getByRole('combobox', { name: 'Search' })
  expect(trigger).toHaveAttribute('tabindex', '0')
  await userEvent.click(trigger)
  expect(await screen.findByLabelText('Search', { selector: 'input' })).toHaveFocus()
})
