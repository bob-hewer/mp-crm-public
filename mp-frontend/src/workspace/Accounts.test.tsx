import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { Accounts } from './Accounts'

afterEach(() => vi.unstubAllGlobals())

const login = 'user@example.com'
const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const expiresAt = '2099-12-01T10:35:12.123456Z'
const invitation = location.origin + '/register#invitationKey=issued'
const reset = location.origin + '/reset-password#resetKey=issued'

async function mount(handler: (path: string) => Response) {
  const calls = vi.fn(async (path: string, _: RequestInit) => handler(path))
  vi.stubGlobal('fetch', calls)
  const client = new QueryClient()
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <Accounts csrfToken="session" dark={false} />
  </QueryClientProvider></I18nProvider>)
  fireEvent.click(screen.getByRole('button', { name: 'Invitation' }))
  return { calls, client }
}

async function enterLogin(name = 'Email') {
  const input = await screen.findByRole('textbox', { name })
  expect(input.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  fireEvent.change(input, { target: { value: login } })
}

it('issues a private invitation only on request, shows its expiry and discards it on close', async () => {
  const { calls, client } = await mount(() => Response.json({ login, expiresAt, url: invitation }, { status: 201 }))
  await enterLogin()
  expect(calls).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Create invitation' }))
  expect(await screen.findByRole('textbox', { name: 'One-time link' })).toHaveValue(invitation)
  expect(screen.getByText(/2099/)).toBeInTheDocument()
  expect(calls.mock.calls[0]).toMatchObject(['/api/web/admin/iam/invitations', {
    method: 'POST', headers: { 'X-CSRF-Token': 'session' }, body: JSON.stringify({ login }),
  }])
  expect(client.getMutationCache().getAll().some(item => item.state.data !== undefined)).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByDisplayValue(invitation)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Invitation' }))
  expect(await screen.findByRole('textbox', { name: 'Email' })).toHaveValue('')
  expect(calls).toHaveBeenCalledTimes(1)
})

it.each([
  ['Password reset', 'Create reset link', 'password-reset'],
  ['Block account', 'Confirm block', 'block'],
  ['Unlock account', 'Confirm unlock', 'block'],
])('resolves a unique login before confirming %s', async (mode, action, endpoint) => {
  const { calls } = await mount(path => {
    if (path.endsWith('/query')) return Response.json({ items: [{ id, version: 4, values: { name: 'Example Person', login } }] })
    return endpoint === 'block' ? new Response(null, { status: 204 }) : Response.json({ url: reset, expiresAt }, { status: 201 })
  })
  const user = userEvent.setup()
  await user.click(await screen.findByRole('combobox', { name: 'Action' }))
  await user.click(await screen.findByRole('option', { name: mode }))
  await enterLogin('Login')
  fireEvent.click(screen.getByRole('button', { name: 'Find account' }))
  await screen.findByText('Example Person')
  expect(calls).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(calls.mock.calls[0][1].body))).toMatchObject({ filter: { field: 'login', op: 'eq', value: login } })
  fireEvent.click(screen.getByRole('button', { name: action }))
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2))
  const [path, init] = calls.mock.calls[1]
  expect(path).toBe('/api/web/admin/iam/accounts/' + id + '/' + endpoint)
  expect(init.body).toBe(endpoint === 'block' ? JSON.stringify({ blocked: mode === 'Block account' }) : undefined)
  if (endpoint === 'block') await screen.findByText(mode === 'Block account' ? 'Account blocked' : 'Account unlocked')
  else expect(await screen.findByRole('textbox', { name: 'One-time link' })).toHaveValue(reset)
})

it('rejects a link for a different flow without showing it or automatically retrying', async () => {
  const { calls } = await mount(() => Response.json({ url: reset, expiresAt, login }, { status: 201 }))
  await enterLogin()
  fireEvent.click(screen.getByRole('button', { name: 'Create invitation' }))
  await screen.findByRole('alert')
  expect(screen.queryByDisplayValue(reset)).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
})

it('requires a valid email address instead of a username for new invitations', async () => {
  const { calls } = await mount(() => new Response(null, { status: 400 }))
  const email = await screen.findByRole('textbox', { name: 'Email' })
  expect(email.closest('[data-field-type]')).toHaveAttribute('data-field-type', 'email')
  fireEvent.change(email, { target: { value: 'valid.login' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create invitation' }))
  expect(email).toBeInvalid()
  expect(calls).not.toHaveBeenCalled()
})
