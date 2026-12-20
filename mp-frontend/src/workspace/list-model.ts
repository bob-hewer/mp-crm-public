import type { RecordRow } from '../records'
import { columnTotal, lanes, quantity, titleKey } from './board-model'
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

// Lists group the loaded projection. They don't need the server filter
// operators that a board needs to request each column separately.
export function listGroupFields(schema: Schema) {
  return listBadgeFields(schema).filter(key => {
    const field = schema.fields[key]
    return field.attributes.length === 1 && field.attributes[0].key === key && options(field).length > 0
  })
}

export function listSumFields(schema: Schema) {
  return listFields(schema).filter(key => !key.includes('.') && columnTotal(schema.fields[key])?.operations.includes('sum'))
}

// Use the table's field policy and number format. A server aggregate covers
// all matches, so calculate this subtotal over the loaded, deduplicated rows.
function groupSum(schema: Schema, key: string, locale: string) {
  if (!listSumFields(schema).includes(key)) return
  const field = schema.fields[key]
  const { attr, unit } = columnTotal(field)!
  const currency = field.attributes.find(item => item.role === 'currency')?.key
  return (records: readonly RecordRow[]) => {
    let total = 0n
    let scale = 0
    let filled = false
    for (const row of records) {
      const raw = row.values[attr.key]
      if (row.ruleStates?.[key]?.visible === false || raw == null) continue
      if (currency && row.values[currency] != null && row.values[currency] !== unit) return
      if (typeof raw !== 'string' && !Number.isSafeInteger(raw)) return
      const parts = /^(-?\d+)(?:\.(\d+))?$/.exec(String(raw))
      if (!parts) return
      // Keep decimal coefficients at the greatest scale seen so far.
      const [, whole, fraction = ''] = parts
      if (fraction.length > scale) {
        total *= 10n ** BigInt(fraction.length - scale)
        scale = fraction.length
      }
      total += BigInt(whole + fraction.padEnd(scale, '0'))
      filled = true
    }
    if (!filled) return
    const digits = (total < 0n ? -total : total).toString().padStart(scale + 1, '0')
    const value = scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits
    return quantity((total < 0n ? '-' : '') + value, unit, locale, '')
  }
}

export function listGrouping(schema: Schema, key: ViewSettings['listGroupBy'], empty: string, unavailable: string,
  sum?: { field: string; locale: string }) {
  if (!key || !listGroupFields(schema).includes(key)) return
  const groups = lanes(schema.fields[key], () => empty)
  const byValue = new Map(groups.map((lane, index) => [lane.value, {
    id: key + (lane.value === null ? ':empty' : ':option:' + lane.value), index, label: lane.label, color: lane.color,
  }]))
  const unknown = { id: key + ':unknown', index: groups.length, label: unavailable, color: undefined }
  const group = (row: RecordRow) => {
    const value = row.ruleStates?.[key]?.visible === false ? null : row.values[key]
    return byValue.get(typeof value === 'string' ? value : null) ?? unknown
  }
  return {
    key: (row: RecordRow) => group(row).id,
    compare: (a: RecordRow, b: RecordRow) => group(a).index - group(b).index,
    heading: (row: RecordRow) => group(row).label,
    color: (row: RecordRow) => group(row).color,
    summary: sum && groupSum(schema, sum.field, sum.locale),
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
  const sum = group && settings.listGroupSum && listSumFields(schema).includes(settings.listGroupSum) ? settings.listGroupSum : undefined
  const fields = [title, status, endBadge, ...top, ...second, group, sum].filter((key): key is string => !!key)
  // A list can still open records by ID when the title field is unavailable.
  return fields.length ? [...new Set(fields)] : listFields(schema).slice(0, 1)
}
