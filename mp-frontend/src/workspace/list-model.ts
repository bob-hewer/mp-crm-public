import { titleKey } from './board-model'
import type { ViewSettings } from './record-view-settings'
import { listFields, priorityKey, type Schema } from './schema'

export type ListFields = NonNullable<ViewSettings['listFields']>

// Order in each row starts at the right edge. An explicitly empty row
// remains empty even if a new field becomes available in the schema.
export function listModel(schema: Schema, settings?: ListFields) {
  const available = listFields(schema)
  const title = titleKey(schema)
  // Tags have a dedicated slot. The schema must authorize the system field,
  // but the table column selection does not control this presentation.
  const tags = schema.tagField && schema.fields[schema.tagField]?.type === 'multi_enum' ? schema.tagField : undefined
  const stage = schema.object === 'Task' ? 'status' : schema.pipelines?.[0]?.field
  const status = stage && available.includes(stage) ? stage : undefined
  const choices = available.filter(key => key !== title && key !== tags && key !== status)
  const priority = priorityKey(schema)
  const leading = priority ? [priority] : []
  const defaults = schema.object === 'Task'
    ? { top: [...leading, 'assignee'], bottom: ['deadline', 'list'] }
    : { top: leading, bottom: [] }
  const selected = settings ?? defaults
  const remaining = new Set(choices)
  const top = selected.top.filter(key => remaining.delete(key)).slice(0, 2)
  const bottom = selected.bottom.filter(key => remaining.delete(key)).slice(0, 2)
  return { title, tags, status, priority, choices, top, bottom }
}

export function listProjection(schema: Schema, settings: ViewSettings) {
  const { title, tags, status, top, bottom } = listModel(schema, settings.listFields)
  const second = settings.layout === 'singleLine' ? [] : [tags, ...bottom]
  const outcome = schema.object === 'Task' && listFields(schema).includes('outcome') ? 'outcome' : undefined
  const fields = [title, status, ...top, ...second, outcome].filter((key): key is string => !!key)
  // A list can still open records by ID when the title field is unavailable.
  return fields.length ? [...new Set(fields)] : listFields(schema).slice(0, 1)
}
