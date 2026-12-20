import type { RecordRow } from '../records'
import { lanes, titleKey } from './board-model'
import type { ViewSettings } from './record-view-settings'
import { displayKeys, listFields, options, priorityKey, scheduleKey, type Schema } from './schema'

export type ListFields = NonNullable<ViewSettings['listFields']>

export function listSlots(fields?: ListFields) {
  if (!fields) return []
  return [...fields.top, ...fields.bottom, ...fields.detail ? [fields.detail] : []]
}

export function listBadgeFields(schema: Schema, fields = listFields(schema)) {
  return fields.filter(key => {
    const field = schema.fields[key]
    return !key.includes('.') && field.type === 'enum' && !field.multiple
  })
}

// Lists group only the projected page. They don't need the server filter
// operators that a board needs to request each column separately.
export function listGroupFields(schema: Schema) {
  return listBadgeFields(schema).filter(key => {
    const field = schema.fields[key]
    return field.attributes.length === 1 && field.attributes[0].key === key && options(field).length > 0
  })
}

export function listGrouping(schema: Schema, key: ViewSettings['listGroupBy'], empty: string, unavailable: string) {
  if (!key || !listGroupFields(schema).includes(key)) return
  const groups = lanes(schema.fields[key], () => empty)
  const byValue = new Map(groups.map((lane, index) => [lane.value, {
    id: key + (lane.value === null ? ':empty' : ':option:' + lane.value), index, label: lane.label,
  }]))
  const unknown = { id: key + ':unknown', index: groups.length, label: unavailable }
  const group = (row: RecordRow) => {
    const value = row.ruleStates?.[key]?.visible === false ? null : row.values[key]
    return byValue.get(typeof value === 'string' ? value : null) ?? unknown
  }
  return {
    key: (row: RecordRow) => group(row).id,
    compare: (a: RecordRow, b: RecordRow) => group(a).index - group(b).index,
    heading: (row: RecordRow) => group(row).label,
  }
}

// Order in each row starts at the right edge. An explicitly empty row
// remains empty even if a new field becomes available in the schema.
export function listModel(schema: Schema, settings?: ListFields) {
  const available = listFields(schema)
  const title = titleKey(schema)
  // Tags have a dedicated slot. The schema must authorize the system field,
  // but the table column selection does not control this presentation.
  const tags = schema.tagField && schema.fields[schema.tagField]?.type === 'multi_enum' ? schema.tagField : undefined
  const stage = schema.object === 'Task' ? 'status' : schema.pipelines?.[0]?.field
  // Before badges and detail were configurable the stage and tags were
  // implicit. Only an explicit null turns either of those defaults off.
  const badges = listBadgeFields(schema, available)
  const badge = (key?: string | null) => key && badges.includes(key) ? key : undefined
  const status = badge(settings?.badge === undefined ? stage : settings.badge)
  const endBadge = badge(settings?.endBadge)
  const choices = available.filter(key => key !== title && key !== tags &&
    (settings?.badge !== undefined || key !== status) && schema.fields[key].type !== 'image')
  const priority = priorityKey(schema)
  const leading = priority ? [priority] : []
  const defaults = schema.object === 'Task'
    ? { top: [...leading, 'assignee'], bottom: [scheduleKey(schema) ?? 'deadline', 'list'] }
    : { top: leading, bottom: [] }
  const selected = settings ?? defaults
  const remaining = new Set(choices)
  const top = displayKeys(schema, selected.top).filter(key => remaining.delete(key)).slice(0, 2)
  const bottom = displayKeys(schema, selected.bottom).filter(key => remaining.delete(key)).slice(0, 2)
  const detailKey = settings?.detail === undefined ? tags : settings.detail
  const detail = detailKey && (detailKey === tags ? tags : displayKeys(schema, [detailKey]).find(key => remaining.has(key)))
  return { title, tags, status, endBadge, badges, priority, choices, top, bottom, detail }
}

export function listProjection(schema: Schema, settings: ViewSettings) {
  const { title, status, endBadge, detail, top, bottom } = listModel(schema, settings.listFields)
  const second = settings.layout === 'singleLine' ? [] : [detail, ...bottom]
  const group = settings.listGroupBy && listGroupFields(schema).includes(settings.listGroupBy) ? settings.listGroupBy : undefined
  const fields = [title, status, endBadge, ...top, ...second, group].filter((key): key is string => !!key)
  // A list can still open records by ID when the title field is unavailable.
  return fields.length ? [...new Set(fields)] : listFields(schema).slice(0, 1)
}
