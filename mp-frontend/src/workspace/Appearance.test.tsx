import { I18nProvider } from '@lingui/react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useEntryPreferences } from '../entry-preferences'
import { createI18n } from '../i18n'
import { type ThemeSnapshot } from '../theme'
import { Appearance } from './Appearance'
import { resolveShell, resetShell } from './appearance-model'

const session = { subjectId: 'owner', csrfToken: 'token' }
const initial: ThemeSnapshot = {
  canManage: true,
  theme: { formatVersion: 1, revision: 3, values: { 'sizes.menu': 298, 'dark.roles.primary': 'pink', 'other.key': true } },
  personal: { revision: 5, values: { 'sizes.menu': 332, 'light.colors.surface': { role: 'neutral', shade: '100' }, locale: 'en' } },
}
afterEach(() => vi.unstubAllGlobals())

it('resolves shell settings per token, including fallbacks and parent size limits', () => {
  const personal = { revision: 5, values: {
    'sizes.menu': -1, 'sizes.header': 48, 'sizes.headerIcon': 30, 'dark.roles.primary': 'bogus',
    'dark.colors.menuText': { palette: 'rose', shade: '900' }, 'light.colors.menuBg': { role: 'evil', shade: 'bad' },
  } }
  const shell = resolveShell({ ...initial, personal }, 'teal')
  expect(shell.sizes.gutter).toBe(5)
  expect(resolveShell({ ...initial, personal: { ...personal, values: { 'sizes.gutter': 0 } } }).sizes.gutter).toBe(0)
  expect(shell.sizes.menu).toBe(298)
  expect(shell.sizes.headerIcon).toBe(22)
  expect(shell.roles.dark.primary).toBe('pink')
  expect(shell.roles.light.primary).toBe('teal')
  expect(shell.colors.dark.menuText).toEqual({ palette: 'rose', shade: '900' })
  expect(shell.colors.light.menuBg).toEqual({ role: 'neutral', shade: 'white' })
  expect(Object.keys(resetShell(initial.personal.values))).toEqual(['sizes.menu', 'light.colors.surface'])
  expect(resolveShell({ ...initial, theme: { ...initial.theme, formatVersion: 2 } }).sizes.menu).toBe(260)
})

function Page({ general }: { general: boolean }) {
  const appearance = useEntryPreferences(session)
  const shell = appearance.preview?.shell ?? resolveShell(appearance.snapshot)
  const mode = appearance.dark ? 'dark' : 'light'
  return <>
    <output>{[mode, shell.roles[mode].primary, shell.sizes.menu].join('/')}</output>
    <button onClick={() => void appearance.refresh()}>Background refresh</button>
    <Appearance general={general} appearance={appearance} />
  </>
}

function mount(general: boolean, ...replies: Response[]) {
  const calls = vi.fn(async (_url: string, _init: RequestInit) => {
    const response = replies.shift()
    if (!response) throw new Error('Unexpected request')
    return response
  })
  vi.stubGlobal('fetch', calls)
  render(<I18nProvider i18n={createI18n(['en'])}><Page general={general} /></I18nProvider>)
  return calls
}

async function click(name: string) {
  fireEvent.click(await screen.findByRole('button', { name }))
}

it('previews both schemes on the shared layer, discards locally and only saves the chosen keys', async () => {
  const calls = mount(true, Response.json(initial), Response.json(initial))
  await click('Customize appearance')
  await click('Dark preview')
  await screen.findByText('dark/pink/298')
  await click('Light preview')
  await screen.findByText('light/neutral/298')
  await click('Cancel')
  await screen.findByText('light/neutral/332')
  expect(calls).toHaveBeenCalledTimes(1)
  await click('Customize appearance')
  await click('Dark preview')
  fireEvent.click(await screen.findByRole('tab', { name: 'Colors' }))
  const group = await screen.findByRole('radiogroup', { name: 'Primary' })
  const help = screen.getByRole('button', { name: 'Logo, links and record selection' })
  expect(help.tabIndex).toBe(0)
  expect(screen.queryByText('Logo, links and record selection')).toBeNull()
  expect(screen.queryByText('How to use palettes')).toBeNull()
  fireEvent.keyDown(help, { key: 'F1', shiftKey: true })
  expect(await screen.findByRole('tooltip')).toHaveTextContent('Logo, links and record selection')
  fireEvent.keyDown(help, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  fireEvent.click(within(group).getByRole('radio', { name: 'emerald' }))
  await screen.findByText('dark/emerald/298')
  await click('Save appearance')
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2))
  const [url, init] = calls.mock.calls[1]
  expect(url).toBe('/api/web/admin/theme')
  expect(init.headers).toMatchObject({ 'X-CSRF-Token': 'token' })
  expect(JSON.parse(String(init.body))).toEqual({ ...initial.theme, values: { ...initial.theme.values, 'dark.roles.primary': 'emerald' } })
})

it('retains a reset across a conflict and merges independent changes without asking', async () => {
  const fresh = { ...initial, theme: { ...initial.theme, revision: 4 },
    personal: { revision: 8, values: { ...initial.personal.values, 'new.key': 10 } } }
  const calls = mount(false, Response.json(initial), new Response(null, { status: 409 }), Response.json(fresh), Response.json(fresh))
  await click('Customize appearance')
  fireEvent.click(await screen.findByRole('tab', { name: 'Menu' }))
  await click('Reset · Sidebar width')
  await screen.findByText('light/neutral/298')
  await click('Save appearance')
  expect(screen.queryByRole('dialog')).toBeNull()
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(4))
  expect(calls.mock.calls[2][0]).toBe('/api/web/theme')
  const [url, init] = calls.mock.calls[3]
  expect(url).toBe('/api/web/theme/preferences')
  expect(JSON.parse(String(init.body))).toEqual({
    revision: 8, themeRevision: 4, values: { locale: 'en', 'new.key': 10, 'light.colors.surface': { role: 'neutral', shade: '100' } },
  })
})

it('keeps a rejected edit available when a later background refresh succeeds', async () => {
  const calls = mount(false, Response.json(initial), new Response(null, { status: 409 }), Response.json(initial), Response.json(initial))
  await click('Customize appearance')
  fireEvent.click(await screen.findByRole('tab', { name: 'Menu' }))
  await click('Reset · Sidebar width')
  await click('Save appearance')
  expect(await screen.findByRole('alert')).toHaveTextContent(/changed/)
  await click('Background refresh')
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(4))
  expect(screen.getByRole('alert')).toHaveTextContent(/changed/)
  expect(screen.getByRole('button', { name: 'Apply to latest version' })).toBeEnabled()
})

it('does not expose instance edits to a regular account', async () => {
  mount(true, Response.json({ ...initial, canManage: false }))
  await screen.findByText('light/neutral/332')
  expect(screen.queryByRole('button', { name: 'Customize appearance' })).toBeNull()
})
