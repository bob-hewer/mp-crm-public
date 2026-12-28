import { z } from 'zod'

export const themeFormat = 1
const revision = z.int().nonnegative()
// Response.json already parsed the contents. Preserve every opaque JSON key
// verbatim, including names a record parser might strip when copying objects.
type JsonValue = z.infer<ReturnType<typeof z.json>>
const values = z.custom<Record<string, JsonValue>>(
  value => value !== null && typeof value === 'object' && !Array.isArray(value),
)
const document = z.object({ revision, values })
const snapshot = z.object({
  theme: document.extend({ formatVersion: z.int().positive() }),
  personal: document,
  messageOverrides: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  canManage: z.boolean(),
})

export type ThemeSnapshot = z.infer<typeof snapshot>
export type ThemeValues = z.infer<typeof values>
export type ThemePatch = Record<string, ThemeValues[string] | undefined>
export type ThemeEdit = { layer: 'shared' | 'personal'; patch: ThemePatch; base?: ThemeSnapshot; refresh?: boolean }

export class ThemeRequestError extends Error {
  constructor(readonly status: number) { super('Theme request failed') }
}

async function request(path: string, init?: RequestInit): Promise<ThemeSnapshot> {
  const response = await fetch('/api/web/' + path, {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...init,
  })
  if (!response.ok) throw new ThemeRequestError(response.status)
  return snapshot.parse(await response.json())
}

export function readTheme() {
  return request('theme')
}

// PUT replaces a whole layer. Keep unedited keys, including ones from newer clients.
export function editThemeValues(current: ThemeValues, changes: ThemePatch) {
  const result = new Map(Object.entries(current))
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) result.delete(key)
    else result.set(key, value)
  }
  return Object.fromEntries(result)
}

export function saveTheme(
  current: ThemeSnapshot, scope: 'shared' | 'personal', next: ThemeValues, csrfToken: string,
) {
  const { theme, personal } = current
  if (theme.formatVersion !== themeFormat) throw new Error('Unsupported theme format')
  const shared = scope === 'shared'
  const body = shared
    ? { formatVersion: themeFormat, revision: theme.revision, values: next }
    : { themeRevision: theme.revision, revision: personal.revision, values: next }
  return request(shared ? 'admin/theme' : 'theme/preferences', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(body),
  })
}
