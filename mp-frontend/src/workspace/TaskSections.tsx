import type { ReactNode } from 'react'
import type { RecordRow } from '../records'
import { CardSection } from '../ui/card/CardSection'
import { useLabels } from './runtime'

export function taskParent(row: RecordRow) {
  if (row.ruleStates?.parentTask?.visible !== false && row.relationAccess?.parentTask?.canOpen !== false &&
    typeof row.values.parentTaskId === 'string') return row.values.parentTaskId
}

export function taskClosed(row: RecordRow) {
  return row.ruleStates?.status?.visible !== false && (row.values.status === 'completed' || row.values.status === 'cancelled')
}

export function TaskSections({ dark, records, treeSections, children }: {
  dark: boolean
  records: ReadonlyMap<string, RecordRow>
  treeSections?: ReadonlyMap<string, boolean>
  children: (rows: readonly RecordRow[]) => ReactNode
}) {
  const { i18n } = useLabels(dark)
  if (!records.size) return children([])
  const open: RecordRow[] = []
  const closed: RecordRow[] = []
  // Resolve the accessible root before grouping. A group can promote a
  // child to its own first level without changing the branch's section.
  for (const row of records.values()) {
    let root = row
    if (treeSections) {
      for (let depth = 0; depth < records.size; depth++) {
        const id = taskParent(root)
        const parent = id && records.get(id)
        if (!parent) break
        root = parent
      }
    }
    const section = (treeSections?.get(root.id) ?? taskClosed(root)) ? closed : open
    section.push(row)
  }
  return <div className="flex min-w-0 flex-col gap-2">
    <CardSection dark={dark} title={i18n._('tasks.openSection')} expanded count={open.length}>
      {open.length > 0 && children(open)}
    </CardSection>
    <CardSection dark={dark} title={i18n._('tasks.completedSection')} count={closed.length}>
      {closed.length > 0 && children(closed)}
    </CardSection>
  </div>
}
