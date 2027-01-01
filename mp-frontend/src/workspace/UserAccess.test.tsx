import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { FieldSet } from '../ui/field-presentation'
import { RecordFields } from '../ui/field-edit'
import { UserAccess, UserMembership } from './UserAccess'

const id = '09d8cc4f-db6e-498f-a4ba-07086045fecc'
const actor = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const path = '/api/web/admin/iam/accounts/' + id + '/administrator'
const user = { id, object: 'User', values: { name: 'Jordan', login: 'jordan.riley', userType: 'user' } }

afterEach(() => vi.unstubAllGlobals())

function mount(admin: boolean, subject = actor, row = user) {
  const client = new QueryClient()
  client.setQueryData(['web', 'iam', 'auth'], { subjectId: subject })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={client}>
    <UserAccess dark={false} csrfToken="csrf" admin={admin} row={row} />
  </QueryClientProvider></I18nProvider>)
}

it('keeps the current administrator after cancellation and rejection of last administrator removal', async () => {
  const writes: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(url).toBe(path)
    if (init.method === 'GET') return Response.json({ administrator: true, aclRevision: 9 })
    expect(init.method).toBe('PUT')
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf')
    writes.push(JSON.parse(String(init.body)))
    return Response.json({ error: 'last_administrator' }, { status: 409 })
  })
  mount(true, id)
  const toggle = await screen.findByRole('switch', { name: 'Administrator' })
  expect(toggle).toBeChecked()
  await userEvent.click(toggle)
  const prompt = await screen.findByRole('alertdialog')
  expect(prompt).toHaveTextContent('Jordan')
  await userEvent.click(within(prompt).getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(writes).toEqual([])
  expect(toggle).toBeChecked()
  await userEvent.click(toggle)
  await userEvent.click(await screen.findByRole('button', { name: 'Remove administrator' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('At least one active administrator is required.')
  expect(writes).toEqual([{ administrator: false, aclRevision: 9 }])
  expect(toggle).toBeChecked()
})

it('lets the current user change their password without any administrative access', async () => {
  const calls = vi.fn(async () => new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', calls)
  mount(false, id)
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Reset password' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Change password' }))
  const form = within(await screen.findByRole('dialog'))
  const current = form.getByLabelText(/Current password/)
  await userEvent.type(current, 'old password')
  await userEvent.type(form.getByLabelText(/New password/), 'a different password')
  await userEvent.click(form.getByRole('button', { name: 'Save password' }))
  expect(await form.findByRole('alert')).toBeVisible()
  expect(calls).toHaveBeenCalledWith('/api/web/iam/password/change', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ currentPassword: 'old password', newPassword: 'a different password' }),
  }))
  expect(current).toHaveValue('old password')
})

it('only offers password reset for another human and waits before issuing a link', async () => {
  const calls = vi.fn(async () => Response.json({ administrator: false, aclRevision: 4 }))
  vi.stubGlobal('fetch', calls)
  mount(true)
  expect(screen.queryByRole('button', { name: 'Change password' })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Reset password' }))
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getByText('jordan.riley')).toBeVisible()
  expect(dialog.getByRole('button', { name: 'Create reset link' })).toBeVisible()
  await userEvent.click(dialog.getByRole('button', { name: 'Close' }))
  expect(calls).toHaveBeenCalledTimes(1)
  expect(calls).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'GET' }))
})

it.each([[true, 'api'], [false, 'user']] as const)('hides privileged controls for admin=%s and account=%s', (admin, userType) => {
  const calls = vi.fn()
  vi.stubGlobal('fetch', calls)
  mount(admin, actor, { ...user, values: { ...user.values, userType } })
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(calls).not.toHaveBeenCalled()
})

it('edits only the direct membership selected in the card', async () => {
  const role = '2785e97b-17ff-4626-b3f3-80159ee3c6aa'
  const submit = vi.fn()
  const source = { ...user, version: 8, values: { ...user.values, roles: [{ id: role, name: 'Operators', canOpen: true }] } }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/Role/query')) return Response.json({ items: [] })
    submit(url, JSON.parse(String(init.body)))
    return Response.json({ ...source, version: 9, values: { ...source.values, roles: [] } })
  })
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <RecordFields snapshot={source} object="User" csrfToken="csrf" error="error" conflict="conflict">
      <FieldSet locale="en" layout="linear"><UserMembership row={source} dark={false} csrfToken="csrf" name="roles" caption="Roles" /></FieldSet>
    </RecordFields>
  </QueryClientProvider></I18nProvider>)
  await userEvent.click(await screen.findByRole('button', { name: 'Remove Operators' }))
  await userEvent.click(document.body)
  await waitFor(() => expect(submit).toHaveBeenCalledWith('/api/web/records/User/' + id + '/relations/roles/delta',
    { version: 8, add: [], remove: [{ object: 'Role', id: role }] }))
})
