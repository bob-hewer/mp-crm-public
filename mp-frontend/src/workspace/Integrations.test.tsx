import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { OutgoingExample } from './OutgoingExample'
import { Integrations } from './Integrations'
import { Memberships } from './Memberships'

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const userId = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
const subscription = 'a45d5ad5-2362-4c8f-a691-501c310dda7d'
const key = { id, userId, name: 'Albums', scopes: ['records:read'], createdAt: '2026-03-20T08:30:00Z' }
const list = { items: [key], more: false }
const catalog = { revision: 'r', items: ['Role', 'Group', 'Album', 'User'].map(object => ({
  object, navigation: true, actions: ['read', 'update'],
})) }
const props = { dark: false, csrfToken: 'csrf' }
const hooks = '/api/web/admin/webhooks'
const keys = '/api/web/admin/api-keys'

afterEach(() => vi.unstubAllGlobals())

function mount(reply: (path: string, init: RequestInit) => Response, memberships = false, rights = { admin: true, canCreate: true, canRead: true, canManage: true }) {
  const calls = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method !== 'GET') expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    return reply(path, init)
  })
  vi.stubGlobal('fetch', calls)
  const client = new QueryClient()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    {memberships ? <Memberships {...props} id={userId} close={vi.fn()} /> : <Integrations {...props} {...rights} />}
  </QueryClientProvider></I18nProvider>)
  return { calls, client }
}

it('issues a key with explicit scopes and drops its one-time value when closed', async () => {
  const { calls, client } = mount((_url, init) => init.method === 'POST'
    ? Response.json({ id, userId, token: 'test-only', scopes: key.scopes }, { status: 201 }) : Response.json(list))
  await userEvent.click(await screen.findByRole('button', { name: 'New integration' }))
  const form = within(await screen.findByRole('dialog'))
  await userEvent.type(form.getByRole('textbox', { name: /Integration name/ }), 'Albums')
  await userEvent.click(form.getByRole('checkbox', { name: 'Read records' }))
  await userEvent.click(form.getByRole('button', { name: 'Issue API key' }))
  expect(await screen.findByDisplayValue('test-only')).toHaveAttribute('readonly')
  const [url, init] = calls.mock.calls.find(([, init]) => init.method === 'POST')!
  expect(url).toBe(keys)
  expect(JSON.parse(String(init.body))).toEqual({ name: 'Albums', scopes: ['records:read'] })
  expect(client.getMutationCache().getAll().map(mutation => mutation.state.data)).not.toContain('test-only')
  await userEvent.click(form.getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(screen.queryByDisplayValue('test-only')).toBeNull())
  expect(JSON.stringify(client.getQueryCache().getAll().map(query => query.state))).not.toContain('test-only')
})

it('requires confirmation for an empty-body rotation and revocation, then removes the controls', async () => {
  let revoked = false
  const { calls } = mount((_url, init) => {
    if (init.method === 'POST') return Response.json({ ...key, token: 'second-test-value' })
    if (init.method === 'DELETE') { revoked = true; return new Response(null, { status: 204 }) }
    return Response.json(revoked ? { items: [{ ...key, revokedAt: key.createdAt }], more: false } : list)
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Rotate key' }))
  expect(calls).toHaveBeenCalledTimes(1)
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Rotate key' }))
  await screen.findByDisplayValue('second-test-value')
  expect(calls.mock.calls[1][0]).toBe(keys + '/' + id + '/rotate')
  expect(calls.mock.calls[1][1].body).toBeUndefined()
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Revoke key' }))
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke key' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Rotate key' })).toBeNull())
  expect(calls.mock.calls.find(([, init]) => init.method === 'DELETE')?.[0]).toBe(keys + '/' + id)
})

it('does not present issue controls when key administration is denied', async () => {
  mount(() => Response.json({ error: 'api_key_forbidden' }, { status: 403 }))
  await screen.findByRole('alert')
  expect(screen.queryByRole('button', { name: 'New integration' })).toBeNull()
})

it('registers events for an eligible object, shows the signing value once and lists the public origin only', async () => {
  let created = false
  const hook = { id: subscription, keyId: id, object: 'Album', actions: ['create'], origin: 'https://receiver.example.org' }
  const { calls } = mount((url, init) => {
    if (url === '/api/web/records') return Response.json(catalog)
    if (url === hooks && init.method === 'POST') { created = true; return Response.json({ ...hook, secret: 'hook-test-value' }) }
    if (url === hooks + '?keyId=' + id) return Response.json({ items: created ? [hook] : [] })
    return Response.json(list)
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Outgoing webhooks' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Add webhook' }))
  await userEvent.click(await screen.findByRole('combobox', { name: /Object/ }))
  expect(screen.queryByRole('option', { name: 'User' })).toBeNull()
  await userEvent.click(await screen.findByRole('option', { name: 'Album' }))
  const endpoint = screen.getByRole('textbox', { name: /Destination URL/ })
  await userEvent.type(endpoint, 'http://localhost')
  expect(endpoint).toHaveAttribute('aria-invalid', 'true')
  expect(endpoint).toHaveAccessibleDescription(/HTTPS/)
  await userEvent.clear(endpoint)
  await userEvent.type(endpoint, hook.origin + '/invoices')
  expect(endpoint).not.toHaveAttribute('aria-invalid', 'true')
  await userEvent.click(screen.getByRole('checkbox', { name: 'Creation' }))
  await userEvent.click(screen.getByRole('button', { name: 'Add webhook' }))
  await screen.findByDisplayValue('hook-test-value')
  const init = calls.mock.calls.find(([url]) => url === hooks)![1]
  expect(JSON.parse(String(init.body))).toEqual({ keyId: id, object: 'Album', actions: ['create'], endpoint: hook.origin + '/invoices' })
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
  await userEvent.click(screen.getByRole('button', { name: 'Outgoing webhooks' }))
  expect(await screen.findByText(hook.origin)).toBeVisible()
  expect(screen.queryByDisplayValue('hook-test-value')).toBeNull()
})

it('edits the specific user membership at the reviewed version without replacing the other members', async () => {
  let assigned = false
  const { calls } = mount((url, init) => {
    if (url === '/api/web/records') return Response.json(catalog)
    if (url.endsWith('/schema')) return Response.json({ object: 'Role', revision: 'r', maxHops: 1,
      fields: { users: { type: 'relation_many', create: true, update: true, multiple: true, attributes: [] } } })
    if (url.endsWith('/capabilities')) return Response.json({ revision: 'r', items: [{ id, version: 3, actions: ['update'] }] })
    if (init.method === 'PUT') { assigned = true; return Response.json({ id, version: 4, values: {} }) }
    return Response.json({ items: [{ id, version: 3, values: { name: 'Reader',
      users: assigned ? [{ id: userId, name: 'Albums', canOpen: true }] : [] } }] })
  }, true)
  await userEvent.click(await screen.findByRole('button', { name: 'Assign · Reader' }))
  expect(await screen.findByRole('button', { name: 'Remove · Reader' })).toBeEnabled()
  const write = calls.mock.calls.find(([, init]) => init.method === 'PUT')
  expect(write?.[0]).toBe('/api/web/records/Role/' + id + '/relations/users/User/' + userId + '?version=3')
  expect(write?.[1].body).toBeUndefined()
})

it('keeps read-only integrations free of key mutations and memberships', async () => {
  mount(() => Response.json(list), false, { admin: false, canRead: true, canCreate: false, canManage: false })
  expect(await screen.findByText('Albums')).toBeVisible()
  expect(screen.queryByRole('button', { name: /New integration|Rotate key|Revoke key|Webhooks|Roles/ })).toBeNull()
})

it('hides issuance for an incomplete grant without key directory access', async () => {
  const { calls } = mount(() => Response.json(list), false, { admin: false, canRead: false, canCreate: true, canManage: false })
  expect(screen.queryByRole('button', { name: 'New integration' })).toBeNull()
  expect(screen.queryByText('Albums')).toBeNull()
  expect(calls).not.toHaveBeenCalled()
})

it('keeps outgoing subscriptions independent of key editing and hides writes for a webhook reader', async () => {
  const client = new QueryClient()
  const rights = { admin: false, canCreate: true, canRead: true, canManage: true }
  const calls = vi.fn(async (path: string) => {
    if (path === hooks + '?keyId=' + id) return Response.json({ items: [
      { id: subscription, keyId: id, object: 'Album', actions: ['create'], origin: 'https://receiver.example.org' },
    ] })
    if (path === '/api/web/records') return Response.json(catalog)
    return Response.json(list)
  })
  vi.stubGlobal('fetch', calls)
  const directory = (canReadHooks: boolean) =>
    <I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
      <Integrations {...props} {...rights} canReadHooks={canReadHooks} canEditHooks={false} />
    </QueryClientProvider></I18nProvider>
  const { rerender } = render(directory(false))
  expect(await screen.findByRole('button', { name: 'Rotate key' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Outgoing webhooks' })).toBeNull()
  rerender(directory(true))
  await userEvent.click(await screen.findByRole('button', { name: 'Outgoing webhooks' }))
  expect(await screen.findByText('https://receiver.example.org')).toBeVisible()
  expect(screen.queryByRole('button', { name: /Add webhook|Delete webhook/ })).toBeNull()
})

it('allows an outgoing reader to check delivery results without reading keys or editing rules', async () => {
  const { DiagnosticHistory, useDiagnosticHistory } = await import('./DiagnosticReport')
  function History() {
    useDiagnosticHistory(props.csrfToken)
    return <DiagnosticHistory dark={false} />
  }
  const client = new QueryClient()
  client.setQueryData(['web', 'iam', 'auth'], { subjectId: userId })
  const report = (eventId: string, code: string) => ({ eventId, code, reasons: [
    { code, target: { scope: 'delivery', path: [] }, message: { key: code } },
  ] })
  const calls = vi.fn(async (path: string) => path.endsWith('/history')
    ? Response.json({ items: [
      { id, destination: 'primary', at: '2026-03-20T08:30:00Z', state: 'delivered', status: 204 },
      { id: subscription, destination: 'additional', at: '2026-03-20T08:30:00Z', state: 'failed', status: 503,
        diagnostic: report(subscription, 'failed'), attempts: [
          { retryCount: 0, at: '2026-03-20T08:30:00Z', status: 503, diagnostic: report(id, 'httpRejected') },
        ] },
    ] })
    : Response.json({ items: [{ id, revision: 7, active: true, label: 'Notify', object: 'Album', additionalActive: false }], more: false }))
  vi.stubGlobal('fetch', calls)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <History />
    <Integrations {...props} admin={false} outgoing canRead={false} canCreate={false} canManage={false} canReadHooks canEditHooks={false} />
  </QueryClientProvider></I18nProvider>)
  expect(await screen.findByRole('heading', { name: 'Notify' })).toBeVisible()
  expect(screen.queryByRole('button', { name: /New webhook|Delete webhook|Edit webhook/ })).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.getByText(/Additional address.*Inactive/)).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Delivery history' }))
  const dialog = within(await screen.findByRole('dialog'))
  const primary = within(await dialog.findByRole('region', { name: 'Primary address' }))
  const additional = within(dialog.getByRole('region', { name: 'Additional address' }))
  expect(primary.getByText(/Delivered.*204/)).toBeVisible()
  expect(additional.getByText(/Delivery failed.*503/)).toBeVisible()
  expect(primary.queryByText(/503/)).toBeNull()
  await userEvent.click(dialog.getByRole('button', { name: 'Refresh' }))
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getAllByRole('button', { name: 'Copy safe details' })).toHaveLength(2)
  expect(screen.getByText(/recipient returned an unsuccessful/)).toBeVisible()
  expect(calls.mock.calls.every(([path]) => path.startsWith('/api/web/admin/outgoing'))).toBe(true)
})

it('tests a schedule without a record and reports a quota response without retrying', async () => {
  const origin = 'https://receiver.example.test'
  const url = origin + '/test'
  const preparedAt = '2026-03-20T08:30:00Z'
  const rule = { label: 'Schedule', active: false, object: 'Album', scope: 'object' as const,
    trigger: { startAt: '2030-01-01T10:00:00Z' }, http: { method: 'POST' as const, origin, url: { literal: '/test' } } }
  const calls = vi.fn(async (path: string, init: RequestInit) => {
    const send = path.endsWith('/test')
    expect(JSON.parse(String(init.body))).toEqual({ ...rule, ...send && { preparedAt } })
    return Response.json({ method: 'POST', preparedAt, items: [{ destination: 'primary', url, status: send ? 429 : undefined }] })
  })
  vi.stubGlobal('fetch', calls)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <OutgoingExample {...props} path="admin/outgoing" rule={rule} checking={vi.fn()} valid />
  </QueryClientProvider></I18nProvider>)
  expect(screen.queryByRole('combobox')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Preview request' }))
  expect(await screen.findByText('POST ' + url)).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: 'Send test request' }))
  expect(await screen.findByText(/HTTP 429.*Too many requests/)).toBeVisible()
  expect(calls.mock.calls.map(([path]) => path)).toEqual(['/api/web/admin/outgoing/preview', '/api/web/admin/outgoing/test'])
})
