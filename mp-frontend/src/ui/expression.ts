import type { Tone } from './order-theme'

type Entry = {
  key: string
  label: string
  palette: Tone['palette']
}

type ExpressionFunction = Entry & { kind: 'function'; arity: number }
export type ExpressionLeaf = ExpressionFunction | (Entry & { kind: 'field' })

export type ExpressionItem = ExpressionLeaf | {
  kind: 'group'
  label: string
  items: readonly ExpressionItem[]
}

export type ExpressionToken = {
  start: number
  end: number
  label: string
  palette: Tone['palette']
}

export function expressionInsertion(source: string, start: number, end: number, item: ExpressionLeaf) {
  // Consecutive picks can fill the next slot without overwriting the first one.
  const afterArgument = source[start - 1] === '}' || source[start - 1] === ')'
  const emptySlot = source[start] === ',' && (source[start + 1] === ')' || source[start + 1] === ',')
  if (start === end && afterArgument && emptySlot) {
    start++
    end++
  }

  if (item.kind === 'field') {
    const text = `{${item.key}}`
    return { start, end, text, caret: start + text.length }
  }
  const prefix = item.key + '('
  const text = prefix + ','.repeat(Math.max(0, item.arity - 1)) + ')'
  return { start, end, text, caret: start + prefix.length }
}

type Call = {
  start: number
  firstChild: number
  fn?: ExpressionFunction
  label: string
  complete: boolean
  hasArgument?: boolean
}

// Quoted literals (including unfinished ones) consume their braces and parentheses.
// Capture the field key or function name, and keep offsets in Monaco's UTF-16 units.
const parts = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\{([^{}\r\n]*)\}|([\p{L}\d_$]+)[ \t]*\(|[\p{L}\d_$]+|[\r\n]|\S/gsu

export function expressionTokens(
  source: string, items: readonly ExpressionItem[], caret: number | null,
): ExpressionToken[] {
  const fields = new Map<string, ExpressionLeaf>()
  const functions = new Map<string, ExpressionFunction>()
  function index(entries: readonly ExpressionItem[]) {
    for (const item of entries) {
      if (item.kind === 'group') index(item.items)
      else if (item.kind === 'field') fields.set(item.key, item)
      else functions.set(item.key.toUpperCase(), item)
    }
  }
  index(items)

  // Keep the just-typed closing delimiter editable until the next character or blur.
  const editing = (start: number, end: number) => caret !== null && start < caret && caret <= end
  const tokens: ExpressionToken[] = []
  const stack: Call[] = []
  for (const match of source.matchAll(parts)) {
    const [raw, path, name] = match
    const start = match.index
    const end = start + raw.length
    if (name || raw === '(') {
      const key = name?.toUpperCase() ?? ''
      const fn = functions.get(key)
      stack.push({
        start, firstChild: tokens.length, fn, label: (fn?.label ?? key) + '(', complete: !key || !!fn,
      })
      continue
    }

    let label = raw
    let complete = !/[\r\n]/.test(raw)
    if (raw === ')') {
      const call = stack.pop()
      if (!call) continue
      const { fn } = call
      label = call.label + ')'
      complete = call.complete && (call.hasArgument ?? fn?.arity === 0)
      if (fn && complete && !editing(call.start, end)) {
        // A folded outer call replaces its visible children. When reopened those
        // children are recovered from the same unmodified source.
        tokens.length = call.firstChild
        tokens.push({ start: call.start, end, label, palette: fn.palette })
      }
    } else if (raw.startsWith('{') || raw === '}') {
      const field = fields.get(path)
      complete = !!field
      if (field) {
        label = field.label
        if (!editing(start, end)) tokens.push({ start, end, label, palette: field.palette })
      }
    }

    const parent = stack.at(-1)
    if (!parent) continue
    // Empty argument slots and trailing operators are still being edited.
    // The server owns type checking and validation of function signatures.
    if (raw === ',') {
      parent.complete &&= !!parent.hasArgument && !!parent.fn
      parent.hasArgument = false
      parent.label += ', '
    } else {
      parent.complete &&= complete
      parent.hasArgument = !/^[+\-*/^=<>]$/.test(raw)
      parent.label += label
    }
  }
  return tokens
}
