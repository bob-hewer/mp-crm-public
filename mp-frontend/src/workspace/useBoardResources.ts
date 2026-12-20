import { useQuery } from '@tanstack/react-query'
import { getRecordFields, type RecordRow } from '../records'
import { readRelationMembers } from '../relations'
import { quiet, useSubject } from './runtime'

export function bookingBoard(task?: Omit<RecordRow, 'version'>) {
  if (task?.ruleStates?.board?.visible !== false && task?.relationAccess?.board?.canOpen &&
    typeof task.values.boardId === 'string') return task.values.boardId
}

export function useBoardResources(board: string | undefined, csrfToken: string) {
  const query = useQuery({
    ...quiet, queryKey: ['crm', 'task-catalog', useSubject(), 'TaskBoard', board, 'booking'],
    enabled: !!board, refetchOnMount: false,
    queryFn: ({ signal }) => getRecordFields('TaskBoard', board!, ['resources', 'autoBooking'], csrfToken, signal),
  })
  const row = query.isSuccess ? query.data : undefined
  const links = row && row.ruleStates?.resources?.visible !== false
    ? readRelationMembers(row, 'resources', 'many', '') ?? [] : []
  const ids = new Set(links.flatMap(link => link.canOpen ? [link.id] : []))
  const automatic = row?.ruleStates?.autoBooking?.visible !== false && row?.values.autoBooking === true
  return { ids, automatic, incomplete: automatic && ids.size !== links.length, error: query.error, loading: query.isLoading }
}
