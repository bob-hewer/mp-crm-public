import type { Tone } from './order-theme'

type Entry = {
  key: string
  label: string
  palette: Tone['palette']
}

type ExpressionFunction = Entry & { kind: 'function'; arity: number; signature?: string; description?: string }
type ExpressionReference = Entry & { kind: 'field'; qualifiedLabel?: string }
export type ExpressionLeaf = ExpressionFunction | ExpressionReference

export type ExpressionItem = ExpressionLeaf | {
  kind: 'group'
  key: string
  label: string
  items: readonly ExpressionItem[]
  // A relation can expose its fields when this branch is first expanded.
  onOpen?: () => void
  emptyLabel?: string
}

export type SubstitutionOption = { item: ExpressionItem; path: string; caption: string }

// Browse the hierarchy one relation at a time. Search spans the whole
// catalog and includes the path to distinguish matching field captions.
export function substitutionOptions(items: readonly ExpressionItem[]) {
  const fields: SubstitutionOption[] = []
  function visit(entries: readonly ExpressionItem[], parents: string[]) {
    const level: SubstitutionOption[] = []
    for (const item of entries) {
      const names = [...parents, item.label]
      const path = names.join('.')
      const caption = names.join(' → ')
      if (item.kind === 'group') {
        const children = visit(item.items, names)
        if (children.length || item.onOpen || item.emptyLabel) level.push({ item: { ...item, items: children.map(child => child.item) }, path, caption })
      } else if (item.kind === 'field') {
        const option = { item, path: item.qualifiedLabel ?? path, caption: item.qualifiedLabel ?? caption }
        fields.push(option)
        level.push(option)
      }
    }
    return level
  }
  return { root: visit(items, []), fields }
}

export type ExpressionHighlight = {
  start: number
  end: number
  palette: Tone['palette']
}

export type ExpressionToken = ExpressionHighlight & { label: string }

export type ExpressionEdit = { start: number; end: number; text: string; caret: number }

// Only visible badges are atomic. At a shared boundary the direction chooses
// which neighbor to use, leaving native word commands alone everywhere else.
export function expressionShortcut(
  tokens: readonly ExpressionToken[], caret: number, key: string,
): ExpressionEdit | { caret: number } | undefined {
  if (key === 'ArrowRight') {
    const next = tokens.find(token => token.start === caret)
    if (next) return { caret: next.end }
  } else if (key === 'ArrowLeft' || key === 'Backspace') {
    const previous = tokens.find(token => token.end === caret)
    if (!previous) return
    if (key === 'ArrowLeft') return { caret: previous.start }
    return { start: previous.start, end: previous.end, text: '', caret: previous.start }
  }
}

export function expressionInsertion(source: string, start: number, end: number, item: ExpressionLeaf, template = false): ExpressionEdit {
  if (template) {
    const text = '{{' + item.key + '}}'
    return { start, end, text, caret: start + text.length }
  }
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

const parenthesisPalettes = ['blue', 'amber', 'fuchsia', 'teal'] as const

export function expressionPresentation(
  source: string, items: readonly ExpressionItem[], caret: number | null, editingEnd = false, template = false,
): { tokens: ExpressionToken[]; highlights: ExpressionHighlight[] } {
  const fields = new Map<string, ExpressionReference>()
  const functions = new Map<string, ExpressionFunction>()
  function index(entries: readonly ExpressionItem[]) {
    for (const item of entries) {
      if (item.kind === 'group') index(item.items)
      else if (item.kind === 'field') {
        // A submenu can use short output names. Folded tokens keep the step name.
        fields.set(item.key, item.qualifiedLabel ? { ...item, label: item.qualifiedLabel } : item)
      }
      else functions.set(item.key.toUpperCase(), item)
    }
  }
  index(items)

  // A caret between adjacent badges belongs to neither. Ordinary formulas
  // keep a newly typed closing delimiter editable until the caret moves.
  const editing = (start: number, end: number) =>
    caret !== null && start < caret && (caret < end || (editingEnd && caret === end))
  const tokens: ExpressionToken[] = []
  const highlights: ExpressionHighlight[] = []
  // Task templates contain ordinary prose. Only double braces delimit a reference,
  // even inside quotations. Keep the original offsets for selection and undo.
  if (template) {
    for (const match of source.matchAll(/\{\{([^{}\r\n]*)\}\}/g)) {
      const field = fields.get(match[1].trim())
      const start = match.index
      const end = start + match[0].length
      // A completed template badge should be visible immediately after a menu pick.
      if (field && (caret === end || !editing(start, end))) tokens.push({ start, end, label: field.label, palette: field.palette })
    }
    return { tokens, highlights }
  }
  const stack: Call[] = []

  // The stack has the same depth just before a push and just after its matching pop.
  function highlightParenthesis(start: number) {
    const palette = parenthesisPalettes[stack.length % parenthesisPalettes.length]
    highlights.push({ start, end: start + 1, palette })
  }

  for (const match of source.matchAll(parts)) {
    const [raw, path, name] = match
    const start = match.index
    const end = start + raw.length
    if (name || raw === '(') {
      const key = name?.toUpperCase() ?? ''
      const fn = functions.get(key)
      if (fn && name) highlights.push({ start, end: start + name.length, palette: fn.palette })
      highlightParenthesis(end - 1)
      stack.push({
        start, firstChild: tokens.length, fn, label: (fn?.label ?? key) + '(', complete: !key || !!fn,
      })
      continue
    }

    let label = raw
    let complete = !/[\r\n]/.test(raw)
    if (raw === ')') {
      const call = stack.pop()
      highlightParenthesis(start)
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
        if (!editing(start, end) || (field.qualifiedLabel && caret === end)) {
          tokens.push({ start, end, label, palette: field.palette })
        }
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
  return { tokens, highlights }
}

export function expressionTokens(
  source: string, items: readonly ExpressionItem[], caret: number | null, editingEnd = false,
): ExpressionToken[] {
  return expressionPresentation(source, items, caret, editingEnd).tokens
}
