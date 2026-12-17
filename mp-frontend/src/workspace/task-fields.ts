import { z } from 'zod'
import type { Schema } from './schema'

export type TaskFieldContext = {
  listId?: string
  boardId?: string
  crmObject?: string
  inbox?: boolean
}

export function taskFieldContext(scope: string, boardId?: string): TaskFieldContext {
  if (scope === 'inbox') return { inbox: true, boardId }
  if (scope.startsWith('crm-')) return { crmObject: scope.slice(4), boardId }
  return z.guid().safeParse(scope).success ? { listId: scope, boardId } : { boardId }
}

// Scopes narrow the authorized field set. A hidden or unrecognized scope
// must never turn a private list's field into a global display choice.
export function taskFieldAvailable(scope: string | undefined, context: TaskFieldContext) {
  if (scope === undefined || scope === 'all') return true
  if (scope === 'inbox') return !!context.inbox
  if (context.listId && scope === 'list:' + context.listId) return true
  if (context.boardId && scope === 'board:' + context.boardId) return true
  return !!context.crmObject && scope === 'crm:' + context.crmObject
}

export function taskFieldSchema(schema: Schema, context: TaskFieldContext): Schema {
  if (schema.object !== 'Task' || !schema.taskFieldScopes) return schema
  const { taskFieldScopes: scopes } = schema
  const fields = { ...schema.fields }
  for (const key of Object.keys(fields)) {
    const [root, child] = key.split('.')
    // A linked task can belong to a different list or board than the owner.
    const linkedTask = child && schema.fields[root]?.targets?.[0] === 'Task'
    if (!taskFieldAvailable(scopes[root], context) || linkedTask && !taskFieldAvailable(scopes[child], {})) delete fields[key]
  }
  return { ...schema, fields }
}
