import { useMemo } from 'react'
import type en from '../../../resources/i18n/en/shell.json'
import type records from '../../../resources/i18n/en/record-views.json'
import type { InterfaceLocale } from '../InterfaceSettings'
import { useComponentLabels } from '../component-labels'
import type { ObjectKey } from './search-data'

const shared = {
  brand: 'app.name', close: 'crm.close', profile: 'crm.profile', signOut: 'auth.signOut',
  exchange: 'exchange.title', importRecords: 'exchange.import', exportRecords: 'exchange.export',
} as const
type RecordLabel = keyof Pick<typeof records,
  'move' | 'select' | 'layout' | 'singleLine' | 'twoLines' | 'hierarchy' | 'showDone' | 'doneCount' |
  'childCount' | 'collapseBranch' | 'expandBranch' | 'collapseBranches' | 'expandBranches' | 'moveToRoot'>
type ShellKey = keyof typeof en | keyof typeof shared | RecordLabel

export function useShellLabels(locale: InterfaceLocale) {
  const text = useComponentLabels(locale, 'record-views', 'shell', 'workspace', 'app', 'exchange')
  return useMemo(() => (key: ShellKey) => text(Object.hasOwn(shared, key) ? shared[key as keyof typeof shared] : key), [text])
}

export type ShellLabels = ReturnType<typeof useShellLabels>
export const objects = ['deals', 'contacts', 'companies', 'projects'] as const
export const lists = ['personal', 'team', 'production'] as const
export const sources = [...lists, ...objects, 'externalCalendar'] as const
export type CalendarSource = typeof sources[number]
export type Section = 'crm' | 'tasks' | 'calendar'
export const firstObject = { crm: 'deals', tasks: 'personal', calendar: 'calendar' } as const

export function sectionOf(key: ObjectKey): Section {
  if (key === 'calendar') return key
  return lists.some(list => list === key) ? 'tasks' : 'crm'
}

// Preview rows share a sample date range, but only scheduled objects use it.
export function hasSchedule(object: ObjectKey) {
  return object === 'deals' || object === 'projects' || sectionOf(object) === 'tasks'
}
