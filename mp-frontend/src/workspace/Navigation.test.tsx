import { I18nProvider } from '@lingui/react'
import { IconTable } from '@tabler/icons-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { WorkspaceLayouts, LayoutSettings, LayoutToolbar } from './layout-commands'
import { useNavigation } from './navigation'
import { useWorkspacePreferences } from './preferences'

const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'
const items = ['Order', 'Invoice', 'User'].map(object => ({ object, navigation: object !== 'User', actions: ['read'] }))
const navigation = [
  { id, kind: 'folder', parentId: null, label: 'Sales', icon: 'folder', color: '#334455' },
  { id: 'object-Order', kind: 'object', objectKey: 'Order', parentId: id },
  { id: 'object-User', kind: 'object', objectKey: 'User', parentId: null },
]
const snapshot = {
  canManage: true,
  workspace: { revision: 3, formatVersion: 1, values: { defaultCountry: 'RU', navigation } },
  personal: { revision: 7, values: { accentColor: 'blue' } },
}

function Workspace({ settings }: { settings: boolean }) {
  const preferences = useWorkspacePreferences('staff', 'csrf')
  const menu = useNavigation({ preferences, items, current: 'Order', iconFor: () => IconTable,
    go: vi.fn(), label: 'Objects', enabled: true, dark: false })
  return <WorkspaceLayouts admin={preferences.read.data?.canManage === true} csrfToken="csrf" navigation={menu.commands}>
    {settings && <><LayoutSettings /><LayoutToolbar dark={false} /></>}
    {menu.error && <div role="alert">{menu.error}</div>}
    {menu.reload && <button onClick={menu.reload}>Reload</button>}
    {menu.groups.map(group => <section key={group.id}>
      {group.editor}{group.actions}
      {group.items.map(row => <div key={row.id}>
        {row.editor ?? <button aria-expanded={row.expanded} disabled={row.disabled} onClick={row.select}>{row.label}</button>}{row.actions}
      </div>)}
    </section>)}
  </WorkspaceLayouts>
}

afterEach(() => vi.unstubAllGlobals())

function mount(settings: boolean, admin = true, conflict = false, stored: unknown = navigation) {
  const calls = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ ...snapshot, canManage: admin, workspace: {
      ...snapshot.workspace, values: { ...snapshot.workspace.values, navigation: stored },
    } })
    if (conflict) return Response.json({ error: 'workspace_conflict' }, { status: 409 })
    const body = JSON.parse(String(init.body))
    const layer = settings ? 'workspace' : 'personal'
    return Response.json({ ...snapshot, [layer]: { ...snapshot[layer], revision: body.revision + 1, values: body.values } })
  })
  vi.stubGlobal('fetch', calls)
  render(<I18nProvider i18n={createI18n(['en'])}><QueryClientProvider client={new QueryClient()}>
    <MemoryRouter><Workspace settings={settings} /></MemoryRouter>
  </QueryClientProvider></I18nProvider>)
  return calls
}

const click = async (name: string) => userEvent.click(await screen.findByRole('button', { name }))

it('opens the current folder by default and stores a collapse only for this account', async () => {
  const calls = mount(false, false)
  expect(await screen.findByRole('button', { name: 'Sales' })).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryByText('User')).toBeNull()
  expect(screen.queryByText('Menu settings')).toBeNull()
  await click('Sales')
  await waitFor(() => expect(screen.queryByText('Order')).toBeNull())
  expect(screen.getByText('Invoice')).toBeVisible()
  const [url, init] = calls.mock.calls[1]
  expect(url).toBe('/api/web/workspace/preferences')
  expect(JSON.parse(String(init.body))).toEqual({ revision: 7, workspaceRevision: 3,
    values: { accentColor: 'blue', sidebarFolders: { [id]: false } } })
})

it('toggles a folder immediately and saves the latest click against the acknowledged revision', async () => {
  const calls = mount(false, false)
  const folder = await screen.findByRole('button', { name: 'Sales' })
  let release!: () => void
  const saving = new Promise<void>(resolve => { release = resolve })
  const respond = calls.getMockImplementation()!
  calls.mockImplementationOnce(async (url, init) => {
    await saving
    return respond(url, init)
  })
  await userEvent.click(folder)
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2))
  expect(folder).toHaveAttribute('aria-expanded', 'false')
  expect(folder).toBeEnabled()
  await userEvent.click(folder)
  expect(folder).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('Order')).toBeVisible()
  expect(calls).toHaveBeenCalledTimes(2)
  release()
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(3))
  expect(JSON.parse(String(calls.mock.calls[2][1].body))).toEqual({ revision: 8, workspaceRevision: 3,
    values: { accentColor: 'blue', sidebarFolders: { [id]: true } } })
})

it('restores disclosure from the server on a rejected personal save', async () => {
  const calls = mount(false, false, true)
  await click('Sales')
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save your folder preference')
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(3))
  expect(calls.mock.calls[2][1].method).toBe('GET')
  expect(await screen.findByText('Order')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Sales' })).toBeEnabled()
})

it('saves an explicit object placement without removing an inaccessible entry or another workspace setting', async () => {
  const calls = mount(true)
  await click('Layout settings')
  await click('More · Sales')
  expect(screen.queryByRole('menuitem', { name: 'Move' })).toBeNull()
  await userEvent.hover(await screen.findByRole('menuitem', { name: 'Add object' }))
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Invoice' }))
  expect(calls).toHaveBeenCalledTimes(1)
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  const [url, init] = calls.mock.calls[1]
  expect(url).toBe('/api/web/admin/workspace')
  expect(JSON.parse(String(init.body))).toEqual({ revision: 3, formatVersion: 1,
    values: { defaultCountry: 'RU', navigation: [...navigation,
      { id: 'object-Invoice', kind: 'object', objectKey: 'Invoice', parentId: id }] } })
})

it('keeps unsaved menu changes after a conflict and never silently overwrites the newer document', async () => {
  const calls = mount(true, true, true)
  await click('Layout settings')
  await click('Add · Objects')
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Add folder' }))
  const input = await screen.findByRole('textbox', { name: 'Menu label' })
  await userEvent.clear(input)
  await userEvent.type(input, 'New folder{Enter}')
  await click('Save')
  expect(await screen.findByRole('alert')).toHaveTextContent(/data has changed/)
  expect(screen.getByRole('button', { name: 'More · New folder' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(calls.mock.calls.filter(([, init]) => init.method === 'PUT')).toHaveLength(1)
  await click('Reload')
  await waitFor(() => expect(screen.queryByText('New folder')).toBeNull())
  expect(screen.queryByRole('alert')).toBeNull()
})

it('does not render a shared editor without the workspace grant', async () => {
  const calls = mount(true, false)
  await screen.findByRole('button', { name: 'Invoice' })
  expect(screen.queryByRole('button', { name: 'Layout settings' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Add · Objects' })).toBeNull()
  expect(calls).toHaveBeenCalledTimes(1)
})

it('only replaces an unknown document after explicit reset and Save', async () => {
  const calls = mount(true, true, false, { unknown: true })
  await click('Layout settings')
  expect(screen.queryByRole('button', { name: 'More · Order' })).toBeNull()
  await click('Add · Objects')
  expect(screen.queryByRole('menuitem', { name: 'Add folder' })).toBeNull()
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Restore default menu' }))
  await click('Restore default menu')
  expect(calls).toHaveBeenCalledTimes(1)
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  expect(JSON.parse(String(calls.mock.calls[1][1].body))).toEqual({
    revision: 3, formatVersion: 1, values: { defaultCountry: 'RU' },
  })
})

it('skips the workspace write after an inline rename has been reverted', async () => {
  const calls = mount(true)
  await click('Layout settings')
  for (const [before, after] of [['Sales', 'Temporary'], ['Temporary', 'Sales']]) {
    await click('More · ' + before)
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    const input = await screen.findByRole('textbox', { name: 'Menu label' })
    await userEvent.clear(input)
    await userEvent.type(input, after + '{Enter}')
  }
  await click('Save')
  await screen.findByRole('button', { name: 'Layout settings' })
  expect(calls).toHaveBeenCalledTimes(1)
})
