import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createI18n } from '../i18n'
import { FieldSet } from '../ui/field-presentation'
import { NotificationSettings } from './NotificationSettings'
import { resolvePreferences, type WorkspaceSnapshot } from './preferences'

const base: WorkspaceSnapshot = { workspace: { formatVersion: 1, revision: 1, values: {} },
  personal: { revision: 0, values: {} }, canManage: false }

function mount() {
  const change = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <FieldSet usage="admin" locale="en"><NotificationSettings dark={false} csrfToken="csrf" change={change} /></FieldSet>
  </QueryClientProvider></I18nProvider>)
  return change
}
afterEach(() => vi.unstubAllGlobals())

it('keeps existing subscriptions enabled unless an account has disabled that category', () => {
  expect(resolvePreferences(base).notifications.categories.mention.push).toBe(true)
  const updated = resolvePreferences({ ...base, personal: { revision: 1,
    values: { notifications: { badge: false, categories: { mention: { push: false } } } } } })
  expect(updated.notifications.badge).toBe(false)
  expect(updated.notifications.categories.mention).toEqual({ popup: true, push: false })
  expect(updated.notifications.categories.task_digest).toEqual({ popup: true, push: true })
})

it('changes only the selected account channel even if the current browser lacks Web Push', async () => {
  vi.stubGlobal('PushManager', undefined)
  const change = mount()
  const next = resolvePreferences().notifications
  next.categories.mention.popup = false
  await userEvent.click(await screen.findByRole('switch', { name: 'In CRM · Mentions' }))
  expect(change).toHaveBeenCalledWith(next)
})

it('connects and disconnects the browser only on demand and keeps endpoint data in authenticated request bodies', async () => {
  const endpoint = 'https://example.test/notification'
  const body = { endpoint, keys: { auth: 'auth', p256dh: 'public' }, expirationTime: null }
  const subscription = { endpoint, toJSON: () => body, unsubscribe: vi.fn(async () => true) }
  const permission = vi.fn(async () => 'granted')
  let current: typeof subscription | null = null
  let enabled = false
  const registration = { active: { scriptURL: location.origin + '/notification-sw.js' }, pushManager: {
    getSubscription: vi.fn(async () => current), subscribe: vi.fn(async () => { current = subscription; return subscription }),
  } }
  const register = vi.fn(async () => registration)
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('PushManager', class {})
  vi.stubGlobal('Notification', { requestPermission: permission, permission: 'default' })
  const previous = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true, value: { getRegistration: async () => registration, register, ready: Promise.resolve(registration) },
  })
  onTestFinished(() => {
    if (previous) Object.defineProperty(navigator, 'serviceWorker', previous)
    else Reflect.deleteProperty(navigator, 'serviceWorker')
  })
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).not.toContain(endpoint)
    if (url.endsWith('/config')) return Response.json({ publicKey: btoa('x'.repeat(65)).replace(/=/g, '') })
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    if (url.endsWith('/status')) return Response.json({ enabled })
    expect(JSON.parse(String(init.body))).toEqual(init.method === 'PUT' ? body : { endpoint })
    enabled = init.method === 'PUT'
    return new Response(null, { status: 204 })
  })
  vi.stubGlobal('fetch', fetcher)
  mount()
  const button = await screen.findByRole('button', { name: 'Connect this browser' })
  expect(permission).not.toHaveBeenCalled()
  expect(register).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  await userEvent.click(button)
  await userEvent.click(await screen.findByRole('button', { name: 'Disconnect this browser' }))
  await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledTimes(1))
  expect(enabled).toBe(false)
  expect(permission).toHaveBeenCalledTimes(1)
})
