import { useSyncExternalStore } from 'react'
import { z } from 'zod'
import { buttonPalettes, palettes, shades } from './order-theme'
import { colorRoles, initialShell, shellVariables, tabTones, type ShellSettingsValue } from './shell/shell-theme'

// Only stories share the palette draft. Layout dimensions and demo controls stay local.
const key = 'mp-crm.storybook.palette.v1'
type Draft = Pick<ShellSettingsValue, 'roles' | 'colors'>
const defaults: Draft = { roles: initialShell.roles, colors: initialShell.colors }
const mode = z.enum(['light', 'dark'])
const palette = z.enum(buttonPalettes)
const shade = z.enum(shades)
const bindings = z.union([z.object({ role: z.enum(colorRoles), shade }), z.object({ palette, shade })])
const slots = z.enum(Object.keys(defaults.colors.light) as (keyof Draft['colors']['light'])[])
const tabSlots = Object.keys(tabTones(defaults.colors.light)) as (keyof ReturnType<typeof tabTones>)[]
const legacyColors = z.record(slots.exclude(tabSlots), bindings).transform(base => ({ ...base, ...tabTones(base) }))
const schema = z.object({
  roles: z.record(mode, z.object({ neutral: z.enum(palettes), primary: palette, secondary: palette })),
  colors: z.record(mode, z.record(slots, bindings).or(legacyColors)),
})

function read(fallback = defaults): Draft {
  try {
    const stored = localStorage.getItem(key)
    return stored ? schema.parse(JSON.parse(stored)) : defaults
  } catch {
    return fallback
  }
}

let draft = read()
const listeners = new Set<() => void>()

function notify(next: Draft) {
  draft = next
  for (const listener of listeners) listener()
}

function storageChanged(event: StorageEvent) {
  if (event.key === key || event.key === null) notify(read())
}

function subscribe(listener: () => void) {
  if (!listeners.size) {
    // Another tab may have changed the palette while no preview was mounted.
    window.addEventListener('storage', storageChanged)
    draft = read(draft)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) window.removeEventListener('storage', storageChanged)
  }
}

export function setPreviewColors({ roles, colors }: Draft) {
  const next = { roles, colors }
  try {
    if (roles === defaults.roles && colors === defaults.colors) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(next))
  } catch {
    // Embedded previews may forbid storage. Keep live updates in this window.
  }
  notify(next)
}

export function usePreviewColors() {
  return useSyncExternalStore(subscribe, () => draft)
}

export function usePreviewTheme(dark: boolean) {
  return shellVariables({ ...initialShell, ...usePreviewColors() }, dark ? 'dark' : 'light')
}
