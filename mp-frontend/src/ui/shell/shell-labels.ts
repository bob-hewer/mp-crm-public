import { setupI18n } from '@lingui/core'
import { useMemo } from 'react'
import appEn from '../../../resources/i18n/en/app.json'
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
  en: { ...en, brand: appEn['app.name'], ...recordLabels(recordsEn) },
  ru: { ...ru satisfies typeof en, brand: appRu['app.name'], ...recordLabels(recordsRu) },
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
