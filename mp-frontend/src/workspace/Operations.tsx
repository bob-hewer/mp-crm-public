import type { I18n } from '@lingui/core'
import { useContext, type ReactNode } from 'react'
import { RecordRequestError } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Modal } from '../ui/Modal'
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
    problem: (error: unknown) => error instanceof RecordRequestError && error.status === 400 ? op('invalidInput') : ui.problem(error),
  }
}

export function OperationDialog({ dark, title, close, pending, children }: {
  dark: boolean; title: string; close: () => void; pending?: boolean; children: ReactNode
}) {
  const { t } = useOperations(dark)
  return <Modal open onClose={() => { if (!pending) close() }} title={title}>
    <div className="grid w-[min(38rem,93vw)] min-w-0 gap-3 p-4">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
      <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} disabled={pending} onClick={close} />
    </div>
  </Modal>
}

export function Navigation({ dark, previous, next, busy }: {
  dark: boolean; previous?: () => void; next?: () => void; busy: boolean
}) {
  const { action, op } = useOperations(dark)
  return <div className="flex items-center justify-end gap-2">
    <ButtonControl label={op('previous')} appearance={action} disabled={busy || !previous} onClick={previous} />
    <ButtonControl label={op('next')} appearance={action} disabled={busy || !next} onClick={next} />
  </div>
}
