import { Temporal } from 'temporal-polyfill'
import { z } from 'zod'
import { temporalIssue } from '../ui/calendar-values'
import { checkInput } from '../ui/feedback/validation'
import { label, options, type Schema } from './schema'

export type Attribute = {
  key: string; kind: string; title: string; ops: string[]; items: Record<string, string>; collection?: boolean
  target?: string; canFollow?: boolean; linked?: boolean; multiple?: boolean; source?: boolean
}
type TagInput = { fx: boolean; text: string; field?: Attribute; context?: ContextValue }
type Rule = {
  kind: 'rule'; attr: Attribute; op: string; values: string[]
  tagInputs?: (TagInput | undefined)[]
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
  if (leftFx || attr.collection || unary(op) || list(op)) return []
  if (op === 'has' || op === 'notHas') return attr.target === 'User' ? [{ context: 'actor' }] : []
  if (attr.kind !== 'date' && attr.kind !== 'datetime') return []
  // An omitted zone always means UTC. A viewer's calendar preferences
  // affect literal editing, never the meaning of a shared predicate.
  const choices: ContextValue[] = [attr.kind === 'date' ? { context: 'today' } : { context: 'now' }]
  if (wire(attr, op) === 'eq' || wire(attr, op) === 'ne') choices.push(...periods.map(context => ({ context })))
  return choices
}

export type TaskMatch = 'parentTask' | 'subtasks' | 'noParent' | 'noSubtasks'
export type Draft = { id: string } & (
  | Rule
  | { kind: 'group'; op: 'and' | 'or'; args: Draft[]; taskMatch?: TaskMatch }
  | { kind: 'saved'; original: object }
)
const supported = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'endsWith', 'notContains', 'oneOf', 'notOneOf', 'isNull'])
export const list = (op: string) => op === 'oneOf' || op === 'notOneOf'
export const empty = (attr: Attribute) => attr.kind === 'boolean' ? 'false' : ''
export const unary = (op: string) => op === 'isNull' || op === 'isNotNull'
const node = () => ({ id: crypto.randomUUID() })

// Negative choices are operators in the editor. Only the transport needs a
// unary node for predicates without a native negative spelling.
const negative = new Map([
  ['contains', 'notContains'], ['startsWith', 'notStartsWith'], ['endsWith', 'notEndsWith'],
  ['has', 'notHas'], ['isNull', 'isNotNull'],
])
const wrapped = new Map(Array.from(negative, ([positive, inverse]) => [inverse, positive]))
function wire(attr: Attribute, op: string) {
  if (op.startsWith('not:')) return op.slice(4)
  return attr.collection && op === 'notContains' ? op : wrapped.get(op) ?? op
}
function operators(keys: string[]) {
  return [...new Set(keys.flatMap(key => negative.has(key) ? [key, negative.get(key)!] : [key]))]
}

export const rule = (attr: Attribute): Extract<Draft, Rule> => ({ ...node(), kind: 'rule', attr, op: attr.ops[0], values: [empty(attr)] })
export const group = (args: Draft[], op: 'and' | 'or' = 'and'): Extract<Draft, { kind: 'group' }> => ({ ...node(), kind: 'group', op, args })

export function attributes(schema: Schema) {
  const result = new Map<string, Attribute>()
  for (const [name, field] of Object.entries(schema.fields)) {
    if (field.type === 'checklist' || field.component === 'checklist') continue
    const title = label(name, field)
    for (const attr of field.attributes) {
      if (schema.maxHops === 0 && (attr.filterTargets || attr.operators?.includes('has'))) continue
      const ops = operators(attr.operators?.filter(op => supported.has(op)) ?? [])
      // The record schema describes storage. Collection attributes can have
      // a scalar element kind or a JSON storage kind for a type discriminator.
      const collection = attr.kind.endsWith('[]') || !!attr.operators?.includes('notContains')
      if (ops.length && !attr.operators?.includes('has')) {
        const items = attr.filterTargets?.map(key => [key, key])
          ?? (field.settings?.allowCustomOptions ? [] : options(field).map(item => [item.key, item.label]))
        result.set(attr.key, { key: attr.key, ops, collection,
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
          const relationOps = ['has']
          if (!field.multiple) relationOps.push('oneOf', 'notOneOf')
          if (attr.operators.includes('isNull')) relationOps.push('isNull')
          result.set(key, { key, kind: 'uuid', title: target ? title + ' · ' + target : title,
            ops: operators(relationOps), items: {}, target: object, canFollow, multiple: field.multiple })
        }
      }
    }
  }
  return result
}

const fxOps = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'endsWith', 'isNull'])
const numeric = (attr: Attribute) => attr.kind === 'integer' || attr.kind === 'decimal'
export function allowFx(attr: Attribute, op: string) {
  return !attr.collection && !attr.ops.includes('has') && attr.kind !== 'unknown' && attr.kind !== 'objectType' && fxOps.has(wire(attr, op))
}

export function compatible({ attr, op, leftFx }: Rule, target: Attribute) {
  if (attr.ops.includes('has') || unary(op) || target.kind === 'unknown') return false
  if (target.ops.includes('has') && !target.multiple) return false
  if (!!(target.collection || target.multiple) !== list(op)) return false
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
    return { linked: true, key: path, title: origin.title + '.' + key, kind: 'unknown', ops: operators(['isNull']), items: {} }
  }
}

export function matchesRelatedTask(draft: Draft): boolean {
  return draft.kind === 'group' && (!!draft.taskMatch || draft.args.some(matchesRelatedTask))
}

export function restore(value: object, fields: Map<string, Attribute>, taskRelations = false): Draft {
  // Only restore editable shapes that round-trip exactly. Unknown paths
  // and operand formats survive edits to sibling conditions in saved views.
  const saved: Draft = { ...node(), kind: 'saved', original: value }
  if (!isObject(value)) return saved
  const { op, args, field } = value
  const size = Object.keys(value).length
  if (taskRelations && op === 'exists' && size === 3 && (field === 'parentTask' || field === 'subtasks') &&
      fields.get(field)?.target === 'Task' && Array.isArray(args) && args.length === 1 && isObject(args[0])) {
    const member = restore(args[0], fields)
    return { ...member.kind === 'group' ? member : group([member]), taskMatch: field }
  }
  if (size === 2 && Array.isArray(args) && args.length && args.every(isObject)) {
    if (op === 'and' || op === 'or') {
      const children = args.map(arg => restore(arg, fields, taskRelations))
      const first = children[0]
      if (op === 'or' && first.kind === 'rule' && first.attr.ops.includes('oneOf') && children.every(child =>
        child.kind === 'rule' && child.attr === first.attr && child.op === 'has' && !child.context)) {
        return { ...first, op: 'oneOf', values: children.flatMap(child => child.kind === 'rule' ? child.values : []) }
      }
      return group(children, op)
    }
    if (op === 'not' && args.length === 1) {
      return invert(restore(args[0], fields, taskRelations), value)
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
  if (attr.source || wire(attr, op) !== op || attr.ops.includes('has') && list(op)) return saved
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
    const { field, expr, source } = value.value
    const target = typeof source === 'string' ? fields.get('$source.' + source) :
      typeof field === 'string' && !field.startsWith('$') ? fields.get(field) : undefined
    if (target && compatible(draft, target)) return { ...draft, rightField: target }
    if (!target && typeof field === 'string' && !left && !list(op) && !attr.collection && op !== 'has') {
      const known = linkedAttribute(field, fields)
      if (known) return { ...draft, rightField: { ...known, kind: attr.kind } }
    }
    if (typeof expr === 'string' && expr.trim() && allowFx(attr, op)) return { ...draft, rightFx: true, rightExpression: expr }
    return saved
  }
  const raw = list(op) ? value.value : [value.value]
  if (!Array.isArray(raw) || !raw.length ||
    raw.some(item => !['boolean', 'string', 'number'].includes(typeof item) || operand(literalType(draft), String(item)) !== item)) return saved
  return { ...draft, values: raw.map(String) }
}

// Old saved filters may negate a whole group. Apply De Morgan without
// replacing NOT(>=) with <, which would drop rows with accessible nulls.
function invert(draft: Draft, original: object): Draft {
  if (draft.kind === 'group') {
    // Negate the existence test, keeping every operand on the same task.
    if (draft.taskMatch) {
      const inverse = { subtasks: 'noSubtasks', parentTask: 'noParent', noSubtasks: 'subtasks', noParent: 'parentTask' } as const
      return { ...draft, taskMatch: inverse[draft.taskMatch] }
    }
    const children = draft.args.map(child => invert(child, { op: 'not', args: [encode(child)] }))
    return group(children, draft.op === 'and' ? 'or' : 'and')
  }
  if (draft.kind === 'rule') {
    const { attr, op } = draft
    if (op.startsWith('not:')) return { ...draft, op: op.slice(4) }
    const native = new Map([['eq', 'ne'], ['ne', 'eq'], ['oneOf', 'notOneOf'], ['notOneOf', 'oneOf']])
    const inverse = negative.get(op) ?? wrapped.get(op) ?? native.get(op)
    const period = periods.some(item => item === draft.context?.context)
    if (inverse && attr.ops.includes(inverse) && !period) return { ...draft, op: inverse }
    // A legacy negated ordering or calendar range has no exact opposite.
    // Keep its original comparison editable under an explicit label.
    const key = 'not:' + op
    return { ...draft, attr: { ...attr, ops: [...attr.ops, key] }, op: key }
  }
  return { ...node(), kind: 'saved', original }
}

// Some operators accept only a typed operand, even when it is entered as
// a Monaco tag. Resolve that tag locally and keep the ordinary draft intact.
// A partial tag or a compound expression must never widen the selection.
export function resolveTags(draft: Rule): Rule | undefined {
  if (!draft.tagInputs?.some(input => input?.fx)) return draft
  const values = draft.values.slice()
  for (const [index, input] of draft.tagInputs.entries()) {
    if (!input?.fx) continue
    const text = input.text.trim()
    const key = /^\{([^{}]+)\}$/.exec(text)?.[1]
    if (index === 0 && key) {
      if (input.field?.key === key && compatible(draft, input.field)) return { ...draft, rightField: input.field, context: undefined }
      if (input.context && key === '$context.' + input.context.context) return { ...draft, rightField: undefined, context: input.context }
    }
    if (!text || (key ? !key.startsWith('$value.') : /[{}]/.test(text))) return
    const literal = key ? key.slice('$value.'.length) : text
    if (operand(literalType(draft), literal) === undefined) return
    values[index] = literal
  }
  return { ...draft, values, rightField: undefined, context: undefined }
}

export function encode(node: Draft): object | undefined {
  let condition: object
  if (node.kind === 'saved') condition = node.original
  else if (node.kind === 'group') {
    const args = node.args.map(encode)
    if (!args.length || args.includes(undefined)) return
    condition = { op: node.op, args }
    if (node.taskMatch) {
      const field = node.taskMatch === 'parentTask' || node.taskMatch === 'noParent' ? 'parentTask' : 'subtasks'
      const match = { field, op: 'exists', args: args.length === 1 ? args : [condition] }
      return node.taskMatch === 'noParent' || node.taskMatch === 'noSubtasks' ? { op: 'not', args: [match] } : match
    }
  } else {
    const draft = resolveTags(node)
    if (!draft) return
    const { attr } = draft
    if (!attr.ops.includes(draft.op)) return
    const op = wire(attr, draft.op)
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
      condition = { ...condition, value: draft.rightField.source ?
        { source: draft.rightField.key.slice('$source.'.length) } : { field: draft.rightField.key } }
    } else if (op !== 'isNull') {
      const values = draft.values.map(text => operand(literalType(draft), text))
      if (values.includes(undefined)) return
      if (attr.ops.includes('has') && list(op)) {
        // The server shares one access check for alternatives on the same link.
        const alternatives = { op: 'or', args: values.map(value => ({ field: attr.key, op: 'has', value })) }
        return op === 'oneOf' ? alternatives : { op: 'not', args: [alternatives] }
      }
      condition = { ...condition, value: list(op) ? values : values[0] }
    }
    if (op !== draft.op) return { op: 'not', args: [condition] }
  }
  return condition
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

export type Preset = { id: string; version: number; name: string; filter: object; replaceFilter?: boolean }

export function hasOpaque(draft: Draft): boolean {
  return draft.kind === 'saved' || draft.kind === 'group' && draft.args.some(hasOpaque)
}

// Only the predicate participates. A preset's sort and column projection
// belong to its own tab and never alter the current record selection.
// Authorized smart filters can use paths outside the root schema. They
// are applied verbatim, without preloading the full related graph.
export function filterPresets(schema: Schema, items: (Omit<Preset, 'filter'> & { filter?: object; smartFilter?: boolean })[]): Preset[] {
  const fields = attributes(schema)
  return items.flatMap(({ id, version, name, filter, replaceFilter, smartFilter }) =>
    filter && fits(filter) && (smartFilter || !hasOpaque(restore(filter, fields))) ? [{ id, version, name, filter, ...replaceFilter && { replaceFilter } }] : [])
}

export function combineFilter(manual: object | undefined, active: Preset[], baseFilter?: object) {
  const args = active.map(item => item.filter)
  if (manual) args.unshift(manual)
  const selection = conjunction(args)
  return baseFilter && selection ? conjunction([baseFilter, selection]) : baseFilter ?? selection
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
