import { componentI18n } from '../../i18n'
import type en from '../../../resources/i18n/en/shell-search.json'
import { useComponentLabels } from '../component-labels'
import type { InterfaceLocale } from '../InterfaceSettings'

export function searchTerm(value: string) {
  const text = value.trim()
  return text.includes('\0') || Array.from(text).length > 256 ? undefined : text
}

export function useSearchLabels(locale: InterfaceLocale) {
  return useComponentLabels<keyof typeof en>(locale, 'shell-search')
}

export function searchLabels(locale: InterfaceLocale) {
  const labels = componentI18n(locale, 'shell-search')
  return (key: keyof typeof en) => labels._(key)
}

// The same studio, contact and project recur across the preview's sections.
const columns = {
  deals: ['deal', 'company'],
  contacts: ['contact', 'company'],
  companies: ['company', 'city'],
  projects: ['project', 'company'],
  personal: ['personal', 'project'],
  team: ['team', 'contact'],
  production: ['production', 'project'],
  calendar: ['event', 'contact'],
} as const

export type ObjectKey = keyof typeof columns
export const details = {
  deals: 'client', contacts: 'company', companies: 'city', projects: 'client', personal: 'project',
  team: 'owner', production: 'project', calendar: 'participant',
} as const satisfies Record<ObjectKey, string>

export type SearchRecord = { id: string; index: number; object: ObjectKey; title: string; detail: string }

export function searchRecords(locale: InterfaceLocale): SearchRecord[] {
  const t = searchLabels(locale)
  return (Object.keys(columns) as ObjectKey[]).flatMap(object => {
    const [title, detail] = columns[object]
    return ([1, 2, 3, 4, 5, 6, 7, 8] as const).map(index => ({
      id: object + '-' + index, index: index - 1, object, title: t(`${title}${index}`), detail: t(`${detail}${index}`),
    }))
  })
}

export function normalizeSearch(text: string) {
  return text.toLowerCase().replaceAll('ё', 'е')
}

export function filterRecords<T extends SearchRecord>(records: T[], query: string) {
  const words = normalizeSearch(query).trim().split(/\s+/)
  if (!words[0]) return records
  return records.filter(({ title, detail }) => {
    const text = normalizeSearch(title + ' ' + detail)
    return words.every(word => text.includes(word))
  })
}
