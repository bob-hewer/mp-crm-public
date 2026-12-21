import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { getRecordFields, queryRecords, recordRow } from '../records'
import { listAccessLost } from './ListViewport'
import { quiet, useSubject } from './runtime'

export function useListBoards(scope: string, readable: boolean, csrfToken: string) {
  const subject = useSubject()
  const byList = recordRow.shape.id.safeParse(scope).success
  const crmObject = scope.startsWith('crm-') ? scope.slice(4) : undefined
  const owner = byList ? { listId: scope } : { crmObject }
  // An older list may reference a shared board. Keep it alongside the
  // list's own boards without making it mandatory for every task.
  const list = useQuery({
    ...quiet, enabled: byList && readable, queryKey: ['crm', 'task-list', subject, scope, ['board']],
    queryFn: ({ signal }) => getRecordFields('TaskList', scope, ['board'], csrfToken, signal),
  })
  const bound = byList && list.data?.ruleStates?.board?.visible !== false && list.data?.values.boardId
  const boardsKey = ['crm', 'task-catalog', subject, 'TaskBoard', 'names', owner]
  const boards = useInfiniteQuery({
    enabled: readable,
    ...quiet, queryKey: boardsKey, initialPageParam: '',
    queryFn: ({ pageParam, signal }) => queryRecords('TaskBoard', {
      fields: ['name'], includeAvatar: false, includeCover: false, cursor: pageParam || undefined, limit: 100,
      filter: byList ? { field: 'list', op: 'has', value: scope } :
        crmObject ? { field: 'crmObject', op: 'eq', value: crmObject } : undefined,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const visible = boards.data?.pages.flatMap(page => page.items).filter(row => row.ruleStates?.name?.visible !== false) ?? []
  const extra = typeof bound === 'string' ? bound : undefined
  const needsExtra = readable && !!extra && !!boards.data && !visible.some(row => row.id === extra)
  const selected = useQuery({
    ...quiet, queryKey: ['crm', 'task-catalog', subject, 'TaskBoard', extra, 'name'],
    enabled: needsExtra,
    queryFn: ({ signal }) => getRecordFields('TaskBoard', extra!, ['name'], csrfToken, signal),
  })
  if (needsExtra && selected.isSuccess && selected.data.ruleStates?.name?.visible !== false) {
    visible.push(selected.data)
  }
  // An inaccessible legacy binding may be omitted. A temporary failure
  // must not turn the available boards or task types into a partial list.
  const failed = [boards, list, needsExtra && !listAccessLost(selected.error) ? selected : undefined]
    .find(result => result?.isError)
  return { byList, crmObject, owner, list, boards, boardsKey, visible, selected, failed }
}
