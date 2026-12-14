import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Favorite, Personal } from './Personal'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const other = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const schema = { object: 'Album', revision: 'r1', maxHops: 1, titleField: 'name', fields: {} }
const ref = { object: 'Album', recordId: id, createdAt: '2026-03-08T12:00:00Z' }
const props = { dark: false, csrfToken: 'csrf' }
const click = async (label: string, role = 'button') => userEvent.click(await screen.findByRole(role, { name: label }))

function mount(handler: (path: string, init: RequestInit) => Response, card = false) {
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    const path = url.slice('/api/web/'.length)
    if (path === 'records/Album/schema') return Response.json(schema)
    if (path.startsWith('records/Album/') && init.method === 'GET') {
      return Response.json({ id: path.split('/')[2].split('?')[0], version: 1, values: { name: 'Spring' } })
    }
    return handler(path, init)
  })
  vi.stubGlobal('fetch', mock)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <MemoryRouter><Personal {...props} />{card && <Favorite {...props} id={id} schema={schema} />}</MemoryRouter>
  </QueryClientProvider></I18nProvider>)
  return mock
}
afterEach(() => vi.unstubAllGlobals())

it('searches globally by title, opens the correct route and avoids invalid or blank requests', async () => {
  const requests = mount((path, init) => {
    expect(path).toBe('search')
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    expect(JSON.parse(String(init.body))).toEqual({ search: 'spring', limit: 200, includeAvatar: false, includeCover: false })
    return Response.json({ items: [{ object: 'Album', row: { id, version: 1, values: { title: 'Spring' } } }] })
  })
  await click('Search and inbox')
  const box = screen.getByRole('textbox', { name: 'Search records' })
  expect(box.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  fireEvent.change(box, { target: { value: ' '.repeat(5) } })
  expect(requests).not.toHaveBeenCalled()
  fireEvent.change(box, { target: { value: 's'.repeat(257) } })
  expect(await screen.findByRole('alert')).toHaveTextContent('256')
  expect(requests).not.toHaveBeenCalled()
  fireEvent.change(box, { target: { value: '  spring  ' } })
  const link = await screen.findByRole('link', { name: /Spring/ })
  expect(link).toHaveAttribute('href', '/crm/Album/record/' + id)
  await userEvent.click(link)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(requests).toHaveBeenCalledOnce()
})

it('shares all loaded favorite pages between the star and the list, including a match on page two', async () => {
  let starred = true
  const methods: string[] = []
  const requests = mount((path, init) => {
    if (path === 'favorites?limit=100') return Response.json({ items: [{ ...ref, recordId: other }], nextCursor: 'later+/' })
    if (path === 'favorites?limit=100&before=later%2B%2F') return Response.json({ items: starred ? [ref] : [] })
    expect(path).toBe('records/Album/' + id + '/favorite')
    expect(init.body).toBeUndefined()
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    methods.push(init.method!)
    starred = init.method === 'PUT'
    return new Response(null, { status: 204 })
  }, true)
  const star = screen.getByRole('button', { name: 'Favorite' })
  await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'true'))
  expect(star.querySelector('svg')).toHaveAttribute('fill', 'currentColor')
  await click('Search and inbox')
  await click('Favorites', 'tab')
  await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(2))
  expect(requests.mock.calls.filter(([url]) => url.includes('/favorites'))).toHaveLength(2)
  await click('Close')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await userEvent.click(star)
  await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'false'))
  await userEvent.click(star)
  await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'true'))
  expect(methods).toEqual(['DELETE', 'PUT'])
})

it('paginates the filtered inbox, acknowledges one or the category, and dismisses by notification ID', async () => {
  const commands: string[] = []
  const row = { ...ref, id: other, category: 'task_reminder' }
  mount((path, init) => {
    if (path === 'notifications') return Response.json({ items: [], unread: 2 })
    if (path === 'notifications?category=task_reminder') {
      const readAt = commands.length ? ref.createdAt : undefined
      return Response.json({ items: [{ ...row, readAt }], unread: Math.max(2 - commands.length, 0), nextCursor: 'more' })
    }
    if (path === 'notifications?category=task_reminder&before=more') {
      return Response.json({ items: [{ ...row, id, readAt: commands.length > 1 ? ref.createdAt : undefined }], unread: 0 })
    }
    expect(init.method).toBe('POST')
    expect(init.body).toBeUndefined()
    commands.push(path)
    return new Response(null, { status: 204 })
  })
  await click('Search and inbox')
  await click('Notifications', 'tab')
  await click('Category', 'combobox')
  await click('Task reminders', 'option')
  await click('Mark as read')
  await click('Load more')
  await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(2))
  await click('Mark all as read')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark as read' })).toBeNull())
  await userEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0])
  await waitFor(() => expect(commands).toEqual([
    'notifications/' + other + '/read', 'notifications/read-all?category=task_reminder', 'notifications/' + other + '/dismiss',
  ]))
})
