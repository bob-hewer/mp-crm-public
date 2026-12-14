import { useContext, type ReactNode } from 'react'
import { RecordRequestError } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Modal } from '../ui/Modal'
import { PreferencesContext } from './preferences'
import { type Screen, useLabels } from './runtime'

export type OperationsProps = Pick<Screen, 'dark' | 'csrfToken'>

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

export function OperationsTable({ columns, children }: { columns: string[]; children: ReactNode }) {
  return <div className="min-w-0 overflow-auto rounded-lg border border-divider">
    <table className="w-full text-start text-sm">
      <thead className="bg-elevated text-muted"><tr>
        {columns.map((column, i) => <th key={i} scope="col" className="p-3 text-start">{column}</th>)}
      </tr></thead>
      <tbody className="divide-y divide-divider [&_td]:p-3">{children}</tbody>
    </table>
  </div>
}

export function OperationDialog({ dark, title, close, pending, children }: {
  dark: boolean; title: string; close: () => void; pending?: boolean; children: ReactNode
}) {
  const { t, action } = useOperations(dark)
  return <Modal open onClose={() => { if (!pending) close() }} title={title}>
    <div className="grid w-[min(38rem,93vw)] min-w-0 gap-3 p-4">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
      <ButtonControl label={t('close')} appearance={action} disabled={pending} onClick={close} />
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
