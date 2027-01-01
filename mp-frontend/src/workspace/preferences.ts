import { replaceEqualDeep, useQuery, useQueryClient, useMutation, type QueryClient } from '@tanstack/react-query'
import { isSupportedCountry } from 'libphonenumber-js'
import { createContext } from 'react'
import { z } from 'zod'
import { request, RecordRequestError } from '../records'
import { editThemeValues } from '../theme'
import { firstDaysOfWeek } from '../ui/calendar-values'
import { currencyChoices, currencyCodes } from '../ui/currencies'
import { availableCountry } from '../ui/phone-regions'
import { cardMetrics } from '../ui/card/card-layout'
import { buttonPalettes } from '../ui/order-theme'
import { categories } from './personal-data'
import type { NavigationEntry } from './navigation-model'
import { quiet } from './runtime'

export const phoneFormats = ['national', 'international', 'compact', 'spaced', 'parentheses'] as const
export const widths = Array.from({ length: 13 }, (_, index) => 240 + index * 20)
export const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone
export const zones = [...new Set([systemZone, 'UTC', ...Intl.supportedValuesOf('timeZone')])]
export const dayStart = /^([01]\d|2[0-3]):[0-5]\d$/
export const resizeSteps = [5, 10, 15, 30] as const
export type CalendarTiming = [resizeStepMinutes: typeof resizeSteps[number], defaultDurationMinutes: number]
export function calendarDurations(step: CalendarTiming[0]) {
  return [...Array.from({ length: 60 / step }, (_, i) => (i + 1) * step), 90, 120, 150, 180, 210, 240]
}
// The merge algorithm treats a tuple as one choice. It must never combine a
// step from one administrator with an incompatible duration from another.
const calendarTiming = z.tuple([z.literal(resizeSteps), z.int()])
  .refine(([step, duration]) => calendarDurations(step).includes(duration)).catch([15, 30])

const actions = z.array(z.enum(['read', 'create', 'update'])).optional()
const document = z.object({ revision: z.int().nonnegative(), values: z.record(z.string(), z.json()) })
// The task menu used to store both the calendar boundary and the rolling
// period in weekStart. Normalize only an explicit day, preserving inheritance
// for users who never chose one. The next personal save persists both keys.
const personalDocument = document.transform<z.infer<typeof document>>(data => {
  const { taskNavigation } = data.values
  if (!taskNavigation || typeof taskNavigation !== 'object' || Array.isArray(taskNavigation)) return data
  const day = taskNavigation.weekStart
  if (day !== 'monday' && day !== 'sunday') return data
  return { ...data, values: { firstDayOfWeek: day, ...data.values, taskNavigation: { ...taskNavigation, weekStart: 'calendar' } } }
})
export const workspaceSnapshot = z.object({
  workspace: document.extend({ formatVersion: z.literal(1) }), personal: personalDocument, canManage: z.boolean(),
  aclRevision: z.int().positive().optional(),
  adminActions: z.object({
    jobs: actions, metadata: actions, storage: actions, apiKeys: actions, actions, crm: actions, tasks: actions,
    audit: actions, automations: actions, triggers: actions, webhooks: actions,
    users: actions, groups: actions, roles: actions, sharedFilters: actions, outgoing: actions, catalogs: actions, localization: actions,
  }).optional(),
})
export type WorkspaceSnapshot = z.infer<typeof workspaceSnapshot>

export function canEditMetadata(snapshot?: WorkspaceSnapshot, section: 'metadata' | 'catalogs' = 'metadata') {
  const permissions = snapshot?.adminActions?.[section]
  return snapshot?.canManage === true || !!permissions?.includes('read') && permissions.includes('update')
}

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
  cardWidth: z.int().min(cardMetrics.width[1]).max(cardMetrics.width[2]).optional().catch(undefined),
  sidebarCollapsed: z.boolean().optional().catch(undefined),
  notifications: notificationSettings,
  interfaceMode: z.enum(['auto', 'desktop', 'mobile']).catch('auto'),
  accentColor: z.enum(buttonPalettes).catch('neutral'),
  kanbanColumnWidth: z.number().refine(n => widths.includes(n)).catch(300),
  taskDayStart: z.string().regex(dayStart).catch('09:00'),
  firstDayOfWeek: z.enum(firstDaysOfWeek).catch('monday'),
  timeZone: z.string().refine(name => zones.includes(name)).catch(systemZone),
})
const phoneDefaults = z.object({
  availableCountries: z.array(z.string()).catch([]).transform(codes => [...new Set(codes.filter(code => isSupportedCountry(code)))]),
  defaultCountry: z.string().optional().catch(undefined),
  displayFormat: z.enum(phoneFormats).catch('national'),
}).transform(({ availableCountries, defaultCountry, displayFormat }) => ({
  availableCountries, displayFormat,
  defaultCountry: availableCountry(availableCountries, defaultCountry),
}))
const currencyDefaults = z.object({
  availableCurrencies: z.array(z.string()).catch([]).transform(codes => [...new Set(codes.filter(code => currencyCodes.includes(code)))]),
  defaultCurrency: z.string().optional().catch(undefined),
}).transform(({ availableCurrencies, defaultCurrency }) => ({
  availableCurrencies,
  defaultCurrency: currencyChoices(availableCurrencies).find(code => code === defaultCurrency),
}))
export type CurrencyDefaults = z.infer<typeof currencyDefaults>
export type PersonalSettings = z.infer<typeof personalSettings>
export type PhoneDefaults = z.infer<typeof phoneDefaults>

export class LocaleConflict extends Error {}

// Lists and defaults can be edited in different sessions. Validate their
// merged values only for the affected pair, preserving old unrelated data.
export function incompatibleDefaults(values: Partial<CurrencyDefaults & PhoneDefaults>, patch: object) {
  const invalid: ('defaultCurrency' | 'defaultCountry')[] = []
  if (('defaultCurrency' in patch || 'availableCurrencies' in patch) && values.defaultCurrency &&
    !currencyChoices(values.availableCurrencies ?? []).includes(values.defaultCurrency)) invalid.push('defaultCurrency')
  if (('defaultCountry' in patch || 'availableCountries' in patch) && values.defaultCountry &&
    !availableCountry(values.availableCountries ?? [], values.defaultCountry)) invalid.push('defaultCountry')
  return invalid
}

// Read instance-wide defaults directly from the shared document, ignoring any personal copies.
export function resolvePreferences(data?: WorkspaceSnapshot) {
  const shared = data?.workspace.values ?? {}
  return { ...personalSettings.parse({ ...shared, ...data?.personal.values }), ...phoneDefaults.parse(shared), ...currencyDefaults.parse(shared),
    calendarTiming: calendarTiming.parse(shared.calendarTiming) }
}
export const PreferencesContext = createContext(resolvePreferences())

// A PUT and a background GET can finish in either order. Both responses
// are complete snapshots. A format change can restart the personal revision.
function newest(data: WorkspaceSnapshot, current?: WorkspaceSnapshot) {
  if (!current) return data
  if ((data.aclRevision ?? 0) < (current.aclRevision ?? 0) ||
    data.workspace.revision < current.workspace.revision ||
    data.workspace.formatVersion === current.workspace.formatVersion && data.personal.revision < current.personal.revision) return current
  return data
}

export function workspaceQuery(subject?: string) {
  const queryKey = ['web', 'workspace', subject]
  return {
    ...quiet, queryKey, staleTime: Infinity, refetchOnWindowFocus: false,
    queryFn: async ({ signal, client }: { signal: AbortSignal; client: QueryClient }) => {
      const data = workspaceSnapshot.parse(await request('workspace', { method: 'GET' }, signal))
      return newest(data, client.getQueryData<WorkspaceSnapshot>(queryKey))
    },
  }
}

export function useWorkspacePreferences(subject: string, csrfToken: string) {
  const client = useQueryClient()
  const query = workspaceQuery(subject)
  const { queryKey } = query
  const read = useQuery(query)
  const save = useMutation({
    ...quiet,
    scope: { id: 'workspace-preferences:' + subject },
    mutationFn: async ({ layer, patch, base }: {
      layer: 'workspace' | 'personal'
      patch: Partial<PersonalSettings & PhoneDefaults & CurrencyDefaults> & {
        calendarTiming?: CalendarTiming
        navigation?: NavigationEntry[]
        sidebarFolders?: Record<string, boolean>
        cardExpanded?: boolean
        cardSections?: WorkspaceSnapshot['personal']['values'][string]
        dashboard?: WorkspaceSnapshot['personal']['values'][string]
        taskViews?: WorkspaceSnapshot['personal']['values'][string]
        taskNavigation?: WorkspaceSnapshot['personal']['values'][string]
        calendar?: WorkspaceSnapshot['personal']['values'][string]
        [key: `recordViews.${string}`]: WorkspaceSnapshot['personal']['values'][string] | undefined
        [key: `relatedTable.${string}`]: WorkspaceSnapshot['personal']['values'][string] | undefined
      }
      base: WorkspaceSnapshot
    }) => {
      // The API replaces a complete layer. A queued personal edit (e.g. a
      // card and a table) can reuse the previous response only if its own
      // keys are unchanged in both layers. Keep conflicting edits on the
      // original revision check, including changes to inherited defaults.
      const latest = client.getQueryData<WorkspaceSnapshot>(queryKey)
      if (layer === 'personal' && latest && latest !== base &&
          latest.workspace.revision >= base.workspace.revision && latest.personal.revision >= base.personal.revision) {
        const unchanged = (key: string, document: 'personal' | 'workspace') => {
          const previous = base[document].values[key]
          return replaceEqualDeep(previous, latest[document].values[key]) === previous
        }
        if (Object.keys(patch).every(key => unchanged(key, 'personal') && unchanged(key, 'workspace'))) base = latest
      }
      const current = base[layer]
      const values = editThemeValues(current.values, patch)
      const revision = current.revision
      const shared = layer === 'workspace'
      if (shared && incompatibleDefaults({ ...resolvePreferences(base), ...patch }, patch).length) throw new LocaleConflict()
      const body = shared ? { values, revision, formatVersion: base.workspace.formatVersion }
        : { values, revision, workspaceRevision: base.workspace.revision }
      const result = await request(shared ? 'admin/workspace' : 'workspace/preferences', { method: 'PUT', body, csrfToken })
      return workspaceSnapshot.parse(result)
    },
    onSuccess: data => { client.setQueryData<WorkspaceSnapshot>(queryKey, current => newest(data, current)) },
  })
  return { read, save, values: resolvePreferences(read.data),
    conflict: save.error instanceof RecordRequestError && save.error.status === 409 }
}
