import { z } from 'zod'
import { checkInput } from '../ui/feedback/validation'
import { label, options, type Schema } from './schema'

type Attribute = { key: string; kind: string; title: string; ops: string[]; items: Record<string, string> }
export type Draft = { id: string; negated: boolean } & (
  | { kind: 'rule'; attr: Attribute; op: string; values: string[] }
  | { kind: 'group'; op: 'and' | 'or'; args: Draft[] }
  | { kind: 'saved'; original: object }
)
const supported = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'notContains', 'oneOf', 'notOneOf', 'isNull'])
export const list = (op: string) => op === 'oneOf' || op === 'notOneOf'
export const empty = (attr: Attribute) => attr.kind === 'boolean' ? 'false' : ''
const node = () => ({ id: crypto.randomUUID(), negated: false })
export const rule = (attr: Attribute): Draft => ({ ...node(), kind: 'rule', attr, op: attr.ops[0], values: [empty(attr)] })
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
        result.set(attr.key, { key: attr.key, ops, kind: attr.kind.replace(/\[\]$/, ''), items: Object.fromEntries(items),
          title: title + (field.attributes.length > 1 ? ' · ' + attr.key : '') })
      }
      // Membership uses the relation's logical name, not its storage attribute.
      if (attr.operators?.includes('has')) {
        const targets = field.relation === 'parent' || field.relation === 'parents' ? field.targets ?? [] : ['']
        for (const target of targets) {
          const key = target ? name + ':' + target : name
          result.set(key, { key, kind: 'uuid', title: target ? title + ' · ' + target : title, ops: ['has'], items: {} })
        }
      }
    }
  }
  return result
}

export function operand(attr: Attribute, text: string) {
  const { kind, items } = attr
  if (!text || Object.keys(items).length && !Object.hasOwn(items, text)) return
  if (kind === 'integer' || kind === 'duration' || kind === 'decimal') {
    const parsed = checkInput({ type: kind }, text)
    if (parsed.status === 'ok' && (typeof parsed.value === 'number' || typeof parsed.value === 'string')) return parsed.value
    return
  }
  if (kind === 'boolean') return text === 'true'
  if (kind === 'date') return z.iso.date().safeParse(text).data
  if (kind === 'datetime') return z.iso.datetime({ offset: true }).safeParse(text).data
  if (kind === 'uuid') return z.guid().lowercase().safeParse(text).data
  return text
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function restore(value: object, fields: Map<string, Attribute>): Draft {
  // Only restore editable shapes that round-trip exactly. Paths, formulas and
  // new operand formats survive edits to sibling conditions in saved views.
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
  const attr = typeof field === 'string' && fields.get(field)
  if (!attr || typeof op !== 'string' || !attr.ops.includes(op)) return saved
  if (op === 'isNull' && size === 2) return { ...node(), kind: 'rule', attr, op, values: [empty(attr)] }
  const raw = list(op) ? value.value : [value.value]
  if (size !== 3 || op === 'isNull' || !Array.isArray(raw) || !raw.length ||
    raw.some(item => !['boolean', 'string', 'number'].includes(typeof item) || operand(attr, String(item)) !== item)) return saved
  return { ...node(), kind: 'rule', attr, op, values: raw.map(String) }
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
    condition = { field: attr.key, op }
    if (op !== 'isNull') {
      const values = draft.values.map(text => operand(attr, text))
      if (values.includes(undefined)) return
      condition = { ...condition, value: list(op) ? values : values[0] }
    }
  }
  return draft.negated ? { op: 'not', args: [condition] } : condition
}

export function fits(value: object) {
  let count = 0
  function visit(expr: object, depth: number): boolean {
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
