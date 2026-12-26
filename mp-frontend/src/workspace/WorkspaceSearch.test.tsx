import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { PreferencesContext, resolvePreferences, type PhoneDefaults } from './preferences'
import { settingsNavigation } from './settings-navigation'
import { TagSearchContext, useTagSearch, useWorkspaceSearch } from './WorkspaceSearch'

function match(object: string, index: number) {
  const id = '439d64f1-2432-4453-a3ba-' + String(index).padStart(12, '0')
  return { object, row: { id, version: 1, values: { name: object + ' ' + index } } }
}

function Location() {
  const navigate = useNavigate()
  return <><p>{useLocation().pathname}</p><button onClick={() => void navigate(-1)}>Back</button></>
}

const trigger = () => screen.getByRole('button', { name: 'Global search' })

function TagTrigger() {
  const search = useTagSearch()
  return <button disabled={!search} onClick={() => search?.('design', 'Product Design')}>Product Design</button>
}

function workspace(response: (init: RequestInit) => Response | Promise<Response>, requestLeave?: (proceed: () => void) => void,
  openSetting?: (path?: string) => void, defaultCountry?: PhoneDefaults['defaultCountry']) {
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('/api/web/search')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    return response(init)
  })
  vi.stubGlobal('fetch', mock)
  const items = ['Album', 'Artist', 'Task', 'TaskList', 'TaskBoard'].map(object => ({
    object, label: object + 's', navigation: !object.startsWith('Task'), serviceOnly: object.startsWith('Task'),
    actions: object === 'TaskBoard' ? [] : ['read'],
  }))
  const labels = createI18n(['en'])
  const settings = openSetting ? {
    groups: settingsNavigation({ admin: true, allowed: () => true, items }, key => labels._(key)).groups,
    defaults: true, email: true, open: openSetting,
  } : undefined
  function Host() {
    const [aclRevision, refresh] = useState(1)
    const { search, searchTag, dialog, results } = useWorkspaceSearch({ dark: false, csrfToken: 'csrf', items, requestLeave, settings, aclRevision })
    return <TagSearchContext value={searchTag}>
      <button onClick={search.open}>{search.label}</button>
      <TagTrigger />
      <button onClick={() => refresh(2)}>Refresh permissions</button>
      {dialog}
      {results}
    </TagSearchContext>
  }
  const client = new QueryClient()
  render(<I18nProvider i18n={labels}><QueryClientProvider client={client}>
    <MemoryRouter>
      <PreferencesContext value={{ ...resolvePreferences(), defaultCountry }}><Host /></PreferencesContext>
      <Location />
    </MemoryRouter>
  </QueryClientProvider></I18nProvider>)
  return Object.assign(mock, { client })
}

async function mount(response: (init: RequestInit) => Response | Promise<Response>, requestLeave?: (proceed: () => void) => void) {
  const mock = workspace(response, requestLeave)
  expect(screen.queryByRole('combobox')).toBeNull()
  await userEvent.click(trigger())
  const box = await screen.findByRole('combobox', { name: 'Search' })
  await waitFor(() => expect(box).toHaveFocus())
  expect(box).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('listbox')).toBeNull()
  return { mock, box, change: (value: string) => fireEvent.input(box, { target: { value } }) }
}
afterEach(() => vi.unstubAllGlobals())

it('opens an exact tag on the results page after the card can be left, with retry and separate task results', async () => {
  const leave = vi.fn<(proceed: () => void) => void>()
  let retry = false
  const mock = workspace(() => {
    if (!retry) return Response.json({ error: 'unavailable' }, { status: 503 })
    return Response.json({ items: [match('Album', 1), match('Task', 2)], totals: { records: 1, tasks: 1 } })
  }, leave, vi.fn())
  await userEvent.click(screen.getByRole('button', { name: 'Product Design' }))
  expect(leave).toHaveBeenCalledOnce()
  expect(mock).not.toHaveBeenCalled()
  act(() => leave.mock.calls[0][0]())
  expect(await screen.findByText('/crm/search')).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('heading', { name: 'Search by tag · Product Design' })).toBeVisible()
  const again = await screen.findByRole('button', { name: 'Retry' })
  retry = true
  await userEvent.click(again)
  expect(await screen.findByRole('link', { name: 'Album 1' })).toBeVisible()
  await userEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
  expect(await screen.findByRole('link', { name: 'Task 2' })).toBeVisible()
  expect(screen.queryByRole('combobox', { name: 'Object' })).toBeNull()
  const body = { tag: 'design', group: 'snapshot', includeAvatar: false, includeCover: false }
  expect(mock.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    body, body,
  ])
})

it('allows a readable service object in the exact tag filter and keeps tasks in their own tab', async () => {
  const mock = workspace(() => Response.json({
    items: [match('TaskList', 1)], totals: { records: 1, tasks: 0 },
  }))
  await userEvent.click(screen.getByRole('button', { name: 'Product Design' }))
  await screen.findByRole('link', { name: 'TaskList 1' })
  await userEvent.click(screen.getByRole('combobox', { name: 'Object' }))
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['All objects', 'Albums', 'Artists', 'TaskLists'])
  await userEvent.click(screen.getByRole('option', { name: 'TaskLists' }))
  expect(screen.getByRole('link', { name: 'TaskList 1' })).toBeVisible()
  await userEvent.click(screen.getByRole('combobox', { name: 'Object' }))
  await userEvent.click(screen.getByRole('option', { name: 'Artists' }))
  expect(await screen.findByText('No matches')).toBeVisible()
  expect(screen.getByRole('tab', { name: 'Records' })).toHaveTextContent('Records1')
  expect(mock).toHaveBeenCalledOnce()
})

it('cancels the pending tag lookup on Back and distinguishes an empty table from an error', async () => {
  let pending = true
  const mock = workspace(() => pending ? new Promise<Response>(() => {}) : Response.json({ items: [], totals: { records: 0, tasks: 0 } }))
  const tag = screen.getByRole('button', { name: 'Product Design' })
  await userEvent.click(tag)
  expect(await screen.findByText('Loading…')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Back' }))
  await waitFor(() => expect(mock.mock.calls[0][1].signal?.aborted).toBe(true))
  pending = false
  await userEvent.click(tag)
  expect(await screen.findByText('No matches')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(screen.getByText('/')).toBeVisible()
})

it('previews ten matches and opens a single table with the full authorized count', async () => {
  const items = ['Album', 'Artist'].flatMap(object => Array.from({ length: 6 }, (_, index) => match(object, index)))
  const { change, mock } = await mount(init => {
    const body = JSON.parse(String(init.body))
    return Response.json({ items: items.slice(0, body.limit), totals: { records: 12, tasks: 0 } })
  })
  change('x'.repeat(257))
  expect(await screen.findByText(/256 characters/)).toBeVisible()
  expect(mock).not.toHaveBeenCalled()
  change('  a ')
  const all = await screen.findByRole('option', { name: /Show all.*12/ })
  expect(JSON.parse(String(mock.mock.calls[0][1].body))).toEqual({
    search: 'a', group: 'all', limit: 10, includeAvatar: false, includeCover: false,
  })
  const options = within(screen.getByRole('listbox')).getAllByRole('option')
  expect(options).toHaveLength(11)
  expect(options.slice(0, 6).every(option => option.textContent?.includes('Album'))).toBe(true)
  expect(options.slice(6, 10).every(option => option.textContent?.includes('Artist'))).toBe(true)
  expect(options.at(-1)).toBe(all)
  await userEvent.click(all)
  const table = within(await screen.findByRole('table', { name: 'Records' }))
  expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('aria-label'))).toEqual(['Records', 'Tasks', 'Settings'])
  expect(table.getAllByRole('columnheader').map(header => header.textContent)).toEqual(['Name', 'Object', 'Date modified'])
  expect(table.getAllByRole('link')).toHaveLength(12)
  const target = '/crm/Artist/record/' + match('Artist', 5).row.id
  const link = table.getByRole('link', { name: 'Artist 5' })
  expect(link).toHaveAttribute('href', target)
  await userEvent.click(link)
  expect(await screen.findByText(target)).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(mock).toHaveBeenCalledTimes(2)
})

it.each([
  ['delivery', 12, 10, 0],
  ['kanban width', 12, 9, 1],
  ['time zone', 12, 8, 2],
  ['e', 12, 8, 2],
  ['e', 1, 1, 9],
  ['e', 0, 0, 10],
] as const)('shares ten suggestions for %s and %i records including tasks', async (term, count, recordCount, settingCount) => {
  const items = Array.from({ length: count }, (_, index) => {
    const hit = match(term === 'delivery' || index >= 3 ? 'Task' : 'Album', index)
    hit.row.values.name += ' ' + term
    return hit
  })
  workspace(() => Response.json({ items }), undefined, vi.fn())
  await userEvent.click(trigger())
  await userEvent.type(await screen.findByRole('combobox'), term)
  await screen.findByRole('option', { name: /Show all/ })
  const group = screen.queryByRole('group', { name: 'Settings' })
  if (settingCount) expect(within(group!).getAllByRole('option')).toHaveLength(settingCount)
  else expect(group).toBeNull()
  expect(screen.getAllByRole('option')).toHaveLength(11)
  expect(screen.queryAllByRole('option', { name: /^(Album|Task) \d/ })).toHaveLength(recordCount)
})

it('waits for permission to leave and submits the original text on Enter before suggestions arrive', async () => {
  const leave = vi.fn<(proceed: () => void) => void>()
  const { change, mock } = await mount(() => Response.json({
    items: [match('Album', 1), match('Artist', 2)], totals: { records: 2, tasks: 0 },
  }), leave)
  change('  a ')
  await userEvent.keyboard('{Enter}')
  expect(leave).toHaveBeenCalledOnce()
  expect(screen.getByText('/')).toBeVisible()
  expect(mock).not.toHaveBeenCalled()
  act(() => leave.mock.calls[0][0]())
  expect(await screen.findByText('/crm/search')).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  const table = within(await screen.findByRole('table', { name: 'Records' }))
  expect(await table.findByRole('link', { name: 'Album 1' })).toBeVisible()
  expect(table.getByRole('link', { name: 'Artist 2' })).toBeVisible()
  expect(mock).toHaveBeenCalledOnce()
  expect(JSON.parse(String(mock.mock.calls[0][1].body))).toMatchObject({ search: 'a', group: 'snapshot' })
})

it('rejects a table response missing the authorized count and retries the same snapshot', async () => {
  let failed = true
  const { change, box } = await mount(() => Response.json(failed
    ? { items: [match('Album', 1)] }
    : { items: [match('Task', 1)], totals: { records: 0, tasks: 1 } }))
  change('Album')
  await userEvent.type(box, '{Enter}')
  const retry = await screen.findByRole('button', { name: 'Retry' })
  expect(screen.queryByRole('table')).toBeNull()
  failed = false
  await userEvent.click(retry)
  expect(await screen.findByText('No matches')).toBeVisible()
  expect(screen.getByRole('tab', { name: 'Tasks' })).toHaveTextContent('Tasks1')
})

it('discards the previous rows and total as soon as the permissions change', async () => {
  let granted = true
  const { change, box, mock } = await mount(() => Response.json({
    items: granted ? [match('Album', 1)] : [], totals: { records: granted ? 1 : 0, tasks: 0 },
  }))
  change('Album')
  await userEvent.type(box, '{Enter}')
  expect(await screen.findByRole('link', { name: 'Album 1' })).toBeVisible()
  granted = false
  await userEvent.click(screen.getByRole('button', { name: 'Refresh permissions' }))
  expect(await screen.findByText('No matches')).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Album 1' })).toBeNull()
  expect(screen.getByRole('navigation', { name: 'Record pages' })).toHaveTextContent('Total records 0')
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
  expect(option).not.toHaveAttribute('data-highlighted')
  expect(box).not.toHaveAttribute('aria-activedescendant')
  await userEvent.keyboard('{ArrowDown}')
  await waitFor(() => expect(option).toHaveAttribute('data-highlighted'))
  expect(mock.mock.calls[0][1].signal?.aborted).toBe(true)
  expect(box).toHaveFocus()
  await userEvent.keyboard('{Enter}')
  expect(leave).toHaveBeenCalledOnce()
  expect(screen.getByText('/')).toBeVisible()
  act(() => leave.mock.calls[0][0]())
  expect(await screen.findByText('/crm/Artist/record/' + hit.row.id)).toBeVisible()
})

it('keeps the current keyboard choice when the previous title request finishes late', async () => {
  let finish!: (response: Response) => void
  const previous = new Promise<Response>(resolve => { finish = resolve })
  const { box, change, mock } = await mount(init => JSON.parse(String(init.body)).search === 'old'
    ? previous : Response.json({ items: [match('Artist', 2), match('Artist', 3)] }))
  change('old')
  await waitFor(() => expect(mock).toHaveBeenCalledOnce())
  change('artist')
  const current = await screen.findByRole('option', { name: /Artist 2/ })
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}')
  expect(current).toHaveAttribute('data-highlighted')
  await act(async () => finish(Response.json({ items: [match('Album', 1)] })))
  expect(box).toHaveValue('artist')
  expect(current).toHaveAttribute('data-highlighted')
  expect(screen.queryByRole('option', { name: /Album 1/ })).toBeNull()
  await userEvent.keyboard('{Enter}')
  expect(await screen.findByText('/crm/Artist/record/' + match('Artist', 2).row.id)).toBeVisible()
})

it('never changes a selected setting into a record when the server responds', async () => {
  let finish!: (response: Response) => void
  const response = new Promise<Response>(resolve => { finish = resolve })
  const open = vi.fn()
  workspace(() => response, undefined, open)
  await userEvent.click(trigger())
  await userEvent.type(await screen.findByRole('combobox'), 'time zone')
  const setting = await screen.findByRole('option', { name: /Time zone.*Personal settings/ })
  await userEvent.keyboard('{ArrowDown}')
  expect(setting).toHaveAttribute('data-highlighted')
  const hit = match('Artist', 1)
  hit.row.values.name = 'Artist 1 time zone'
  await act(async () => finish(Response.json({ items: [hit] })))
  const record = await screen.findByRole('option', { name: /Artist 1/ })
  expect(record).not.toHaveAttribute('data-highlighted')
  expect(setting).toHaveAttribute('data-highlighted')
  await userEvent.keyboard('{Enter}')
  expect(open).toHaveBeenCalledWith('/preferences#setting-timeZone')
  expect(screen.getByText('/')).toBeVisible()
})

it('retries a failed query, shows the exact total and clears matches immediately on edit', async () => {
  let failed = true
  const { change } = await mount(() => failed
    ? Response.json({ error: 'unavailable' }, { status: 503 })
    : Response.json({ items: Array.from({ length: 10 }, (_, index) => match('Album', index)), totals: { records: 233, tasks: 2 } }))
  change('album')
  const retry = await screen.findByRole('button', { name: 'Retry' })
  failed = false
  await userEvent.click(retry)
  expect(await screen.findByRole('option', { name: /Show all.*235/ })).toBeVisible()
  expect(screen.getAllByRole('option')).toHaveLength(11)
  change('s')
  expect(screen.queryByRole('option')).toBeNull()
})

it('keeps a search query on blur, restores focus after all results and collapses an empty search', async () => {
  const { change, box, mock } = await mount(() => Response.json({ items: [match('Album', 1)], totals: { records: 1, tasks: 0 } }))
  change('   ')
  await userEvent.keyboard('{ArrowDown}')
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(mock).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(box).toHaveFocus()
  expect(box).toHaveValue('')
  expect(screen.queryByRole('listbox')).toBeNull()
  change('Album')
  await screen.findByRole('option', { name: /Show all.*1/ })
  await userEvent.tab()
  expect(box).not.toHaveFocus()
  expect(box).toHaveValue('Album')
  expect(screen.getByRole('listbox')).toBeVisible()
  await userEvent.click(box)
  await userEvent.click(await screen.findByRole('option', { name: /Show all/ }))
  expect(await screen.findByRole('table', { name: 'Records' })).toBeVisible()
  await waitFor(() => expect(trigger()).toHaveFocus())
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(mock).toHaveBeenCalledTimes(2)

  await userEvent.keyboard('{Enter}')
  const empty = await screen.findByRole('combobox', { name: 'Search' })
  expect(empty).toHaveValue('')
  await waitFor(() => expect(empty).toHaveFocus())
  expect(screen.queryByRole('listbox')).toBeNull()
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(trigger()).toHaveFocus())
  expect(screen.queryByRole('combobox', { name: 'Search' })).toBeNull()
  expect(trigger()).toBeVisible()
})

it('clears results while keeping focus and restores keyboard focus to the menu on Escape', async () => {
  const { change, box } = await mount(() => Response.json({ items: [] }))
  change('Album')
  await screen.findByText('No matches')
  await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(box).toHaveValue('')
  expect(box).toHaveFocus()
  expect(screen.queryByRole('listbox')).toBeNull()
  change('Artist')
  await screen.findByText('No matches')
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(trigger()).toHaveFocus())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
})

it('highlights literal content under the title in suggestions and table rows and drops it when access changes', async () => {
  let visible = true
  const snippet = { before: '<b>Studio ', match: 'Berlin', after: '</b>' }
  const { change } = await mount(() => Response.json({
    totals: { records: visible ? 1 : 0, tasks: 0 },
    items: visible ? [{ ...match('Album', 1), snippet }] : [],
  }))
  change('berlin')
  const suggestion = await screen.findByRole('option', { name: /Album 1/ })
  expect(suggestion.querySelector('mark')).toHaveTextContent('Berlin')
  expect(suggestion).toHaveTextContent('<b>Studio Berlin</b>')
  await userEvent.keyboard('{Enter}')
  const row = await screen.findByRole('row', { name: /Album 1/ })
  expect(row.querySelector('mark')).toHaveTextContent('Berlin')
  expect(within(row).getByRole('link', { name: 'Album 1' })).toBeVisible()
  expect(row).toHaveTextContent('<b>Studio Berlin</b>')
  visible = false
  await userEvent.click(screen.getByRole('button', { name: 'Refresh permissions' }))
  await waitFor(() => expect(screen.queryByText('Berlin')).toBeNull())
})

it('uses the workspace phone region in suggestions and results without changing the text query', async () => {
  const search = '8 (495) 123-45-67'
  const phone = '+74951234567'
  const mock = workspace(() => Response.json({
    items: [{ ...match('Album', 1), snippet: { before: '', match: phone, after: '' } }],
    totals: { records: 1, tasks: 0 },
  }), undefined, undefined, 'RU')
  await userEvent.click(trigger())
  const box = await screen.findByRole('combobox')
  fireEvent.input(box, { target: { value: search } })
  const option = await screen.findByRole('option', { name: /Album 1/ })
  expect(option.querySelector('mark')).toHaveTextContent(phone)
  await userEvent.keyboard('{Enter}')
  const table = await screen.findByRole('table', { name: 'Records' })
  await waitFor(() => expect(table.querySelector('mark')).toHaveTextContent(phone))
  expect(mock.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    expect.objectContaining({ search, phone, group: 'all' }),
    expect.objectContaining({ search, phone, group: 'snapshot' }),
  ])
})

it('keeps only the latest snapshot and table state across twenty submissions of the same tag', async () => {
  let generation = 0
  const requests = workspace(() => Response.json({
    items: Array.from({ length: 250 }, (_, index) => match('Album', generation * 250 + index)),
    totals: { records: 250, tasks: 0 },
  }))
  const tag = screen.getByRole('button', { name: 'Product Design' })
  for (generation = 0; generation < 20; generation++) {
    fireEvent.click(tag)
    await screen.findByText('Album ' + generation * 250)
    expect(requests.client.getQueriesData({ queryKey: ['search-snapshot'] })).toHaveLength(1)
  }
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  await waitFor(() => expect(screen.queryByRole('table')).toBeNull())
  expect(requests).toHaveBeenCalledTimes(20)
})

it('cancels a pending full result and ignores its late response after another submission', async () => {
  let finish!: (response: Response) => void
  const first = new Promise<Response>(resolve => { finish = resolve })
  let pending = true
  const requests = workspace(() => pending ? first : Response.json({
    items: [match('Artist', 2)], totals: { records: 1, tasks: 0 },
  }))
  const tag = screen.getByRole('button', { name: 'Product Design' })
  fireEvent.click(tag)
  await waitFor(() => expect(requests).toHaveBeenCalledOnce())
  pending = false
  fireEvent.click(tag)
  await screen.findByText('Artist 2')
  expect(requests.mock.calls[0][1].signal?.aborted).toBe(true)
  await act(async () => finish(Response.json({
    items: [match('Album', 1)], totals: { records: 1, tasks: 0 },
  })))
  expect(screen.queryByText('Album 1')).toBeNull()
  expect(screen.getByText('Artist 2')).toBeVisible()
  expect(requests.client.getQueriesData({ queryKey: ['search-snapshot'] })).toHaveLength(1)
})
