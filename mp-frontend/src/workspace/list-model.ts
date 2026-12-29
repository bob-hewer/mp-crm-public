import { decimalTotal } from './decimal-total'
import type { RecordRow } from '../records'
import { columnTotal, lanes, quantity, titleKey } from './board-model'
import type { ViewSettings } from './record-view-settings'
import { taskTimerFields } from './card-schedule'
import { listFields, options, priorityKey, scheduleKey, type Schema } from './schema'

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
    const values = []
    for (const row of records) {
      const raw = row.values[attr.key]
      if (row.ruleStates?.[key]?.visible === false || raw == null) continue
      if (currency && row.values[currency] != null && row.values[currency] !== unit) return
      values.push(raw)
    }
    const value = values.length && decimalTotal(values, 'sum')
    if (value) return quantity(value, unit, locale, '')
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
// Keep legacy slots in the settings document only. Neither they nor the
// legacy line count authorize a request for more fields or related objects.
export function listProjection(schema: Schema, settings: ViewSettings) {
  const title = titleKey(schema)
  const tags = schema.tagField && schema.fields[schema.tagField]?.type === 'multi_enum' ? schema.tagField : undefined
  const task = schema.object === 'Task' ? [priorityKey(schema), scheduleKey(schema), 'status', 'milestone', ...taskTimerFields]
    .filter(key => key && schema.fields[key]) : []
  const group = settings.listGroupBy && listGroupFields(schema).includes(settings.listGroupBy) ? settings.listGroupBy : undefined
  const sum = group && settings.listGroupSum && listSumFields(schema).includes(settings.listGroupSum) ? settings.listGroupSum : undefined
  const fields = [title, tags, ...task, group, sum].filter((key): key is string => !!key)
  // A list can still open records by ID when the title field is unavailable.
  return fields.length ? [...new Set(fields)] : listFields(schema).slice(0, 1)
}
