import { Temporal } from 'temporal-polyfill'
import { z } from 'zod'
import { temporalIssue } from '../ui/calendar-values'
import { checkInput } from '../ui/feedback/validation'
import { label, options, type Schema } from './schema'

export type Attribute = {
  key: string; kind: string; title: string; ops: string[]; items: Record<string, string>; collection?: boolean
  target?: string; canFollow?: boolean; linked?: boolean
}
type Rule = {
  kind: 'rule'; attr: Attribute; op: string; values: string[]
  unselected?: boolean; leftFx?: boolean; leftExpression?: string
  rightField?: Attribute; rightFx?: boolean; rightExpression?: string; context?: ContextValue
}
const periods = ['currentWeek', 'currentMonth', 'currentQuarter', 'currentYear',
  'previousWeek', 'previousMonth', 'previousQuarter', 'previousYear'] as const
const parameter = z.discriminatedUnion('context', [
  z.strictObject({ context: z.literal('actor') }),
  z.strictObject({ context: z.literal('now') }),
  z.strictObject({ context: z.enum(['today', ...periods]), timeZone: z.string().min(1).max(96).refine(zone => {
    try {
      return !!new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone
    } catch { return false }
  }).optional() }),
])
export type ContextValue = z.infer<typeof parameter>

export function contextChoices({ attr, op, leftFx }: Rule): ContextValue[] {
  if (leftFx || attr.collection || op === 'isNull' || list(op)) return []
  if (op === 'has') return attr.target === 'User' ? [{ context: 'actor' }] : []
  if (attr.kind !== 'date' && attr.kind !== 'datetime') return []
  // An omitted zone always means UTC. A viewer's calendar preferences
  // affect literal editing, never the meaning of a shared predicate.
  const choices: ContextValue[] = [attr.kind === 'date' ? { context: 'today' } : { context: 'now' }]
  if (op === 'eq' || op === 'ne') choices.push(...periods.map(context => ({ context })))
  return choices
}

export type Draft = { id: string; negated: boolean } & (
  | Rule
  | { kind: 'group'; op: 'and' | 'or'; args: Draft[] }
  | { kind: 'saved'; original: object }
)
const supported = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'notContains', 'oneOf', 'notOneOf', 'isNull'])
export const list = (op: string) => op === 'oneOf' || op === 'notOneOf'
export const empty = (attr: Attribute) => attr.kind === 'boolean' ? 'false' : ''
const node = () => ({ id: crypto.randomUUID(), negated: false })
export const rule = (attr: Attribute): Extract<Draft, Rule> => ({ ...node(), kind: 'rule', attr, op: attr.ops[0], values: [empty(attr)] })
export const group = (args: Draft[], op: 'and' | 'or' = 'and'): Draft => ({ ...node(), kind: 'group', op, args })

export function attributes(schema: Schema) {
  const result = new Map<string, Attribute>()
  for (const [name, field] of Object.entries(schema.fields)) {
    const title = label(name, field)
    for (const attr of field.attributes) {
      const ops = attr.operators?.filter(op => supported.has(op)) ?? []
      if (ops.length) {
        const items = attr.filterTargets?.map(key => [key, key])
          ?? (field.settings?.allowCustomOptions ? [] : options(field).map(item => [item.key, item.label]))
        result.set(attr.key, { key: attr.key, ops, collection: attr.kind.endsWith('[]'),
          kind: attr.filterTargets ? 'objectType' : attr.kind.replace(/\[\]$/, ''), items: Object.fromEntries(items),
          title: title + (field.attributes.length > 1 ? ' · ' + attr.key : '') })
      }
      // Membership uses the relation's logical name, not its storage attribute.
      if (attr.operators?.includes('has')) {
        const targets = field.relation === 'parent' || field.relation === 'parents' ? field.targets ?? [] : ['']
        for (const target of targets) {
          const key = target ? name + ':' + target : name
          const object = target || (field.targets?.length === 1 ? field.targets[0] : undefined)
          const canFollow = schema.maxHops > 0 && !!object && !field.multiple && (field.relation === 'one' || field.relation === 'parent')
          result.set(key, { key, kind: 'uuid', title: target ? title + ' · ' + target : title,
            ops: ['has'], items: {}, target: object, canFollow })
        }
      }
    }
  }
  return result
}

const fxOps = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'isNull'])
const numeric = (attr: Attribute) => attr.kind === 'integer' || attr.kind === 'decimal'
export function allowFx(attr: Attribute, op: string) {
  return !attr.collection && !attr.linked && attr.kind !== 'objectType' && fxOps.has(op)
}

export function compatible({ attr, op, leftFx }: Rule, target: Attribute) {
  if (op === 'has' || op === 'isNull') return false
  if (target.linked) return !list(op) && !attr.collection
  if (target.ops[0] === 'has' || !!target.collection !== list(op)) return false
  return attr.kind === target.kind || !!leftFx && numeric(attr) && numeric(target)
}

export function hasFormula(draft?: Draft): boolean {
  if (draft?.kind === 'group') return draft.args.some(hasFormula)
  return draft?.kind === 'rule' && (!!draft.leftFx || !!draft.rightFx)
}

// Fx promotes integer operands to exact decimal values. Keep the literal
// text in the editor even while another representation is active.
export function literalType(rule: Rule) {
  return rule.leftFx && numeric(rule.attr) ? { ...rule.attr, kind: 'decimal' } : rule.attr
}

// Keep incomplete local input editable. Only a valid, unambiguous time
// becomes an instant, accepted by the same codec as a saved condition.
export function parseFilterTime(text: string, zone: string) {
  if (!text || temporalIssue('datetime', text)) return text
  try {
    return Temporal.PlainDateTime.from(text).toZonedDateTime(zone, { disambiguation: 'reject' }).toInstant().toString()
  } catch {
    return text
  }
}

export function operand(attr: Attribute, text: string) {
  const { kind, items } = attr
  if (!text || Object.keys(items).length && !Object.hasOwn(items, text)) return
  if (kind === 'integer' || kind === 'duration' || kind === 'decimal') {
    const parsed = checkInput({ type: kind }, text)
    if (parsed.status === 'ok' && (typeof parsed.value === 'number' || typeof parsed.value === 'string')) return parsed.value
    return
  }
  if (kind === 'boolean') return text === 'true' ? true : text === 'false' ? false : undefined
  if (kind === 'date') return z.iso.date().safeParse(text).data
  if (kind === 'datetime') return z.iso.datetime({ offset: true }).safeParse(text).data
  if (kind === 'uuid') return z.guid().lowercase().safeParse(text).data
  return text
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

// A saved comparison has passed the per-reader query check. Keep its exact
// one-hop operand and null tests without inventing target types or loading
// every related schema when opening a list.
function linkedAttribute(path: string, fields: Map<string, Attribute>): Attribute | undefined {
  const [link, key, extra] = path.split('.')
  const origin = fields.get(link)
  if (origin?.canFollow && key && extra === undefined && /^[a-z][A-Za-z0-9]{0,127}$/.test(key)) {
    return { linked: true, key: path, title: origin.title + ' → ' + key, kind: 'unknown', ops: ['isNull'], items: {} }
  }
}

export function restore(value: object, fields: Map<string, Attribute>): Draft {
  // Only restore editable shapes that round-trip exactly. Unknown paths
  // and operand formats survive edits to sibling conditions in saved views.
  const saved: Draft = { ...node(), kind: 'saved', original: value }
  if (!isObject(value)) return saved
  const { op, args, field } = value
  const size = Object.keys(value).length
  if (size === 2 && Array.isArray(args) && args.length && args.every(isObject)) {
    if (op === 'and' || op === 'or') return group(args.map(arg => restore(arg, fields)), op)
    if (op === 'not' && args.length === 1) {
      const child = restore(args[0], fields)
      if (!child.negated) return { ...child, negated: true }
    }
  }
  if (typeof op !== 'string' || size !== (op === 'isNull' ? 2 : 3)) return saved
  const left = typeof value.expr === 'string' ? value.expr : undefined
  // Recover the literal editor's kind from a local operand. Unknown paths,
  // source cards and unrecognized shapes stay opaque, including on re-save.
  const attr = typeof field === 'string' ? fields.get(field) ?? (op === 'isNull' && linkedAttribute(field, fields)) : left?.match(/[a-zA-Z_][\w.:]*/g)
    ?.map(key => fields.get(key)).find(item => item && allowFx(item, op) && item.ops.includes(op))
  if (!attr || !attr.ops.includes(op) || !('field' in value || 'expr' in value) ||
      ('field' in value && 'expr' in value) || (left !== undefined && !allowFx(attr, op))) return saved
  const draft = { ...rule(attr), op, leftFx: left !== undefined, leftExpression: left }
  if (op === 'isNull') return draft
  if (!('value' in value)) return saved
  if (isObject(value.value)) {
    // Keep dynamic comparisons intact. The query service supplies the reader
    // and clock at evaluation time, including on a later use of this preset.
    if ('context' in value.value && !left && !attr.collection && !list(op)) {
      const { data } = parameter.safeParse(value.value)
      if (data && contextChoices(draft).some(item => item.context === data.context)) return { ...draft, context: data }
      return saved
    }
    if (Object.keys(value.value).length !== 1) return saved
    const { field, expr } = value.value
    const target = typeof field === 'string' && (fields.get(field) ?? (!left && linkedAttribute(field, fields)))
    if (target && compatible(draft, target)) return { ...draft, rightField: target }
    if (typeof expr === 'string' && expr.trim() && allowFx(attr, op)) return { ...draft, rightFx: true, rightExpression: expr }
    return saved
  }
  const raw = list(op) ? value.value : [value.value]
  if (!Array.isArray(raw) || !raw.length ||
    raw.some(item => !['boolean', 'string', 'number'].includes(typeof item) || operand(literalType(draft), String(item)) !== item)) return saved
  return { ...draft, values: raw.map(String) }
}

export function encode(draft: Draft): object | undefined {
  let condition: object
  if (draft.kind === 'saved') condition = draft.original
  else if (draft.kind === 'group') {
    const args = draft.args.map(encode)
    if (args.includes(undefined)) return
    condition = { op: draft.op, args }
  } else {
    const { attr, op } = draft
    if (!attr.ops.includes(op)) return
    if (draft.leftFx) {
      if (!draft.leftExpression?.trim() || !allowFx(attr, op)) return
      condition = { expr: draft.leftExpression, op }
    } else {
      if (draft.unselected) return
      condition = { field: attr.key, op }
    }
    if (op !== 'isNull' && draft.rightFx) {
      if (!draft.rightExpression?.trim() || !allowFx(attr, op)) return
      condition = { ...condition, value: { expr: draft.rightExpression } }
    } else if (op !== 'isNull' && draft.context) {
      if (!contextChoices(draft).some(item => item.context === draft.context?.context)) return
      condition = { ...condition, value: draft.context }
    } else if (op !== 'isNull' && draft.rightField) {
      if (!compatible(draft, draft.rightField)) return
      condition = { ...condition, value: { field: draft.rightField.key } }
    } else if (op !== 'isNull') {
      const values = draft.values.map(text => operand(literalType(draft), text))
      if (values.includes(undefined)) return
      condition = { ...condition, value: list(op) ? values : values[0] }
    }
  }
  return draft.negated ? { op: 'not', args: [condition] } : condition
}

export function fits(value: object) {
  let count = 0
  function visit(expr: object, depth: number): boolean {
    // The server compiles a calendar period to a pair of ordered comparisons.
    const operand = 'value' in expr && expr.value
    if (isObject(operand) && periods.some(period => period === operand.context)) {
      count += 2
      depth++
    }
    if (++count > 64 || depth > 10) return false
    return !('args' in expr && Array.isArray(expr.args)) || expr.args.every(arg => !isObject(arg) || visit(arg, depth + 1))
  }
  return visit(value, 1) && new TextEncoder().encode(JSON.stringify(value)).length <= 16 * 1024
}

export type Preset = { id: string; version: number; name: string; filter: object }

export function hasOpaque(draft: Draft): boolean {
  return draft.kind === 'saved' || draft.kind === 'group' && draft.args.some(hasOpaque)
}

// Only the predicate participates. A preset's sort and column projection
// belong to its own tab and never alter the current record selection.
export function filterPresets(schema: Schema, items: (Omit<Preset, 'filter'> & { filter?: object })[]): Preset[] {
  const fields = attributes(schema)
  return items.flatMap(({ id, version, name, filter }) =>
    filter && fits(filter) && !hasOpaque(restore(filter, fields)) ? [{ id, version, name, filter }] : [])
}

export function combineFilter(manual: object | undefined, active: Preset[]) {
  const args = active.map(item => item.filter)
  if (manual) args.unshift(manual)
  return conjunction(args)
}

export function conjunction(args: object[]): object | undefined {
  return args.length > 1 ? { op: 'and', args } : args[0]
}

// Never split OR, NOT or an object containing unrecognized properties.
export function terms(value?: object): object[] {
  if (!value) return []
  if (isObject(value) && Object.keys(value).length === 2 && value.op === 'and' &&
    Array.isArray(value.args) && value.args.length && value.args.every(isObject)) return value.args
  return [value]
}
