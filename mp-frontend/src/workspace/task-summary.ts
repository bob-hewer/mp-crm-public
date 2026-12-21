import { Temporal } from 'temporal-polyfill'
import type { RecordRow, RecordValues } from '../records'
import { startOfCalendarWeek } from '../ui/calendar-values'
import { boardFields, boardPreset, lanes, type Lane } from './board-model'
import { valueFields, type Schema } from './schema'
import type { WeekStart } from './task-lists'
import { canPlanTaskField, editableTaskField, type TaskGrant } from './task-model'

// Use the protected start field as the preference key, even when only the
// deadline is visible. This cannot shadow a custom enum called "weekday".
export function taskGroupings(schema: Schema) {
  const visible = new Set(valueFields(schema))
  const keys: string[] = []
  const status = schema.fields.status
  if (visible.has('status') && status.type === 'enum' && Array.isArray(status.settings?.options)) keys.push('status')
  if (visible.has('start') || visible.has('deadline')) keys.push('start')
  if (visible.has('assignee') && schema.fields.assignee.attributes.some(attr => attr.role === 'name')) keys.push('assignee')
  return [...keys, ...boardFields(schema).filter(name => name !== 'status')]
}

export function taskGroupingProjection(schema: Schema, group: string) {
  const visible = new Set(valueFields(schema))
  const fields = group === 'start' ? ['start', 'deadline'] : [group]
  return fields.filter(name => visible.has(name))
}

function localDate(value: unknown, timeZone: string) {
  if (typeof value !== 'string' || !value) return
  try {
    // Calendar dates have no time zone. Only an instant changes its day
    // when the user's zone changes.
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? Temporal.PlainDate.from(value) :
      Temporal.Instant.from(value).toZonedDateTimeISO(timeZone).toPlainDate()
  } catch {
    return
  }
}

// Preserve wall time when moving between local dates, including across DST.
// A task coming out of the backlog has no prior time to retain.
export function deadlineForDay(day: string, timeZone: string, previous: unknown) {
  if (day === 'undated') return null
  const date = Temporal.PlainDate.from(day)
  const plainTime = typeof previous === 'string' && previous.length > 10 ?
    Temporal.Instant.from(previous).toZonedDateTimeISO(timeZone).toPlainTime() : '23:59'
  return date.toZonedDateTime({ timeZone, plainTime }).toInstant().toString()
}

// The workspace returns an explicit null for a readable, empty relation.
// A withheld ID or caption cannot establish a safe assignment destination.
export function taskAssignee(row: RecordRow) {
  if (row.ruleStates?.assignee?.visible === false || row.relationAccess?.assignee?.canOpen === false) return
  const { assigneeId: id, assigneeName: name } = row.values
  if (id === null && name == null) return null
  if (typeof id === 'string' && id && typeof name === 'string' && name.trim()) return { id, name }
}

export function canReassignTask(schema: Schema, row: RecordRow, grant?: TaskGrant) {
  return taskAssignee(row) !== undefined && !!grant?.actions.includes('assign') && canPlanTaskField(schema, row, grant, 'assigneeId')
}

type SummaryLane = Lane & { id: string; records: RecordRow[]; initial?: RecordValues }
type Summary = {
  schema: Schema; group: string; scope: string; rows: RecordRow[]
  timeZone: string; weekStart: WeekStart; locale: string; b: (key: string) => string
  columns?: { id: string; label?: string }[]
  order?: (string | null)[]; today?: Temporal.PlainDate
}

export function taskSummaryLanes({ schema, group, scope, rows, timeZone, weekStart, locale, b, order, columns: headers,
  today = Temporal.Now.plainDateISO(timeZone) }: Summary) {
  const columns = new Map<string, SummaryLane>()
  function add(id: string, label: string, initial?: RecordValues, lane?: Lane) {
    const column: SummaryLane = { value: id, active: true, ...lane, id, label, initial, records: [] }
    columns.set(id, column)
    return column
  }
  const weekBeginning = () => weekStart === 'today' ? today : startOfCalendarWeek(today, weekStart)
  if (group === 'deadline') {
    const beginning = weekBeginning()
    const visible = taskGroupingProjection(schema, group).length > 0
    const create = visible && editableTaskField(schema, 'deadline', true)
    for (let i = 0; i < 7; i++) {
      const date = beginning.add({ days: i })
      const matches = scope === 'today' ? date.equals(today) : scope !== 'overdue' || Temporal.PlainDate.compare(date, today) < 0
      const initial = create && matches ? { deadline: deadlineForDay(date.toString(), timeZone, null) } : undefined
      add(date.toString(), date.toLocaleString(locale, { weekday: 'short', month: 'short', day: 'numeric' }), initial)
    }
    const undated = add('undated', b('noDeadline'), create && !['week', 'today', 'overdue'].includes(scope) ? { deadline: null } : undefined)
    for (const row of visible ? rows : []) {
      if (row.ruleStates?.deadline?.visible === false) continue
      const { deadline } = row.values
      if (deadline === null) undated.records.push(row)
      else {
        const date = localDate(deadline, timeZone)
        if (date) columns.get(date.toString())?.records.push(row)
      }
    }
    // Dates always stay in chronological order, regardless of board preferences.
    return [...columns.values()]
  }
  if (group === 'start') {
    const beginning = weekBeginning()
    const scheduled = ['start', 'end', 'allDay'].every(name => editableTaskField(schema, name, true))
    for (let i = 0; i < 7; i++) {
      const date = beginning.add({ days: i })
      const name = date.toLocaleString(locale, { weekday: 'long' })
      const start = date.toZonedDateTime(timeZone)
      // Only a bounded date filter gives a weekday a unique calendar date.
      const initial = scheduled && (scope === 'week' || scope === 'today' && date.equals(today)) ?
        { start: start.toInstant().toString(), end: start.add({ days: 1 }).toInstant().toString(), allDay: true } : undefined
      add(String(date.dayOfWeek), name.charAt(0).toLocaleUpperCase(locale) + name.slice(1), initial)
    }
    const undated = add('undated', b('undated'), ['week', 'today', 'overdue'].includes(scope) ? undefined : {})
    const fields = taskGroupingProjection(schema, group)
    for (const row of rows) {
      let day: number | undefined
      for (const field of fields) {
        if (row.ruleStates?.[field]?.visible !== false) day = localDate(row.values[field], timeZone)?.dayOfWeek
        if (day) break
      }
      const column = columns.get(String(day)) ?? undated
      column.records.push(row)
    }
  } else if (group === 'assignee') {
    const assignable = editableTaskField(schema, 'assignee', true)
    const unassigned = add('unassigned', b('unassigned'), assignable && scope !== 'inbox' && scope !== 'mine' ?
      { assigneeId: null } : undefined)
    // The shared page budget can leave a distant assignee column with a
    // count but no loaded card until it scrolls into view.
    for (const { id, label } of headers ?? []) {
      if (id === 'unavailable') add(id, b('columnUnavailable'))
      else if (label) add(id, label, assignable ? { assigneeId: id } : undefined)
    }
    for (const row of rows) {
      const assignee = taskAssignee(row)
      if (assignee === undefined) {
        const unavailable = columns.get('unavailable') ?? add('unavailable', b('columnUnavailable'))
        unavailable.records.push(row)
        continue
      }
      if (assignee === null) {
        unassigned.records.push(row)
        continue
      }
      const { id, name } = assignee
      const column = columns.get(id) ?? add(id, name, assignable ? { assigneeId: id } : undefined)
      column.records.push(row)
    }
    const people = [...columns.values()].filter(column => column !== unassigned)
    columns.clear()
    for (const person of people.sort((a, b) => a.label.localeCompare(b.label, locale))) columns.set(person.id, person)
    columns.set(unassigned.id, unassigned)
  } else {
    for (const lane of lanes(schema.fields[group], b)) {
      add(lane.value === null ? 'missing' : 'option:' + lane.value, lane.label, boardPreset(schema, group, lane), lane)
    }
    const missing = columns.get('missing')!
    for (const row of rows) {
      const value = row.ruleStates?.[group]?.visible === false ? undefined : row.values[group]
      const column = typeof value === 'string' ? columns.get('option:' + value) ?? missing : missing
      column.records.push(row)
    }
  }
  const ordered: SummaryLane[] = []
  for (const key of order ?? []) {
    if (key === null) continue
    const column = columns.get(key)
    if (column) ordered.push(column)
    columns.delete(key)
  }
  return [...ordered, ...columns.values()]
}
