import type { ComponentProps } from 'react'
import type { RecordRow } from '../records'
import { RecordBoard } from '../ui/records/RecordBoard'
import { dropPosition, type Lane } from './board-model'
import { boardMove, projectMove } from './board-move'
import type { Screen } from './runtime'
import { allowsTaskStatus } from './task-completion'
import { canPlanTaskField, type TaskRights } from './task-model'
import { targetRow } from './pipeline'
import { useTaskTransition } from './task-transition'

type Props = Screen & {
  board: ComponentProps<typeof RecordBoard<RecordRow>>
  grants: TaskRights
  groups: Lane[]
  acl: number
  boardVersion?: number
  open: (id: string) => void
  saved: () => void
}

// All tasks and exact list filters use the presentation board, whose
// manual order is shared independently of Task.position.
export function TaskStatusBoard({ board, grants, groups, acl, boardVersion, saved, open, ...screen }: Props) {
  const { schema } = screen
  const records = new Map(board.columns.flatMap(column => column.records.map(row => [row.id, row] as const)))
  const transition = useTaskTransition({ ...screen, fromBoard: true, open, saved, conflict: saved,
    allowed(change, target) {
      const current = records.get(change.id)
      return target.board?.acl === acl && target.board.position?.boardVersion === boardVersion &&
        !!current && current.version === change.version && groups.some(group => group.value === target.status && group.active) &&
        !!target.status && allowsTaskStatus(schema, current, target.status) &&
        Object.keys(change.values).every(key => canPlanTaskField(schema, targetRow(current, target.inputs), grants.get(change.id), key))
    },
  })
  const proposed = transition.proposed
  const placement = proposed?.board?.acl === acl && proposed.board.position?.boardVersion === boardVersion
    ? proposed.placement : undefined
  return <>
    {transition.feedback}
    <RecordBoard {...board} columns={projectMove(board.columns, placement)} pending={board.pending || transition.busy}
      canMove={row => placement?.row.id !== row.id && !transition.pending.has(row.id) && canPlanTaskField(schema, row, grants.get(row.id), 'status')}
      canDrop={(row, column) => {
        const status = groups[board.columns.indexOf(column)]?.value
        return !!status && allowsTaskStatus(schema, row, status) && (board.canDrop?.(row, column) ?? true)
      }}
      onMove={(row, column, slot) => {
        if (transition.busy || board.pending || board.readOnly) return
        const status = groups[board.columns.indexOf(column)]?.value
        if (!status) return
        if (row.values.status === status) return board.onMove(row, column, slot)
        const position = boardVersion ? dropPosition(boardVersion, row, column.records, slot) : undefined
        transition.submit({ row, status, board: { acl, position }, placement: boardMove(board.columns, row, column.id, slot),
          changes: [{ id: row.id, version: row.version, values: { status } }] })
      }} />
  </>
}
