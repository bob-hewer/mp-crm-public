import { validatePhoneNumberLength } from 'libphonenumber-js'
import { test as isLink } from 'linkifyjs'
import { isPossiblePhoneNumber, isValidPhoneNumber } from 'react-phone-number-input'
import { optionKey } from '../catalog-model'

// A check consumes one logical editor input and the readable values of its dependencies.
// "ok" covers only this local check. Graph and private rules still belong to the server.
type Atom = string | number | boolean | null
type Settings = {
  required?: boolean
  nullable?: boolean
  min?: number | string
  max?: number | string
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  precision?: number
  preserveEmpty?: boolean
  allowCustomOptions?: boolean
  options?: readonly (string | { key: string; active?: boolean })[]
}
type Condition = { field: string; op: string; value: unknown }
type Values = Readonly<Record<string, unknown>>

export type EditorField = {
  type: string
  settings?: Settings
  rules?: { required?: readonly Condition[] }
  optionRules?: readonly unknown[]
  validation?: unknown
}

type InputWarning = { code: 'phoneRange'; index?: number }

export type InputCheck =
  | { status: 'ok'; value: Atom | string[]; warning?: InputWarning }
  | { status: 'unresolved' }
  | { status: 'incomplete' | 'invalid'; code: string; params?: Record<string, number | string>; index?: number }

const unresolved = { status: 'unresolved' } as const
const incomplete = { status: 'incomplete', code: 'incomplete_value' } as const
const invalid = (code: string, params?: Record<string, number | string>) => ({ status: 'invalid', code, params } as const)
const ok = (value: Atom | string[]) => ({ status: 'ok', value } as const)

function isLiteral(value: unknown): value is Exclude<Atom, null> {
  return typeof value === 'string' || typeof value === 'boolean' || Number.isSafeInteger(value)
}

export function requiredState(field: EditorField, values: Values): boolean | undefined {
  const base = field.settings?.required ?? false
  if (!field.rules?.required?.length) return base
  // Go resolves the complete set of operands even if an earlier test did not match.
  let matches = true
  for (const { field: key, op, value } of field.rules.required) {
    if (!Object.hasOwn(values, key)) return undefined
    const input = values[key]
    if (input !== null && !isLiteral(input)) return undefined
    const choices = op === 'eq' ? [value] : op === 'oneOf' && Array.isArray(value) ? value : undefined
    if (!choices || !choices.every(item => isLiteral(item) && (input === null || typeof item === typeof input))) {
      return undefined
    }
    if (choices.includes(input)) continue
    if (typeof input === 'string' && choices.some(item => typeof item === 'string' && needsKind(input, item))) {
      return undefined
    }
    matches = false
  }
  return matches ? !base : base
}

const decimal = /^-?(0|[1-9]\d*)(\.\d+)?$/

// Scale both coefficients by the same power of ten without a floating-point conversion.
export function compareDecimal(a: string, b: string) {
  const [wholeA, fractionA = ''] = a.split('.')
  const [wholeB, fractionB = ''] = b.split('.')
  const length = Math.max(fractionA.length, fractionB.length)
  const left = BigInt(wholeA + fractionA.padEnd(length, '0'))
  const right = BigInt(wholeB + fractionB.padEnd(length, '0'))
  return left < right ? -1 : left > right ? 1 : 0
}

// Without the dependency kind we cannot distinguish plain text equality from
// equal instants in different zones or equal decimal values with different scales.
const timestamp = /^\d{4}-\d{2}-\d{2}T/
function needsKind(a: string, b: string) {
  if (timestamp.test(a) && timestamp.test(b)) return true
  return a.length <= 1000 && b.length <= 1000 && decimal.test(a) && decimal.test(b)
    && compareDecimal(a, b) === 0
}

function decimalInput(text: string, { precision, min, max }: Settings): InputCheck {
  if (text.length > 1000) return invalid('invalid_decimal')
  // Accept either keyboard separator. A second separator still fails the
  // canonical grammar. Never round-trip the coefficient through Number.
  text = text.replace(',', '.')
  if (text === '-' || /^-?(0|[1-9]\d*)\.$/.test(text)) return incomplete
  if (!decimal.test(text)) return invalid('invalid_decimal')
  if (precision !== undefined && (text.split('.')[1]?.length ?? 0) > precision) return invalid('precision', { precision })
  for (const bound of [min, max]) {
    if (bound !== undefined && (typeof bound !== 'string' || bound.length > 1000 || !decimal.test(bound))) return unresolved
  }
  if (typeof min === 'string' && compareDecimal(text, min) < 0) return invalid('min', { min })
  if (typeof max === 'string' && compareDecimal(max, text) < 0) return invalid('max', { max })
  return ok(text)
}

function integerInput(input: string | number, duration: boolean, { min, max }: Settings): InputCheck {
  if (input === '-') return incomplete
  if (typeof input === 'string' ? !/^-?(0|[1-9]\d*)$/.test(input) : !Number.isInteger(input)) {
    return invalid('invalid_integer')
  }
  const n = Number(input)
  if (!Number.isSafeInteger(n)) return invalid('integer_range')
  if (duration && (n < 0 || n > 315576000)) return invalid('duration_range')
  if (typeof min === 'string' || typeof max === 'string') return unresolved
  if (min !== undefined && n < min) return invalid('min', { min })
  if (max !== undefined && n > max) return invalid('max', { max })
  return ok(n === 0 ? 0 : n)
}

// Go's strings.TrimSpace uses Unicode White_Space. JS trim also strips U+FEFF and leaves U+0085.
function trimSpace(text: string) {
  const start = text.search(/\P{White_Space}/u)
  if (start < 0) return ''
  let end = text.length
  while (/\p{White_Space}/u.test(text[end - 1])) end--
  return text.slice(start, end)
}

// Go checks syntax, not public delegation. Advise about a possible typo
// without blocking a private domain or a zone newer than the bundled list.
export function unfamiliarZone(type: 'email' | 'url', normalized: string) {
  const host = type === 'email' ? normalized.split('@')[1] : /^https?:\/\/([^/?#:]+)/i.exec(normalized)?.[1]
  const zone = host?.split('.').at(-1)?.toLowerCase()
  if (!host?.includes('.') || !zone || zone.startsWith('xn--') || /^\d+$/.test(zone)) return
  if (!isLink('example.' + zone, 'url')) return '.' + zone
}

function textInput(type: string, text: string, settings: Settings): InputCheck {
  const { minLength, maxLength, options } = settings
  if (text.includes('\0')) return invalid('invalid_text')
  if (type === 'email' || type === 'phone' || type === 'url') text = trimSpace(text)
  if (type === 'email') {
    // Go requires ParseAddress to reproduce the whole trimmed string, so names,
    // wrappers, comments and quoted local parts cannot become a plain mailbox.
    const split = text.lastIndexOf('@')
    if (split < 1 || split === text.length - 1 || text.indexOf('@') !== split) return invalid('invalid_email')
    if (/[\x01-\x20\x7f"\\()<>,;]|^\.|\.@|@\.|\.$|\.\./u.test(text)) return invalid('invalid_email')
    const domain = text.slice(split + 1)
    if (domain.startsWith('[') || /[\p{White_Space}\p{C}]/u.test(text)) return unresolved
    if (/[:[\]]/.test(text)) return invalid('invalid_email')
    // Go uses simple Unicode case mapping, without context-sensitive final sigma.
    // Leave expansions such as dotted capital I to the server.
    const lower = Array.from(domain, char => char.toLowerCase()).join('')
    if (lower.length !== domain.length) return unresolved
    text = text.slice(0, split + 1) + lower
  } else if (type === 'phone') {
    if (/^\+[1-9]?$/.test(text)) return incomplete
    if (!/^\+[1-9]\d{1,14}$/.test(text)) return invalid('invalid_phone')
    // Keep the acceptance test aligned with Go. Only ask for a detailed
    // reason after a failed length check, using the same metadata.
    if (!isPossiblePhoneNumber(text)) {
      return invalid('invalid_phone', { reason: validatePhoneNumberLength(text) ?? 'INVALID_LENGTH' })
    }
  } else if (type === 'url') {
    // ParseRequestURI checks escapes before '?' and leaves the query raw. Unlike
    // the browser URL constructor it keeps '#' in the authority or path.
    const parts = /^https?:\/\/([^/?]+)(\/[^?]*)?/i.exec(text)
    if (!parts || /[\x01-\x1f\x7f]/.test(text)) return invalid('invalid_url')
    const [, authority, path = ''] = parts
    if (/[ #\\]/.test(authority) || /%(?![\da-f]{2})/i.test(authority + path)) return invalid('invalid_url')
    // Defer userinfo, IP literals and escaped hosts. Plain ports need only be decimal.
    if (/[@%[\]]/.test(authority)) return unresolved
    if (!/^[^:]+(?::\d*)?$/.test(authority)) return invalid('invalid_url')
    if (!/^[\p{L}\p{N}\p{M}._~-]+(?::\d*)?$/u.test(authority)) return unresolved
  } else if (type === 'enum') {
    if (!options) return unresolved
    const option = options.find(item => (typeof item === 'string' ? item : item.key) === text)
    if (typeof option === 'object' && option.active === false) return invalid('option_unavailable')
    if (option === undefined && !(settings.allowCustomOptions && optionKey.test(text))) {
      return invalid('unknown_option')
    }
  } else if (type !== 'short_text' && type !== 'long_text') return unresolved
  const length = Array.from(text).length
  if (minLength !== undefined && length < minLength) return invalid('min_length', { minLength })
  if (maxLength !== undefined && length > maxLength) return invalid('max_length', { maxLength })
  // Newly assigned prefixes may be absent from the bundled numbering plan.
  if (type === 'phone' && !isValidPhoneNumber(text)) {
    return { status: 'ok', value: text, warning: { code: 'phoneRange' } }
  }
  return ok(text)
}

const scalarTypes = new Set([
  'short_text', 'long_text', 'email', 'phone', 'url', 'boolean', 'integer', 'duration', 'decimal', 'enum',
])
const listTypes = new Map([
  ['multi_enum', 'enum'], ['multi_phone', 'phone'], ['multi_email', 'email'],
  ['multi_url', 'url'], ['string_array', 'short_text'],
])

function listInput(type: string, input: unknown, required: boolean, settings: Settings): InputCheck {
  const items = input === null ? [] : input
  if (!Array.isArray(items)) return invalid('expected_array')
  if (required && !items.length) return invalid('required')
  if (items.length > 2048) return invalid('max_items', { maxItems: 2048 })
  const values: string[] = []
  let warning: InputWarning | undefined
  for (const [index, raw] of items.entries()) {
    if (raw === undefined) return unresolved
    if (raw === null) return { ...invalid('missing_attribute'), index }
    if (typeof raw !== 'string') return { ...invalid('invalid_text'), index }
    const result = textInput(type, raw, settings)
    if (result.status === 'unresolved') return result
    if (result.status !== 'ok') return { ...result, index }
    if (result.warning && !warning) warning = { ...result.warning, index }
    if (typeof result.value === 'string') values.push(result.value)
  }
  const normalized = type === 'enum' ? [...new Set(values)] : values
  const { minItems, maxItems } = settings
  if (minItems !== undefined && normalized.length < minItems) return invalid('min_items', { minItems })
  if (maxItems !== undefined && normalized.length > maxItems) return invalid('max_items', { maxItems })
  return warning ? { status: 'ok', value: normalized, warning } : ok(normalized)
}

function scalarInput(type: string, input: unknown, required: boolean, settings: Settings): InputCheck {
  if (!scalarTypes.has(type)) return unresolved
  if (required && (input === null || (typeof input === 'string' && /^\p{White_Space}*$/u.test(input)))) return invalid('required')
  if (type === 'boolean' && input === null && settings.nullable === false) return invalid('not_nullable')
  if (input === null) return ok(null)
  if (type === 'boolean') return typeof input === 'boolean' ? ok(input) : invalid('invalid_boolean')
  if (type === 'integer' || type === 'duration') {
    if (input === '') return ok(null)
    if (typeof input !== 'string' && typeof input !== 'number') return unresolved
    return integerInput(input, type === 'duration', settings)
  }
  if (typeof input !== 'string') return unresolved
  if (!input && type !== 'short_text' && (type !== 'long_text' || settings.preserveEmpty === false)) return ok(null)
  if (type === 'decimal') return decimalInput(input, settings)
  return textInput(type, input, settings)
}

export function checkInput(field: EditorField, input: unknown, values: Values = {}): InputCheck {
  if (input === undefined) return unresolved
  const required = requiredState(field, values)
  const { type, settings = {} } = field
  const itemType = listTypes.get(type)
  // An unknown requirement cannot establish validity, but syntax errors still block submission.
  const result = itemType
    ? listInput(itemType, input, required === true, settings)
    : scalarInput(type, input, required === true, settings)
  if (result.status !== 'ok') return result
  if (required === undefined || field.validation !== undefined) return unresolved
  // Option restrictions apply to newly selected keys only. This check has no persisted baseline.
  if ((type === 'enum' || itemType === 'enum') && field.optionRules?.length && result.value !== null) return unresolved
  return result
}
