import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { SearchProvider, useTagSearch, ViewSearch } from './WorkspaceSearch'

function match(object: string, index: number) {
  const id = '439d64f1-2432-4453-a3ba-' + String(index).padStart(12, '0')
  return { object, row: { id, version: 1, values: { name: object + ' ' + index } } }
}

function Location() {
  return <p>{useLocation().pathname}</p>
}

const trigger = () => screen.getByRole('button', { name: 'Search' })

function TagTrigger() {
  const search = useTagSearch()
  return <button disabled={!search} onClick={() => search?.('design', 'Product Design')}>Product Design</button>
}

function workspace(response: (init: RequestInit) => Response | Promise<Response>, requestLeave?: (proceed: () => void) => void) {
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
      <SearchProvider dark={false} csrfToken="csrf" items={items} requestLeave={requestLeave}>
        <ViewSearch dark={false} csrfToken="csrf" current="Album" />
        <TagTrigger />
      </SearchProvider>
      <button>Outside</button>
      <Location />
    </MemoryRouter>
  </QueryClientProvider></I18nProvider>)
  return mock
}

async function mount(response: (init: RequestInit) => Response | Promise<Response>, requestLeave?: (proceed: () => void) => void) {
  const mock = workspace(response, requestLeave)
  expect(screen.queryByRole('combobox')).toBeNull()
  const outside = screen.getByRole('button', { name: 'Outside' })
  await userEvent.click(trigger())
  const box = await screen.findByRole('combobox', { name: 'Search' })
  expect(box).toHaveFocus()
  expect(box).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('listbox')).toBeNull()
  return { mock, box, outside, change: (value: string) => fireEvent.input(box, { target: { value } }) }
}
afterEach(() => vi.unstubAllGlobals())

it('pages exact tag matches across objects and keeps earlier results when a continuation fails', async () => {
  let retry = false
  const mock = workspace(init => {
    const request = JSON.parse(String(init.body))
    if (!request.cursor) return Response.json({ items: [match('Album', 1)], nextCursor: 'next' })
    if (!retry) return Response.json({ error: 'unavailable' }, { status: 503 })
    return Response.json({ items: [match('Album', 2), match('Artist', 3)] })
  })
  await userEvent.click(screen.getByRole('button', { name: 'Product Design' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Records tagged · Product Design' }))
  await userEvent.click(await dialog.findByRole('button', { name: 'Load more' }))
  const again = await dialog.findByRole('button', { name: 'Retry' })
  expect(dialog.getByRole('link', { name: 'Album 1' })).toBeVisible()
  retry = true
  await userEvent.click(again)
  const artist = await dialog.findByRole('link', { name: 'Artist 3' })
  expect(within(dialog.getByRole('table', { name: 'Albums' })).getAllByRole('link')).toHaveLength(2)
  expect(dialog.queryByRole('button', { name: 'Load more' })).toBeNull()
  const body = { tag: 'design', limit: 200, includeAvatar: false, includeCover: false }
  expect(mock.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    body, { ...body, cursor: 'next' }, { ...body, cursor: 'next' },
  ])
  await userEvent.click(artist)
  expect(await screen.findByText('/crm/Artist/record/' + match('Artist', 3).row.id)).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('cancels the tag lookup when dismissed and opens an empty result without changing the route', async () => {
  let pending = true
  const mock = workspace(() => pending ? new Promise<Response>(() => {}) : Response.json({ items: [] }))
  const tag = screen.getByRole('button', { name: 'Product Design' })
  await userEvent.click(tag)
  expect(await screen.findByText('Loading…')).toBeVisible()
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(mock.mock.calls[0][1].signal?.aborted).toBe(true))
  pending = false
  await userEvent.click(tag)
  expect(await screen.findByText('No matching records.')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.getByText('/')).toBeVisible()
})

it.each(['Albums', 'Other objects'])('previews only other objects and includes %s in all results without another search', async scope => {
  const items = ['Album', 'Artist'].flatMap(object => Array.from({ length: 6 }, (_, index) => match(object, index)))
  const { change, mock } = await mount(() => Response.json({ items }))
  change('x'.repeat(257))
  expect(await screen.findByText(/256 characters/)).toBeVisible()
  expect(mock).not.toHaveBeenCalled()
  change('  a ')
  const all = await screen.findByRole('option', { name: /All results.*12/ })
  expect(JSON.parse(String(mock.mock.calls[0][1].body))).toEqual({
    search: 'a', limit: 200, includeAvatar: false, includeCover: false,
  })
  const options = within(screen.getByRole('listbox')).getAllByRole('option')
  expect(options).toHaveLength(6)
  expect(options.slice(0, 5).every(option => option.textContent?.includes('Artist'))).toBe(true)
  expect(options.at(-1)).toBe(all)
  await userEvent.click(all)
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

it('opens a server result by keyboard in the view and cancels an obsolete query', async () => {
  const hit = match('Artist', 2)
  const leave = vi.fn<(proceed: () => void) => void>()
  const { mock, change, box } = await mount(init => JSON.parse(String(init.body)).search === 'old'
    ? new Promise<Response>(() => {}) : Response.json({ items: [hit] }), leave)
  change('old')
  await waitFor(() => expect(mock).toHaveBeenCalledOnce())
  const pending = screen.getByText('Loading…')
  expect(pending).toHaveAttribute('role', 'status')
  expect(pending.closest('.sr-only')).not.toBeNull()
  await userEvent.keyboard('{Control>}a{/Control}artist')
  const option = await screen.findByRole('option', { name: /Artist 2.*Artists/ })
  await waitFor(() => expect(option).toHaveAttribute('data-highlighted'))
  expect(mock.mock.calls[0][1].signal?.aborted).toBe(true)
  expect(box).toHaveFocus()
  await userEvent.keyboard('{Enter}')
  expect(leave).toHaveBeenCalledOnce()
  expect(screen.getByText('/')).toBeVisible()
  act(() => leave.mock.calls[0][0]())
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
  expect(screen.getAllByRole('option')).toHaveLength(1)
  expect(screen.getByRole('option', { name: /All results.*200/ })).toBeVisible()
  change('s')
  expect(screen.queryByRole('option')).toBeNull()
})

it('keeps a search query on blur, restores focus after all results and collapses an empty search', async () => {
  const { change, box, mock, outside } = await mount(() => Response.json({ items: [match('Album', 1)] }))
  change('   ')
  await userEvent.keyboard('{ArrowDown}')
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(mock).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(box).toHaveFocus()
  expect(box).toHaveValue('')
  expect(screen.queryByRole('listbox')).toBeNull()
  change('Album')
  await screen.findByRole('option', { name: /All results.*1/ })
  await userEvent.click(outside)
  expect(outside).toHaveFocus()
  expect(box).toHaveValue('Album')
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  await userEvent.click(box)
  await userEvent.click(await screen.findByRole('option', { name: /All results/ }))
  const dialog = within(await screen.findByRole('dialog'))
  await userEvent.click(dialog.getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(trigger()).toHaveFocus())
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(mock).toHaveBeenCalledOnce()

  await userEvent.keyboard('{Enter}')
  const empty = screen.getByRole('combobox', { name: 'Search' })
  expect(empty).toHaveValue('')
  expect(empty).toHaveFocus()
  expect(screen.queryByRole('listbox')).toBeNull()
  await userEvent.click(outside)
  expect(outside).toHaveFocus()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(trigger()).toBeVisible()
})

it('keeps text when Escape dismisses the suggestions and restores keyboard focus when empty', async () => {
  const { change, box } = await mount(() => Response.json({ items: [] }))
  change('Album')
  await screen.findByText('No matches')
  expect(screen.getByRole('button', { name: 'Clear search' })).toBeEnabled()
  await userEvent.keyboard('{Escape}')
  expect(box).toHaveValue('Album')
  expect(box).toHaveFocus()
  expect(box).toHaveAttribute('aria-expanded', 'false')
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  await userEvent.keyboard('{ArrowDown}')
  expect(await screen.findByRole('listbox')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(box).toHaveValue('')
  expect(box).toHaveFocus()
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  await userEvent.keyboard('{Escape}')
  expect(trigger()).toHaveFocus()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(box).toBeInTheDocument()
  expect(box.closest('[role="group"]')).toHaveAttribute('inert')
})
