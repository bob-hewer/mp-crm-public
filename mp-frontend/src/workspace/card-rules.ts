import type { RecordRow, RecordValues } from '../records'
import { compileFilter, type Attribute, type Match } from './local-filter'
import { options, relationCreationAllowed, type Schema } from './schema'

type Row = Pick<RecordRow, 'values' | 'ruleStates'>
type States = NonNullable<Row['ruleStates']>
type Update = (states: States, current: Row, saved: Row) => void

// The schema only exposes predicates that are safe across all rows.
// Unknown operands leave the corresponding server hint untouched.
export function cardRules(schema: Schema, draft: boolean) {
  const attributes = new Map<string, Attribute>()
  const serverInputs = new Set<string>()
  for (const [name, field] of Object.entries(schema.fields)) {
    if (field.previewRules) {
      serverInputs.add(name)
      for (const { key } of field.attributes) serverInputs.add(key)
    }
    if (field.multiple || field.calculated || field.relation) continue
    for (const { key, kind, operators } of field.attributes) attributes.set(key, { name, kind, operators })
  }
  attributes.set('$persisted', { name: '$persisted', kind: 'boolean', operators: ['eq', 'ne'] })
  const dependencies = new Set<string>()
  const compile = (args: object[]): Match | undefined =>
    args.length ? compileFilter({ op: 'and', args }, attributes, dependencies, true) : () => true
  const updates: Update[] = []
  for (const [name, field] of Object.entries(schema.fields)) {
    const { rules, settings, optionRules } = field
    const base = { visible: settings?.visible !== false, required: settings?.required === true,
      editable: settings?.editability !== 'read_only', allowCreateRelation: relationCreationAllowed(settings?.allowCreateRelation) }
    const writable = (draft ? field.create : field.update) && !field.calculated && settings?.editability !== 'api_only'
    for (const key of ['visible', 'required', 'editable', 'allowCreateRelation'] as const) {
      const args = rules?.[key]
      if (!args?.length) continue
      const match = compile(args)
      if (!match) continue
      updates.push((states, current) => {
        const result = match(current)
        if (result === undefined) return
        states[name] = { ...states[name], [key]: base[key] !== result && (key !== 'editable' || writable) }
      })
    }
    if (!optionRules?.length) continue
    const active = options(field).filter(item => item.active).map(item => item.key)
    const choices = optionRules.map(({ conditions, input, optionKeys }) => ({
      match: compile(conditions), persisted: input === 'persisted', allowed: active.filter(key => optionKeys.includes(key)),
    }))
    updates.push((states, current, saved) => {
      let optionKeys = active
      for (const { match, persisted, allowed } of choices) {
        if (persisted && draft) continue
        const result = match?.(persisted ? saved : current)
        if (result === undefined) return
        if (result) {
          optionKeys = allowed
          break
        }
      }
      states[name] = { ...states[name], optionKeys }
    })
  }
  function project<T extends Row>(row: T, changes?: RecordValues): T {
    if (!updates.length) return row
    const ruleStates = { ...row.ruleStates }
    const current = { values: { ...row.values, ...changes, $persisted: !draft } }
    for (const update of updates) update(ruleStates, current, { values: row.values })
    return { ...row, ruleStates }
  }
  return { project, dependencies, serverInputs }
}
