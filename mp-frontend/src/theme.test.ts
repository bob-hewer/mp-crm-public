import { afterEach, expect, it, vi } from 'vitest'
import { editThemeValues, readTheme, saveTheme, type ThemeSnapshot } from './theme'
import { resolveTheme, themePreset } from './ui/theme-settings'

const current: ThemeSnapshot = {
  canManage: true,
  theme: { formatVersion: 1, revision: 7, values: { mode: 'light', 'typography.body.weight': 500 } },
  personal: { revision: 2, values: { mode: 'dark', 'future.data': [false, null] } },
}

afterEach(() => { vi.unstubAllGlobals() })

it('resolves known tokens individually and ignores invalid or unknown values', () => {
  const personal = { ...current.personal, values: {
    ...current.personal.values,
    'typography.body.weight': 999,
    'typography.body.size': '15px',
    'dark.colors.surface': { palette: 'stone', shade: '900' },
    'light.colors.surface': { palette: 'invalid', shade: '900' },
    'dark.buttons.solid.hover.fill': { color: 'text', alpha: 30 },
    'dark.buttons.solid.pressed.fill': { color: 'text', alpha: 120 },
    'dark.buttons.outline.radius': 'url(example)',
    'light.buttons.outline.radius': 'rounded-md',
  } }
  const settings = resolveTheme({ ...current, personal })
  expect(settings.mode).toBe('dark')
  expect(settings.draft.body).toMatchObject({ weight: 500, size: '15px' })
  expect(settings.draft.em.weight).toBe(400)
  expect(settings.themes.dark.surface).toEqual({ palette: 'stone', shade: '900' })
  expect(settings.themes.light.surface.shade).toBe('white')
  expect(settings.buttons.dark.solid.states.hover.fill).toEqual({ color: 'text', alpha: 30 })
  expect(settings.buttons.dark.solid.states.pressed.fill.alpha).toBe(75)
  expect(settings.buttons.dark.outline.radius).toBe('rounded-4xl')
  expect(settings.buttons.light.outline.radius).toBe('rounded-md')
  const values = themePreset(settings)
  expect(values).not.toHaveProperty('future.data')
  expect(values['typography.ytlc']).toBe(518)
  expect(resolveTheme({ theme: { ...current.theme, values }, personal: { revision: 0, values: {} } })).toEqual(settings)
})

it('removes just one override without discarding unknown JSON or materializing inherited settings', () => {
  const values = editThemeValues(current.personal.values, { mode: undefined, 'typography.gap': 0 })
  expect(values).toEqual({ 'future.data': [false, null], 'typography.gap': 0 })
  expect(resolveTheme({ ...current, personal: { revision: 2, values } })).toMatchObject({ mode: 'light', gap: 0 })
  expect(current.personal.values.mode).toBe('dark')
})

it('reads and replaces the selected layer with its revisions and session CSRF token', async () => {
  const fetch = vi.fn(async () => Response.json(current))
  vi.stubGlobal('fetch', fetch)
  const data = await readTheme()
  expect(fetch).toHaveBeenCalledWith('/api/web/theme', expect.objectContaining({ credentials: 'same-origin' }))
  expect(await saveTheme(data, 'personal', {}, 'token')).toEqual(current)
  expect(fetch).toHaveBeenCalledWith('/api/web/theme/preferences', expect.objectContaining({
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'token' },
    body: JSON.stringify({ themeRevision: 7, revision: 2, values: {} }),
  }))
  await saveTheme(data, 'shared', data.theme.values, 'token')
  expect(fetch).toHaveBeenCalledWith('/api/web/admin/theme', expect.objectContaining({
    method: 'PUT', body: JSON.stringify(current.theme),
  }))
})

it('preserves opaque JSON keys and rejects a malformed layer', async () => {
  const values = { ['__proto__']: { nested: [1, null] }, constructor: 'opaque' }
  const reply = (values: unknown) => Response.json({ ...current, personal: { revision: 1, values } })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply(values)).mockResolvedValueOnce(reply([])))
  const data = await readTheme()
  expect(editThemeValues(data.personal.values, { mode: 'light' })).toStrictEqual({ ...values, mode: 'light' })
  await expect(readTheme()).rejects.toThrow()
})

it('does not silently retry conflicting writes or overwrite an unsupported format', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 409 }))
  vi.stubGlobal('fetch', fetch)
  await expect(saveTheme(current, 'personal', {}, 'token')).rejects.toMatchObject({ status: 409 })
  const future = { ...current, theme: { ...current.theme, formatVersion: 2 } }
  expect(resolveTheme(future).mode).toBe('system')
  expect(() => saveTheme(future, 'shared', {}, 'token')).toThrow('Unsupported theme format')
  expect(fetch).toHaveBeenCalledTimes(1)
})
