export type TargetRef = { scope: string; objectKey?: string; id?: string; path: readonly string[] }
export type LabelRef = { kind: 'label'; target: TargetRef }
type Atom = string | number | boolean | null | LabelRef | ({ kind: 'message' } & MessageRef)
export type MessageArg = Atom | readonly Atom[]
export type MessageRef = { key: string; params?: Readonly<Record<string, MessageArg>> }
type Catalog = Readonly<Record<string, string>>
export type LocaleContext = {
  locale: string
  factory: Catalog
  overrides?: Catalog
  label?: (target: TargetRef) => string | undefined
}

const token = /\{\{[^{}]*\}\}|\{(@?[a-zA-Z_][\w.-]*)(\|[^{}]*)?\}/g
export const messageLimits = { bytes: 16384, entries: 32, depth: 8, visits: 256 } as const
const { bytes: limit, entries, depth: maxDepth, visits } = messageLimits
const encoder = new TextEncoder()
export function fitsMessageSize(value: string) {
  return typeof value === 'string' && value.length <= limit && encoder.encode(value).length <= limit
}

function bounded(value: string) {
  if (!fitsMessageSize(value)) throw Error()
  return value
}

function plural(n: MessageArg, ru: boolean, forms: string) {
  const parts = forms.split('|')
  const match = typeof n === 'number' || typeof n === 'string' ? /^-?(\d+)(\.\d+)?$/.exec(String(n)) : null
  if (!match || parts.length !== 5) throw Error()
  const last = Number(match[1].slice(-2))
  if (match[2]) return parts[4]
  if (!ru) return parts[/^0*1$/.test(match[1]) ? 1 : 4]
  if (last >= 11 && last <= 14) return parts[3]
  return parts[last % 10 === 1 ? 1 : last % 10 >= 2 && last % 10 <= 4 ? 2 : 3]
}

export function renderMessage(ref: MessageRef, context: LocaleContext) {
  const ru = /^ru(-|$)/i.test(context.locale)
  let remaining: number = visits
  function atom(value: Atom, depth: number): string {
    if (--remaining < 0) throw Error()
    if (value === null) return '—'
    if (typeof value === 'string') return bounded(value)
    if (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return String(value)
    if (typeof value !== 'object') throw Error()
    if (value.kind === 'message') return message(value, depth + 1)
    if (value.kind !== 'label') throw Error()
    const t = value.target
    if (!t.scope || !fitsMessageSize(t.scope) || !Array.isArray(t.path) || t.path.length > entries ||
      !t.path.every(key => key && fitsMessageSize(key)) ||
      t.objectKey !== undefined && !fitsMessageSize(t.objectKey) || t.id !== undefined && !fitsMessageSize(t.id)) throw Error()
    return bounded(context.label?.(t) || '—')
  }
  function argument(arg: MessageArg, depth: number) {
    if (!Array.isArray(arg)) return atom(arg as Atom, depth)
    if (arg.length > entries) throw Error()
    let result = ''
    for (const [index, item] of arg.entries()) {
      // Each inserted separator, including its links, spends the same budget as a message.
      if (index > 0) {
        const key = arg.length === 2 ? 'crm.listPair' : index === arg.length - 1 ? 'crm.listLast' : 'crm.listSeparator'
        result += message({ key }, depth + 1)
      }
      result += atom(item, depth)
      if (result.length > limit) throw Error()
    }
    return bounded(result)
  }
  function message({ key, params = {} }: MessageRef, depth: number): string {
    const { factory, overrides } = context
    if (depth > maxDepth || --remaining < 0 || !key || !fitsMessageSize(key) || !Object.hasOwn(factory, key) ||
      !params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length > entries) throw Error()
    const template = bounded(overrides && Object.hasOwn(overrides, key) ? overrides[key] : factory[key])
    const values = new Map<string, string>()
    for (const [name, arg] of Object.entries(params)) {
      if (!name || !fitsMessageSize(name)) throw Error()
      values.set(name, argument(arg, depth))
    }
    let offset = 0
    let result = ''
    for (const match of template.matchAll(token)) {
      const [, name, forms] = match
      if (!name) continue
      if (--remaining < 0) throw Error()
      result += template.slice(offset, match.index)
      if (name.startsWith('@')) {
        result += message({ key: name.slice(1) }, depth + 1)
      } else {
        if (!Object.hasOwn(params, name)) throw Error()
        result += forms ? plural(params[name], ru, forms) : values.get(name)!
      }
      if (result.length > limit) throw Error()
      offset = match.index! + match[0].length
    }
    return bounded(result + template.slice(offset))
  }
  try {
    return message(ref, 1)
  } catch {
    return '—'
  }
}

type Problem = 'reference' | 'parameters' | 'cycle' | 'plural' | 'limit'

function parameters(pattern: string) {
  const names = new Set<string>()
  for (const [, name] of pattern.matchAll(token)) if (name && !name.startsWith('@')) names.add(name)
  return [...names].sort()
}

// Links are deliberately limited to parameter-free catalogue entries. Dynamic
// composition passes arguments explicitly through a nested message instead.
export function validateCatalog(factory: Catalog, overrides: Catalog): Record<string, Problem> {
  const errors: Record<string, Problem> = Object.create(null)
  const catalog = { ...factory, ...overrides }
  for (const [key, value] of Object.entries(catalog)) {
    if (!Object.hasOwn(factory, key)) { errors[key] = 'reference'; continue }
    const required = parameters(factory[key])
    if (required.join(',') !== parameters(value).join(',')) { errors[key] = 'parameters'; continue }
    if (required.length > entries) { errors[key] = 'limit'; continue }
    const visiting = new Set<string>()
    // Reserve one scalar per name. Repeated tokens reuse the rendered argument.
    let remaining = visits - required.length
    let size = 0
    function visit(id: string): Problem | undefined {
      if (visiting.has(id)) return 'cycle'
      if (visiting.size >= maxDepth || --remaining < 0) return 'limit'
      visiting.add(id)
      const pattern = catalog[id]
      size += encoder.encode(pattern).length
      if (size > limit) return 'limit'
      for (const [, name, forms] of pattern.matchAll(token)) {
        if (!name) continue
        if (--remaining < 0) return 'limit'
        if (forms && (name.startsWith('@') || forms.split('|').length !== 5)) return 'plural'
        if (name.startsWith('@')) {
          const target = name.slice(1)
          if (!Object.hasOwn(factory, target) || parameters(factory[target]).length) return 'reference'
          const problem = visit(target)
          if (problem) return problem
        }
      }
      visiting.delete(id)
    }
    const problem = visit(key)
    if (problem) errors[key] = problem
  }
  return errors
}
