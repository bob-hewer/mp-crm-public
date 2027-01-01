import type { I18n } from '@lingui/core'
import { useContext, useState } from 'react'
import { RecordRequestError } from '../records'
import { PreferencesContext } from './preferences'
import { type Screen, useLabels } from './runtime'

export type OperationsProps = Pick<Screen, 'dark' | 'csrfToken'>

// These projections have no record schema. Preserve server order and decimal
// strings, and distinguish an absent attribute from a stored empty value.
export function projectedText(value: unknown, i18n: I18n): string {
  if (value === undefined) return i18n._('operations.absent')
  if (value === null) return i18n._('operations.unset')
  if (value === '') return i18n._('operations.blank')
  if (typeof value === 'boolean') return i18n._(value ? 'crm.yes' : 'crm.no')
  if (typeof value !== 'object') return String(value)
  const entries = Object.entries(value)
  const list = Array.isArray(value)
  if (!entries.length) return i18n._(list ? 'operations.emptyList' : 'operations.emptyObject')
  return entries.map(([key, item]) => {
    const name = list ? String(Number(key) + 1) : key
    const text = projectedText(item, i18n)
    return item && typeof item === 'object' ? name + '\n  ' + text.replaceAll('\n', '\n  ') : name + ' · ' + text
  }).join('\n')
}

export function useOperations(dark: boolean) {
  const ui = useLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const op = (key: string) => ui.i18n._('operations.' + key)
  const date = (value: string) => new Date(value).toLocaleString(ui.i18n.locale, { timeZone })
  return {
    ...ui, op, date, timeZone, action: { ...ui.action, size: 'md' } as const, primary: { ...ui.primary, size: 'md' } as const,
    problem: (error: unknown) => error instanceof RecordRequestError && error.status === 400 && !error.diagnostic && !error.issues.length ? op('invalidInput') : ui.problem(error),
  }
}

// Audit events and export chunks can end early. The cursor is opaque, so
// remember the actual number of rows crossed alongside each continuation.
export function useCursorPages() {
  const [pages, go] = useState<{ cursor: number; offset: number }[]>([])
  const current = pages.at(-1)
  const offset = current?.offset ?? 0
  return {
    cursor: current?.cursor,
    reset: () => go([]),
    page: (count: number, next?: number) => ({
      offset,
      previous: current ? () => go(pages.slice(0, -1)) : undefined,
      next: next ? () => go([...pages, { cursor: next, offset: offset + count }]) : undefined,
    }),
  }
}
