import type { ComponentProps } from 'react'
import type { RecordRow } from '../records'
import { RecordBoard } from '../ui/records/RecordBoard'
import { dropPosition, type Lane } from './board-model'
import { usePageRights } from './page-rights'
import type { Screen } from './runtime'
import { allowsTaskStatus } from './task-completion'
import { canPlanTaskField } from './task-model'
import { useTaskTransition } from './task-transition'

type Props = Screen & {
  board: ComponentProps<typeof RecordBoard<RecordRow>>
  groups: Lane[]
  acl: number
  boardVersion?: number
  open: (id: string) => void
  saved: () => void
}

// All tasks and exact list filters use the presentation board, whose
// manual order is shared independently of Task.position.
export function TaskStatusBoard({ board, groups, acl, boardVersion, saved, open, ...screen }: Props) {
  const { schema, csrfToken } = screen
  const records = new Map(board.columns.flatMap(column => column.records.map(row => [row.id, row] as const)))
  const rows = [...records.values()]
  const pages = []
  for (let i = 0; i < rows.length; i += 200) pages.push({ items: rows.slice(i, i + 200) })
  const { grants } = usePageRights(board.readOnly ? undefined : schema, pages, csrfToken)
  const transition = useTaskTransition({ ...screen, open, saved, conflict: saved,
    allowed(change, target) {
      const current = records.get(change.id)
      return target.board?.acl === acl && target.board.position?.boardVersion === boardVersion &&
        !!current && current.version === change.version && groups.some(group => group.value === target.status && group.active) &&
        !!target.status && allowsTaskStatus(schema, current, target.status) &&
        Object.keys(change.values).every(key => canPlanTaskField(schema, current, grants.get(change.id), key))
    },
  })
  return <>
    {transition.feedback}
    <RecordBoard {...board} pending={board.pending || transition.busy}
      canMove={row => !transition.pending.has(row.id) && canPlanTaskField(schema, row, grants.get(row.id), 'status')}
      onMove={(row, column, slot) => {
        if (transition.busy || board.pending || board.readOnly) return
        const status = groups[board.columns.indexOf(column)]?.value
        if (!status) return
        if (row.values.status === status) return board.onMove(row, column, slot)
        const position = boardVersion ? dropPosition(boardVersion, row, column.records, slot) : undefined
        transition.submit({ row, status, board: { acl, position }, changes: [{ id: row.id, version: row.version, values: { status } }] })
      }} />
  </>
}
