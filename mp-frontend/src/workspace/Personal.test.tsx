import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { useShellLabels } from '../ui/shell/shell-labels'
import { ShellAction } from '../ui/shell/ShellChrome'
import { NotificationProvider } from '../ui/feedback/Feedback'
import { PreferencesContext, resolvePreferences } from './preferences'
import { useFavoriteCommand, Personal, NotificationListener, useNotificationCount } from './Personal'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const other = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const schema = { object: 'Album', revision: 'r1', maxHops: 1, titleField: 'name', fields: {} }
const ref = { object: 'Album', recordId: id, createdAt: '2026-03-08T12:00:00Z' }
const props = { dark: false, csrfToken: 'csrf' }
const click = async (label: string, role = 'button') => userEvent.click(await screen.findByRole(role, { name: label }))

function mount(handler: (path: string, init: RequestInit) => Response, card = false) {
  function Favorite() {
    return useFavoriteCommand({ ...props, id, schema }).control
  }
  function Panel() {
    const t = useShellLabels('en')
    return <ShellAction action="notifications" t={t}>{close => <Personal {...props} close={close} />}</ShellAction>
  }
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
    <PreferencesContext.Provider value={{ ...resolvePreferences(), timeZone: 'Asia/Colombo' }}>
      <MemoryRouter><Panel />{card && <Favorite />}</MemoryRouter>
    </PreferencesContext.Provider>
  </QueryClientProvider></I18nProvider>)
  return mock
}
afterEach(() => vi.unstubAllGlobals())

it('shares all loaded favorite pages between the star and the list, including a match on page two', async () => {
  let starred = true
  const methods: string[] = []
  const requests = mount((path, init) => {
    if (path === 'notifications') return Response.json({ items: [], unread: 0 })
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
  await click('Notifications')
  await click('Favorites', 'tab')
  await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(2))
  expect(screen.getByRole('list', { name: 'Favorites' })).toContainElement(screen.getAllByRole('link')[0])
  expect(requests.mock.calls.filter(([url]) => url.includes('/favorites'))).toHaveLength(2)
  await userEvent.click(screen.getAllByRole('button', { name: 'Remove from favorites' })[1])
  await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(1))
  await click('Close')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'false'))
  await userEvent.click(star)
  await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'true'))
  await userEvent.click(star)
  await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'false'))
  await userEvent.click(star)
  await waitFor(() => expect(star).toHaveAttribute('aria-pressed', 'true'))
  expect(methods).toEqual(['DELETE', 'PUT', 'DELETE', 'PUT'])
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
  await click('Notifications')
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

it('indicates unread notices independently of visiting the linked card', async () => {
  const mock = mount(() => Response.json({
    items: [{ ...ref, id: other, category: 'mention', commentId: other }, { ...ref, id, category: 'reply', readAt: ref.createdAt }], unread: 1,
  }))
  await click('Notifications')
  expect(await screen.findByText('Unread 1')).toBeInTheDocument()
  expect(await screen.findByText('Not read')).toBeInTheDocument()
  expect(screen.getAllByText(/5:30 PM/)).toHaveLength(2)
  expect(await screen.findByText('Read')).toBeInTheDocument()
  expect(screen.getByRole('list', { name: 'Notifications' })).toContainElement(screen.getAllByRole('link')[0])
  expect(screen.getAllByRole('link')[0]).toHaveAttribute('href', '/crm/Album/record/' + id + '?comment=' + other)
  expect(screen.getAllByRole('link')[1]).toHaveAttribute('href', '/crm/Album/record/' + id)
  await userEvent.click(screen.getAllByRole('link')[0])
  expect(mock.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(0)
})

it('reports the full inbox count without replaying old, muted or acknowledged notices as popups', async () => {
  const client = new QueryClient()
  const preferences = resolvePreferences()
  preferences.notifications.categories.reply.popup = false
  let response = { items: [{ ...ref, id, category: 'mention' }], unread: 11 }
  const fetcher = vi.fn(async () => Response.json(response))
  vi.stubGlobal('fetch', fetcher)
  function Counter() {
    return <span>{useNotificationCount('csrf')}</span>
  }
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <PreferencesContext.Provider value={preferences}>
      <NotificationProvider label="Notices" closeLabel="Close" dark={false}>
        <Counter />
        <NotificationListener {...props} />
      </NotificationProvider>
    </PreferencesContext.Provider>
  </QueryClientProvider></I18nProvider>)
  await screen.findByText('11')
  expect(screen.queryByText('Mentions')).toBeNull()
  response = { items: [
    { ...ref, id: other, category: 'task_assignment', createdAt: '2026-03-08T13:00:00Z' },
    { ...ref, id: '439d64f1-2432-4453-a3ba-911d5c9ca0cd', category: 'reply', createdAt: '2026-03-08T12:15:00Z' },
    ...response.items,
  ], unread: 13 }
  await client.invalidateQueries({ queryKey: ['crm', 'notifications'] })
  await screen.findByText('13')
  await screen.findByText('Task assignments')
  expect(screen.queryByText('Replies')).toBeNull()
  expect(screen.queryByText('Mentions')).toBeNull()
  await client.invalidateQueries({ queryKey: ['crm', 'notifications'] })
  expect(screen.getAllByText('Task assignments')).toHaveLength(1)
})

it('links a daily summary to the complete digest and retains the individual task link', async () => {
  mount(() => Response.json({ unread: 1, items: [
    { ...ref, object: 'Task', id: other, category: 'task_digest' },
  ] }))
  await click('Notifications')
  expect(await screen.findByRole('link', { name: 'Task summaries' })).toHaveAttribute('href', '/crm/tasks/digest')
  expect(screen.getAllByRole('link').some(link => link.getAttribute('href') === '/crm/Task/record/' + id)).toBe(true)
})

it('opens a disabled webhook from the administrator bell without requesting a CRM record', async () => {
  const requests = mount(() => Response.json({
    unread: 1, items: [{ id: other, createdAt: ref.createdAt, category: 'webhook_disabled', webhookId: id, webhookLabel: 'Dispatch' }],
  }))
  await click('Notifications')
  expect(await screen.findByText('Webhook disabled')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Dispatch' })).toHaveAttribute('href', '/crm/webhooks')
  expect(requests.mock.calls.some(([url]) => url.includes('/records/'))).toBe(false)
})
