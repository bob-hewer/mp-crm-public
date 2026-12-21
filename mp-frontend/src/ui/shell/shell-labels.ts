import { setupI18n } from '@lingui/core'
import { useMemo } from 'react'
import exchangeEn from '../../../resources/i18n/en/exchange.json'
import workspaceEn from '../../../resources/i18n/en/workspace.json'
import appEn from '../../../resources/i18n/en/app.json'
import exchangeRu from '../../../resources/i18n/ru/exchange.json'
import workspaceRu from '../../../resources/i18n/ru/workspace.json'
import appRu from '../../../resources/i18n/ru/app.json'
import en from '../../../resources/i18n/en/shell.json'
import ru from '../../../resources/i18n/ru/shell.json'
import recordsEn from '../../../resources/i18n/en/record-views.json'
import recordsRu from '../../../resources/i18n/ru/record-views.json'
import type { InterfaceLocale } from '../InterfaceSettings'
import type { ObjectKey } from './search-data'

function recordLabels({
  move, select, layout, singleLine, twoLines, hierarchy, showDone, doneCount, childCount,
  collapseBranch, expandBranch, collapseBranches, expandBranches, moveToRoot,
}: typeof recordsEn) {
  return {
    move, select, layout, singleLine, twoLines, hierarchy, showDone, doneCount, childCount,
    collapseBranch, expandBranch, collapseBranches, expandBranches, moveToRoot,
  }
}

const messages = {
  en: { ...en, brand: appEn['app.name'], close: workspaceEn['crm.close'], profile: workspaceEn['crm.profile'], signOut: appEn['auth.signOut'],
    exchange: exchangeEn['exchange.title'], importRecords: exchangeEn['exchange.import'], exportRecords: exchangeEn['exchange.export'], ...recordLabels(recordsEn) },
  ru: { ...ru satisfies typeof en, brand: appRu['app.name'], close: workspaceRu['crm.close'], profile: workspaceRu['crm.profile'], signOut: appRu['auth.signOut'],
    exchange: exchangeRu['exchange.title'], importRecords: exchangeRu['exchange.import'], exportRecords: exchangeRu['exchange.export'], ...recordLabels(recordsRu) },
}

export function useShellLabels(locale: InterfaceLocale) {
  return useMemo(() => {
    const i18n = setupI18n({ locale, messages })
    return (key: keyof typeof messages.en) => i18n._(key)
  }, [locale])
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
