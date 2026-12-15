import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

function worker(status: number) {
  type Event = { waitUntil: (work: Promise<unknown>) => void; notification: { close: () => void } }
  const listeners = new Map<string, (event: Event) => void>()
  const registration = { showNotification: vi.fn() }
  const client = { url: 'https://crm.test/crm/Order', focus: vi.fn(), postMessage: vi.fn() }
  const clients = { matchAll: async () => [client], openWindow: vi.fn() }
  const navigator = { setAppBadge: vi.fn(), clearAppBadge: vi.fn() }
  const self = { location: { origin: 'https://crm.test' }, registration, clients, navigator,
    addEventListener: (name: string, fn: (event: Event) => void) => listeners.set(name, fn) }
  const fetch = vi.fn(async (url: string) => {
    if (url === '/api/web/workspace') return Response.json({ personal: { values: {} } }, { status })
    return Response.json({ unread: 19, items: [{ id: 'hidden' }] })
  })
  runInNewContext(readFileSync(resolve(import.meta.dirname, '../../public/notification-sw.js'), 'utf8'), { self, URL, fetch })
  async function send(name: string) {
    let pending: Promise<unknown> | undefined
    listeners.get(name)!({ waitUntil: work => { pending = work }, notification: { close: vi.fn() } })
    await pending
  }
  return { send, fetch, client, registration, navigator }
}

it('wakes active clients, keeps lock screen text generic and focuses an open CRM on click', async () => {
  const { send, client, registration, navigator, fetch } = worker(200)
  await send('push')
  expect(client.postMessage).toHaveBeenCalledWith({ type: 'mpcrm:inbox' })
  expect(registration.showNotification).toHaveBeenCalledWith('MP CRM', { tag: 'mpcrm-inbox' })
  expect(navigator.setAppBadge).toHaveBeenCalledWith(19)
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/web/workspace', '/api/web/notifications?limit=1'])
  await send('notificationclick')
  expect(client.focus).toHaveBeenCalledOnce()
})

it('clears the installed badge on an expired session and never tries to read or acknowledge the inbox', async () => {
  const { send, navigator, fetch } = worker(401)
  await send('push')
  expect(navigator.clearAppBadge).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledOnce()
})
