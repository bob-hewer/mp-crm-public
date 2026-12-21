import { expect, it } from 'vitest'
import { canGroupBoard, creationTypes, fieldProblem, newField, normalizeViewBindings } from './builder-model'

it('preserves saved single-choice Kanban bindings, including extensible catalogs', () => {
  expect(canGroupBoard({ type: 'boolean' })).toBe(false)
  expect(canGroupBoard({ type: 'multi_enum' })).toBe(false)
  expect(canGroupBoard({ type: 'enum', settings: { allowCustomOptions: true } })).toBe(true)
  expect(canGroupBoard({ type: 'enum' })).toBe(true)
})

it('keeps calendar bindings when archived fields are absent from the active view', () => {
  const fields = { phase: { type: 'multi_enum' },
    from: { type: 'datetime', settings: { archived: true } }, due: { type: 'datetime' } }
  const settings = { kanbanEnabled: false, kanbanField: 'phase', kanbanCreateInOptions: ['a'],
    calendarEnabled: false, scheduleStartField: 'from', taskDeadlineField: 'due' }
  normalizeViewBindings({ fields, settings })
  expect(settings).toEqual({ kanbanEnabled: false, calendarEnabled: false, scheduleStartField: 'from', taskDeadlineField: 'due' })
})

it('groups related field types and keeps contact channels and links out of Add field', () => {
  const keys = ['short_text', 'long_text', 'multi_phone', 'email', 'phone', 'multi_email', 'contact', 'multi_contact',
    'relation', 'relation_many', 'parent', 'string_array', 'checklist', 'enum', 'multi_enum', 'url', 'multi_url']
  const types = keys.map(key => ({ key, instanceOpen: true }))
  expect(creationTypes(types, false)).toEqual(['short_text', 'string_array', 'checklist', 'long_text', 'email', 'multi_email',
    'phone', 'multi_phone', 'url', 'multi_url', 'enum', 'multi_enum'])
  expect(creationTypes(types, true)).toEqual(['relation', 'relation_many', 'parent'])
  expect(creationTypes([{ key: 'checklist', instanceOpen: false }], false)).toEqual([])
})

it('reserves all standard calendar fields before a custom field can enter the draft', () => {
  for (const key of ['scheduleStart', 'scheduleEnd', 'scheduleDuration', 'scheduleAllDay', 'scheduleDeadline']) {
    const field = { ...newField(), key, label: 'Meeting' }
    expect(fieldProblem(field, [], new Set(), new Map())).toBe('reservedField')
  }
})
