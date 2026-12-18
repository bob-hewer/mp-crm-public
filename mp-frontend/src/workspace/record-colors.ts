import { Temporal } from 'temporal-polyfill'
import { z } from 'zod'
import type { RecordRow } from '../records'
import { checkInput } from '../ui/feedback/validation'
import { buttonPalettes, color, shades } from '../ui/order-theme'
import { paint } from './pipeline'
import { fieldVisible, options, type Schema } from './schema'

export const colorTone = z.strictObject({ palette: z.enum(buttonPalettes), shade: z.enum(shades) })
export const colorSettings = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({ mode: z.literal('field'), field: z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/) }),
  z.strictObject({ mode: z.literal('rules'), rules: z.array(z.strictObject({ view: z.guid(), tone: colorTone })).min(1).max(16) }),
])
export type ColorSettings = z.infer<typeof colorSettings>
export type ColorView = { id: string; scope: 'personal' | 'shared'; name: string; filter?: object }
export type ColorPlan = { fields: string[]; invalid: boolean; color: (row: RecordRow) => string | undefined }
const empty: ColorPlan = { fields: [], invalid: false, color: () => undefined }
const invalid: ColorPlan = { ...empty, invalid: true }
type Match = (row: RecordRow) => boolean | undefined
type Attribute = { name: string; kind: string; operators?: string[] }

export function enumColors(schema: Schema) {
  return Object.keys(schema.fields).filter(key => {
    const item = schema.fields[key]
    return fieldVisible(item, 'list') && item.type === 'enum' && item.attributes.some(attr => attr.key === key) &&
      options(item).some(choice => paint(choice.color))
  })
}

function literal(kind: string, value: unknown) {
  switch (kind) {
    case 'text': return typeof value === 'string'
    case 'integer': case 'duration': return Number.isSafeInteger(value)
    case 'decimal': return typeof value === 'string' && !value.includes(',') && checkInput({ type: 'decimal' }, value).status === 'ok'
    case 'date': return z.iso.date().safeParse(value).success
    case 'datetime': return z.iso.datetime({ offset: true }).safeParse(value).success
    case 'boolean': return typeof value === 'boolean'
    case 'uuid': return z.guid().safeParse(value).success
    default: return false
  }
}

function compare(kind: string, a: unknown, b: unknown) {
  if (kind === 'decimal' && typeof b === 'string') {
    // The editor compares scaled integer coefficients, preserving the exact
    // decimal value even when the visible number exceeds JS integer precision.
    const check = checkInput({ type: 'decimal', settings: { min: b, max: b } }, a)
    if (check.status === 'ok') return 0
    if (check.status === 'invalid' && (check.code === 'min' || check.code === 'max')) return check.code === 'min' ? -1 : 1
    return
  }
  if (kind === 'datetime') {
    try { return Temporal.Instant.compare(String(a), String(b)) }
    catch { return }
  }
  if (kind === 'uuid') return String(a).toLowerCase() === String(b).toLowerCase() ? 0 : 1
  if (typeof a === 'number' && typeof b === 'number') return Math.sign(a - b)
  if (typeof a === 'string' && typeof b === 'string') {
    if (a === b) return 0
    // PostgreSQL uses C ordering, which compares Unicode code points in UTF-8.
    const left = Array.from(a)
    const right = Array.from(b)
    const count = Math.min(left.length, right.length)
    for (let i = 0; i < count; i++) {
      if (left[i] !== right[i]) return left[i].codePointAt(0)! < right[i].codePointAt(0)! ? -1 : 1
    }
    return left.length < right.length ? -1 : 1
  }
  return a === b ? 0 : 1
}

function test(kind: string, op: string, input: unknown, values: unknown[]) {
  if (input === undefined) return
  if (op === 'isNull') return input === null
  if (input === null) return op === 'ne' || op === 'notOneOf'
  if (!literal(kind, input)) return
  if (op === 'contains' || op === 'startsWith' || op === 'endsWith') {
    // Beyond these alphabets a browser's case mapping may differ from
    // pg_c_utf8. An unsupported comparison must stay unknown under NOT.
    const a = String(input)
    const b = String(values[0])
    if (/[^\u0000-\u007fА-Яа-яЁё]/u.test(a + b)) return
    if (op === 'endsWith') return a.toLowerCase().endsWith(b.toLowerCase())
    return op === 'contains' ? a.toLowerCase().includes(b.toLowerCase()) : a.toLowerCase().startsWith(b.toLowerCase())
  }
  if (op === 'oneOf' || op === 'notOneOf') {
    const results = values.map(value => compare(kind, input, value))
    if (results.includes(undefined)) return
    return results.includes(0) === (op === 'oneOf')
  }
  const result = compare(kind, input, values[0])
  if (result === undefined) return
  switch (op) {
    case 'eq': return result === 0
    case 'ne': return result !== 0
    case 'lt': return result < 0
    case 'lte': return result <= 0
    case 'gt': return result > 0
    case 'gte': return result >= 0
  }
}

function compile(expr: unknown, attributes: Map<string, Attribute>, fields: Set<string>): Match | undefined {
  if (!expr || typeof expr !== 'object' || Array.isArray(expr) || !('op' in expr) || typeof expr.op !== 'string') return
  const { op } = expr
  const size = Object.keys(expr).length
  if ('args' in expr) {
    if (size !== 2 || !Array.isArray(expr.args) || !expr.args.length || !['and', 'or', 'not'].includes(op) ||
      op === 'not' && expr.args.length !== 1) return
    const children = expr.args.map(arg => compile(arg, attributes, fields))
    if (children.includes(undefined)) return
    return row => {
      const results = children.map(child => child!(row))
      if (results.includes(undefined)) return
      return op === 'not' ? !results[0] : op === 'and' ? results.every(Boolean) : results.some(Boolean)
    }
  }
  if (!('field' in expr) || typeof expr.field !== 'string') return
  const key = expr.field
  const attr = attributes.get(key)
  if (!attr?.operators?.includes(op) || !['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'oneOf', 'notOneOf', 'isNull', 'contains', 'startsWith', 'endsWith'].includes(op)) return
  const value = 'value' in expr && expr.value
  const values = op === 'oneOf' || op === 'notOneOf' ? value : [value]
  if (op === 'isNull' ? size !== 2 : size !== 3 || !('value' in expr) || !Array.isArray(values) || !values.length ||
    !values.every(item => literal(attr.kind, item))) return
  fields.add(attr.name)
  return row => {
    if (row.ruleStates?.[attr.name]?.visible === false || !Object.hasOwn(row.values, key)) return
    return test(attr.kind, op, row.values[key], Array.isArray(values) ? values : [])
  }
}

// Only evaluate readable scalar values from this exact row projection.
// In particular, a missing dependency cannot make a negative rule match.
export function colorPlan(schema: Schema, views: ColorView[], settings?: ColorSettings): ColorPlan {
  if (!settings || settings.mode === 'none') return empty
  if (settings.mode === 'field') {
    const key = settings.field
    if (!enumColors(schema).includes(key)) return invalid
    const colors = new Map(options(schema.fields[key]).map(item => [item.key, paint(item.color)?.backgroundColor]))
    return { fields: [key], invalid: false, color: row => {
      const value = row.values[key]
      return row.ruleStates?.[key]?.visible !== false && typeof value === 'string' ? colors.get(value) : undefined
    } }
  }
  const attrs = new Map<string, Attribute>()
  for (const [name, field] of Object.entries(schema.fields)) {
    if (!fieldVisible(field, 'list') || field.multiple || field.relation) continue
    for (const { key, kind, operators } of field.attributes) attrs.set(key, { name, kind, operators })
  }
  const fields = new Set<string>()
  const rules: { match: Match; ink: string }[] = []
  for (const rule of settings.rules) {
    const match = compile(views.find(view => view.id === rule.view)?.filter, attrs, fields)
    if (!match) return invalid
    rules.push({ match, ink: color(rule.tone) })
  }
  if (fields.size > 1000) return invalid
  return { fields: [...fields], invalid: false, color: row => {
    for (const rule of rules) {
      const matches = rule.match(row)
      if (matches === undefined) return
      if (matches) return rule.ink
    }
  } }
}
