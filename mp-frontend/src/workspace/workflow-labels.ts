import { RecordRequestError, issue } from '../records'
import { describeIssue, type FeedbackLabels } from '../ui/feedback/messages'
import type { ExpressionItem } from '../ui/expression'
import { label, type Schema } from './schema'
import { stepTitle, type Definition, type Parameters, type Graph, type Location, type Step } from './workflow-model'

type Translate = (key: string) => string

const issueLabels: Record<string, string> = {
  actionKey: 'action', process: 'publishChildFirst', result: 'returnValue', destination: 'pickDestination',
  'http.origin': 'httpOrigin', 'http.url': 'httpURL', 'http.bodyMode': 'httpBodyMode',
  'http.bodyFields': 'httpFields', 'http.rawBody': 'httpRawBody', 'http.body': 'httpBody',
  'http.bodyEntries': 'httpProperties', 'http.headers': 'missingHeaders', 'http.headerEntries': 'missingHeaders',
  'trigger.events': 'events', 'trigger.beforeFilter': 'beforeChange', 'trigger.filter': 'filterRecords',
  'trigger.conditions': 'conditions', 'trigger.fields': 'watchFields', 'trigger.webhookKey': 'pickKey', 'trigger.dateField': 'dateField',
}

export function workflowInputs(error: unknown) {
  if (!(error instanceof RecordRequestError)) return []
  const inputs = error.diagnostic?.reasons.flatMap(({ target }) =>
    target.scope === 'workflow' && target.path[0] ? [{ input: target.path[0], node: target.id }] : [])
  return inputs?.length ? inputs : error.workflowIssue ? [error.workflowIssue] : []
}

export function workflowFeedback(error: unknown, fields: Parameters, feedback: FeedbackLabels, w: Translate,
  bindCell?: (name: string, index: number, key: string, line: string) => boolean) {
  const result: Record<string, string> = Object.create(null)
  if (!(error instanceof RecordRequestError) || ![400, 422].includes(error.status)) return result
  const reasons = error.diagnostic?.reasons ?? []
  for (const { target, row, code, message } of reasons) {
    const [name, , key] = target.path
    if (target.scope !== 'workflow' || !Object.hasOwn(fields, name)) continue
    const columns = fields[name].columns
    const column = key && columns && Object.hasOwn(columns, key) ? columns[key] : undefined
    const params = issue.shape.params.safeParse(message.params).data
    const reason = describeIssue({ code, params }, feedback)
    const text = column ? parameterTitle(key, column, w) + ' · ' + reason : reason
    const line = row ? feedback('rowMessage', { row, message: text }) : text
    if (column && row && bindCell?.(name, row - 1, key, line)) continue
    result[name] = result[name] ? result[name] + '\n' + line : line
  }
  const legacy = error.workflowIssue?.input
  if (!reasons.length && legacy && Object.hasOwn(fields, legacy)) result[legacy] ??= feedback('invalid_value')
  return result
}

export function workflowIssueLabel(input: string, w: Translate) {
  if (Object.hasOwn(issueLabels, input)) return w(issueLabels[input])
  if (input.startsWith('trigger.')) return w('triggerSettings')
  if (input.startsWith('with.')) return w('parameters')
  return w(['seconds', 'next', 'items', 'assignee', 'object', 'limit', 'fields', 'parameters', 'scope', 'id', 'test',
    'condition', 'form'].includes(input) ? input : 'invalidSetting')
}

// Older drafts have a user-entered name but no separate display caption.
export function parameterTitle(key: string, field: { label?: string }, w: Translate) {
  if (field.label?.trim()) return field.label.trim()
  const generated = /^(parameter|column)(\d+)$/.exec(key)
  if (generated) return w(generated[1] === 'parameter' ? 'parameterTitle' : 'columnTitle') + ' ' + generated[2]
  const words = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function stepLabels(nodes: Graph['nodes'], w: Translate) {
  const entries = Object.entries(nodes).map(([id, step]) => [id, stepTitle(step, w)] as const)
  const counts = new Map<string, number>()
  const ordinal = new Map<string, number>()
  for (const [, title] of entries) counts.set(title, (counts.get(title) ?? 0) + 1)
  const labels = new Map<string, string>()
  for (const [id, title] of entries) {
    const n = (ordinal.get(title) ?? 0) + 1
    ordinal.set(title, n)
    labels.set(id, counts.get(title) === 1 ? title : title + ' ' + n)
  }
  return labels
}

export function referenceLabels(definition: Definition, name: string, keys: string[], w: Translate,
  locations?: Map<string, Location>, schemas?: Map<string, Schema | undefined>) {
  const nodes = locations ? Object.fromEntries([...locations].map(([id, entry]) => [id, entry.step])) : definition.nodes
  const titles = stepLabels(nodes, w)
  // A parallel branch inside a loop still belongs to the enclosing iteration.
  let owner = locations?.get(name)?.owner
  while (owner && !locations?.get(owner)?.step.body) owner = locations?.get(owner)?.owner
  const items = owner ? nodes[owner]?.items : undefined
  const [collection, input] = items && 'ref' in items ? items.ref.split('.') : []
  const columns = (collection === 'input' ? definition.parameters?.[input] : nodes[collection]?.form?.[input])?.columns

  function output(step: Step | undefined, field: string, suffix?: string) {
    if (step?.form && Object.hasOwn(step.form, field)) return parameterTitle(field, step.form[field], w)
    const info = step?.object && schemas?.get(step.object)?.fields[field]
    if (info) return label(field, info) + (suffix ? ' · ' + w('output.' + suffix) : '')
    if (field === 'id' || field === 'version' || step?.query && ['ids','items','count','total'].includes(field) ||
        step?.kind === 'approval' && ['approved','comment'].includes(field) || step?.kind === 'call' && field === 'result' ||
        step?.kind === 'http' && ['status','body','contentType'].includes(field)) return w('output.' + field)
    return w('unavailableField')
  }

  function describe(ref: string): ReferenceLabel {
    const [source, field, part, suffix] = ref.split('.')
    if (source === 'context' || ref === 'loop.item' || ref === 'loop.index') return { label: w(ref) }
    if (source === 'loop') return {
      group: w('loop.item'),
      label: columns?.[part] ? parameterTitle(part, columns[part], w) : output(nodes[collection], part, suffix),
    }
    if (source === 'input') return {
      group: w('parameters'), label: parameterTitle(field, definition.parameters?.[field] ?? {}, w),
    }
    const group = titles.get(source)
    return group ? { group, label: output(nodes[source], field, part) } : { label: w('unavailableField') }
  }
  return new Map(keys.map(key => [key, describe(key)]))
}

export type ReferenceLabel = { group?: string; label: string }

export function referencePath(name?: ReferenceLabel) {
  return name?.group ? name.group + '.' + name.label : name?.label
}

// Build after type filtering, so the picker never shows an empty submenu.
// Index by the wire source, since a caption may itself contain a period.
export function referenceMenu(keys: readonly string[], labels: ReadonlyMap<string, ReferenceLabel> | undefined, w: Translate) {
  const menu: ExpressionItem[] = []
  const groups = new Map<string, ExpressionItem[]>()
  const hasItemFields = keys.some(key => key.startsWith('loop.item.'))
  for (const key of new Set(keys)) {
    const name = labels?.get(key)
    if (!name?.group) {
      const label = key === 'loop.item' ? w(hasItemFields ? 'wholeItem' : key) : name?.label ?? w('unavailableField')
      menu.push({ kind: 'field', key, label, palette: 'sky' })
      continue
    }
    const source = key.split('.')[0]
    let items = groups.get(source)
    if (!items) {
      items = []
      groups.set(source, items)
      menu.push({ kind: 'group', key: source, label: name.group, items })
    }
    items.push({ kind: 'field', key, label: name.label, qualifiedLabel: referencePath(name), palette: 'sky' })
  }
  return menu
}
