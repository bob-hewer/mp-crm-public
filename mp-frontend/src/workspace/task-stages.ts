import { useQuery } from '@tanstack/react-query'
import { queryRecords, recordRow, request, RecordRequestError, type RecordRow } from '../records'
import { quiet, useSubject, type Screen } from './runtime'
import { columnRules } from './ColumnRules'

export function useTaskColumnRules(schema: Screen['schema'], current?: string, stage?: RecordRow) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled: !!stage, queryKey: ['crm', 'taskStages', subject, current, stage?.id, stage?.version, schema.kanban],
    queryFn: async ({ signal }) => {
      if (!stage) throw new RecordRequestError(409)
      const row = recordRow.extend({ columnRules }).parse(await request('records/TaskStage/' + stage.id, { method: 'GET' }, signal))
      if (row.id !== stage.id || row.version !== stage.version) throw new RecordRequestError(409)
      return row.columnRules
    },
  })
}

export function stageOutcome(stage?: RecordRow) {
  if (!stage || stage.ruleStates?.outcome?.visible === false) return
  return typeof stage.values.outcome === 'string' ? stage.values.outcome : 'open'
}

// A partial page of columns would put tasks from later pages in "Unplaced".
// Keep the board and workflow picker on the same complete, ordered snapshot.
export function useTaskStages(boardId: string | undefined, csrfToken: string) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled: !!boardId, queryKey: ['crm', 'taskStages', subject, boardId],
    queryFn: async ({ signal }) => {
      const rows = new Map<string, RecordRow>()
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        const criteria = {
          fields: ['name', 'position', 'outcome', 'board', 'color'], filter: { field: 'board', op: 'has', value: boardId },
          sort: [{ field: 'position' }], limit: 200, cursor, includeAvatar: false, includeCover: false,
        }
        const page = await queryRecords('TaskStage', criteria, csrfToken, signal)
        for (const row of page.items) rows.set(row.id, row)
        cursor = page.nextCursor
        if (cursor && cursors.has(cursor)) throw new RecordRequestError(409)
        if (cursor) cursors.add(cursor)
      } while (cursor)
      return [...rows.values()]
    },
  })
}
