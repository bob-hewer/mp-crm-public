import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import { isSupportedCountry } from 'libphonenumber-js'
import { createContext } from 'react'
import { z } from 'zod'
import { request, RecordRequestError } from '../records'
import { editThemeValues } from '../theme'
import { buttonPalettes } from '../ui/order-theme'
import { categories } from './personal-data'
import type { NavigationEntry } from './navigation-model'
import { quiet } from './runtime'

export const phoneFormats = ['national', 'international', 'compact', 'spaced', 'parentheses'] as const
export const widths = Array.from({ length: 13 }, (_, index) => 240 + index * 20)
export const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone
export const zones = [...new Set([systemZone, 'UTC', ...Intl.supportedValuesOf('timeZone')])]
export const dayStart = /^([01]\d|2[0-3]):[0-5]\d$/
const actions = z.array(z.enum(['read', 'update'])).optional()
const document = z.object({ revision: z.int().nonnegative(), values: z.record(z.string(), z.json()) })
export const workspaceSnapshot = z.object({
  workspace: document.extend({ formatVersion: z.literal(1) }), personal: document, canManage: z.boolean(),
  adminActions: z.object({ jobs: actions, metadata: actions, storage: actions, apiKeys: actions }).optional(),
})
export type WorkspaceSnapshot = z.infer<typeof workspaceSnapshot>
const channel = z.object({ popup: z.boolean().catch(true), push: z.boolean().catch(true) })
const notificationDefaults = (): Record<string, z.infer<typeof channel>> =>
  Object.fromEntries(categories.map(key => [key, { popup: true, push: true }] as const))
// A push preference only filters an existing device subscription. It never
// grants browser permission or subscribes an account by itself.
const notificationSettings = z.object({
  badge: z.boolean().catch(true),
  categories: z.record(z.string(), channel.catch({ popup: true, push: true })).catch({}),
}).catch({ badge: true, categories: {} }).transform(value => ({
  badge: value.badge,
  categories: { ...notificationDefaults(), ...value.categories },
}))
export type NotificationPreferences = z.infer<typeof notificationSettings>

const personalSettings = z.object({
  notifications: notificationSettings,
  interfaceMode: z.enum(['auto', 'desktop', 'mobile']).catch('auto'),
  accentColor: z.enum(buttonPalettes).catch('blue'),
  kanbanColumnWidth: z.number().refine(n => widths.includes(n)).catch(300),
  taskDayStart: z.string().regex(dayStart).catch('09:00'),
  timeZone: z.string().refine(name => zones.includes(name)).catch(systemZone),
})
const phoneDefaults = z.object({
  defaultCountry: z.string().transform(value => isSupportedCountry(value) ? value : undefined).optional().catch(undefined),
  displayFormat: z.enum(phoneFormats).catch('national'),
})
export type PersonalSettings = z.infer<typeof personalSettings>
export type PhoneDefaults = z.infer<typeof phoneDefaults>

// Phone defaults belong to the instance. Never read them from personal overrides.
export function resolvePreferences(data?: WorkspaceSnapshot) {
  const shared = data?.workspace.values ?? {}
  return { ...personalSettings.parse({ ...shared, ...data?.personal.values }), ...phoneDefaults.parse(shared) }
}
export const PreferencesContext = createContext(resolvePreferences())

export function useWorkspacePreferences(subject: string, csrfToken: string) {
  const client = useQueryClient()
  const queryKey = ['web', 'workspace', subject]
  const read = useQuery({
    ...quiet, queryKey, staleTime: Infinity, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => workspaceSnapshot.parse(await request('workspace', { method: 'GET' }, signal)),
  })
  const save = useMutation({
    ...quiet,
    mutationFn: async ({ layer, patch, base }: {
      layer: 'workspace' | 'personal'
      patch: Partial<PersonalSettings & PhoneDefaults> & {
        navigation?: NavigationEntry[]
        sidebarFolders?: Record<string, boolean>
        dashboard?: WorkspaceSnapshot['personal']['values'][string]
        calendar?: WorkspaceSnapshot['personal']['values'][string]
        [key: `recordViews.${string}`]: WorkspaceSnapshot['personal']['values'][string] | undefined
      }
      base: WorkspaceSnapshot
    }) => {
      const current = base[layer]
      const values = editThemeValues(current.values, patch)
      const revision = current.revision
      const shared = layer === 'workspace'
      const body = shared ? { values, revision, formatVersion: base.workspace.formatVersion }
        : { values, revision, workspaceRevision: base.workspace.revision }
      const result = await request(shared ? 'admin/workspace' : 'workspace/preferences', { method: 'PUT', body, csrfToken })
      return workspaceSnapshot.parse(result)
    },
    onSuccess: data => { client.setQueryData(queryKey, data) },
  })
  return { read, save, values: resolvePreferences(read.data),
    conflict: save.error instanceof RecordRequestError && save.error.status === 409 }
}
