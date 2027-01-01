import { z } from 'zod'
import { catalogColors } from '../ui/catalog-colors'

export const workflowKey = z.string().regex(/^[a-z][A-Za-z0-9]{0,62}$/)
const parameter = z.strictObject({
  kind: z.string(), label: z.string().optional(), required: z.boolean().optional(),
  options: z.string().array().optional(), target: z.string().optional(), component: z.string().optional(),
})
export const parameters = z.record(workflowKey, parameter.extend({
  columns: z.record(workflowKey, parameter).optional(),
}))
export const buttonSchema = z.strictObject({
  placement: z.enum(['toolbar', 'menu']).optional(),
  label: z.string().optional(), iconOnly: z.boolean().optional(), position: z.int().min(-100).max(100).optional(),
  color: z.enum([...catalogColors, 'slate'] as const).optional(),
  icon: z.string().max(100).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).optional(),
  hideIcon: z.boolean().optional(),
  variant: z.enum(['outline', 'solid', 'soft', 'ghost', 'link']).optional(),
}).refine(button => !button.hideIcon || !button.icon && !button.iconOnly)
export type WorkflowButton = z.infer<typeof buttonSchema>
export type Parameters = z.infer<typeof parameters>
export const stepGroups = {
  records: ['create', 'read', 'update', 'transition', 'compound-command'],
  tasks: ['createTask', 'readTask', 'updateTask'],
  links: ['link', 'unlink'],
  lifecycle: ['delete', 'restore'],
  people: ['form', 'approval'],
  flow: ['condition', 'wait', 'foreach', 'parallel', 'end'],
  services: ['call', 'http'],
} as const
export const palette = Object.values(stepGroups).flat()
export type Block = typeof palette[number] | 'command'
export const kinds = ['read', 'command', 'compound-command', 'form', 'approval', 'condition', 'wait', 'foreach', 'parallel', 'end', 'call', 'http'] as const
export const operations = ['create', 'update', 'delete', 'restore', 'transition', 'link', 'unlink'] as const
export const scopes = ['record', 'selection', 'object'] as const
export const actionScopes = [...scopes, 'global'] as const
export const parameterComponents: Record<string, string[]> = {
  text: ['short_text', 'long_text', 'email', 'phone', 'url'],
  'text[]': ['multi_email', 'multi_phone', 'multi_url', 'string_array'],
  integer: ['duration'], json: ['currency', 'rich_text'],
}
export const valueTypes = ['text', 'integer', 'decimal', 'boolean', 'uuid', 'date', 'datetime', 'json']
export const targets = ['next', 'else'] as const
export type Target = typeof targets[number]
export type Kind = typeof kinds[number]

const ref = z.strictObject({ ref: z.string().min(1) })
const expression = z.strictObject({ expression: z.string() })
const text = z.strictObject({ literal: z.string() })
const json = z.strictObject({ json: z.string() })
const pending = z.strictObject({ draft: z.strictObject({ kind: z.enum(['json', 'expression']), source: z.string() }) })
// Keep partially typed JSON in the editor. Only the binding's value is
// decoded, so arbitrary object keys inside a literal stay unchanged.
const binding = z.codec(
  z.union([ref, expression, z.strictObject({ literal: z.json() }), pending]),
  z.union([ref, expression, text, json]),
  {
    decode: b => {
      if ('draft' in b) return b.draft.kind === 'json' ? { json: b.draft.source } : { expression: b.draft.source }
      if ('literal' in b) return typeof b.literal === 'string' ? { literal: b.literal } : { json: JSON.stringify(b.literal) }
      return b
    },
    encode: b => {
      if ('expression' in b && !b.expression) return { draft: { kind: 'expression' as const, source: b.expression } }
      if (!('json' in b)) return b
      try { return { literal: z.json().parse(JSON.parse(b.json)) } }
      catch { return { draft: { kind: 'json' as const, source: b.json } } }
    },
  },
)
const bindings = z.record(z.string(), binding)
export const taskSchema = z.strictObject({
  fields: bindings.optional(),
  decision: z.enum(['approve', 'reject']).optional(), template: z.boolean().optional(),
  title: z.string().optional(), description: z.string().optional(), approve: z.string().optional(), reject: z.string().optional(),
})
const httpEntry = z.strictObject({ key: binding, value: binding })
export const httpPeriods = z.enum(['second', 'minute', 'hour'])
export const maxHTTPBatchSize = 200
export const maxHTTPRequests = 1_000_000
export const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
const command = z.strictObject({
  taskSource: z.strictObject({
    listId: binding.optional(), boardId: binding.optional(), crmObject: z.string().optional(),
  }).optional(),
  moveResponsible: binding.optional(),
  op: z.enum(operations), object: z.string(), id: binding.optional(), version: binding.optional(),
  values: bindings.optional(), to: z.string().optional(), field: z.string().optional(),
  targetObject: z.string().optional(), targetId: binding.optional(),
})
const position = z.strictObject({ x: z.number(), y: z.number() })
export type Point = z.infer<typeof position>
const stepFields = z.strictObject({
  delivery: z.enum(['task', 'inline']).optional(), mode: z.enum(['inputs', 'context']).optional(),
  label: z.string().max(120).optional(), position: position.optional(), result: binding.optional(),
  query: z.strictObject({
    limit: z.int().min(1).max(200).optional(), offset: z.int().min(0).max(1000000).optional(),
    sort: z.strictObject({ field: z.string(), desc: z.boolean().optional() }).array().max(5).optional(),
    filter: z.record(z.string(), z.json()).optional(),
  }).optional(),
  condition: z.strictObject({
    left: binding, operator: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists']), right: binding.optional(),
  }).optional(),
  kind: z.enum(kinds), next: workflowKey.optional(), else: workflowKey.optional(),
  commands: command.array().min(1).max(32).optional(), object: z.string().optional(), id: binding.optional(),
  fields: z.string().array().optional(), test: binding.optional(), process: workflowKey.optional(),
  items: binding.optional(), limit: z.int().min(1).max(200).optional(), with: bindings.optional(),
  http: z.strictObject({
    batchSize: z.int().min(1).max(maxHTTPBatchSize).optional(),
    rateLimit: z.strictObject({ requests: z.int().min(1).max(maxHTTPRequests), period: httpPeriods }).optional(),
    origin: z.string().optional(), url: binding.optional(), method: z.enum(httpMethods).optional(),
    bodyMode: z.enum(['none', 'raw', 'record', 'fields', 'changes']).optional(),
    rawBody: z.string().optional(), bodyFields: z.string().array().max(1000).optional(),
    headerEntries: httpEntry.array().max(20).optional(), bodyEntries: httpEntry.array().max(100).optional(),
    timeoutSeconds: z.int().min(1).max(10).optional(), headers: bindings.optional(), body: binding.optional(),
  }).optional(),
  destination: z.guid().optional(), seconds: z.int().min(1).max(31536000).optional(),
  assignee: binding.optional(), form: parameters.optional(), task: taskSchema.optional(),
})
// The recursive wire type keeps JSON literals encoded only in editor buffers.
export type Graph = { start: string; nodes: Record<string, Step> }
export type Step = z.output<typeof stepFields> & { body?: Graph; branches?: Graph[] }
type WireGraph = { start: string; nodes: Record<string, WireStep> }
type WireStep = z.input<typeof stepFields> & { body?: WireGraph; branches?: WireGraph[] }
const nested: z.ZodType<Graph, WireGraph> = z.lazy(() => z.strictObject({ start: z.string(), nodes: z.record(workflowKey, node) }))
const node: z.ZodType<Step, WireStep> = stepFields.extend({
  body: nested.optional(), branches: nested.array().min(2).max(8).optional(),
})
export const maxEventConditions = 32
const eventCondition = z.strictObject({
  events: z.string().array().optional(), beforeFilter: z.record(z.string(), z.json()).optional(),
  fields: z.string().array().max(200).optional(), fieldMode: z.enum(['any', 'all']).optional(),
  filter: z.record(z.string(), z.json()).optional(), relationKey: z.string().optional(), targetKey: z.string().optional(),
})
export type EventCondition = z.infer<typeof eventCondition>
const trigger = eventCondition.extend({
  conditions: eventCondition.array().max(maxEventConditions).optional(),
  offsetSeconds: z.int().min(-31536000).max(31536000).optional(), startAt: z.iso.datetime({ offset: true }).optional(),
  intervalSeconds: z.int().min(60).max(31536000).optional(),
  dateField: z.string().optional(), cron: z.string().optional(),
  zone: z.string().optional(), pipeline: z.boolean().optional(), webhookKey: z.guid().optional(),
})
const definition = z.strictObject({
  actionKey: workflowKey.optional(),
  draftTrigger: z.enum(['schedule', 'webhook', 'dateField', 'action']).optional(),
  label: z.string(), object: z.string(), scope: z.enum([...scopes, '']), placements: z.string().array().optional(),
  parameters: parameters.optional(), trigger: trigger.optional(), button: buttonSchema.optional(), start: z.string(), nodes: z.record(workflowKey, node),
  triggerPosition: position.optional(), suppressTriggers: z.boolean().optional(), compensation: workflowKey.optional(),
})
export const outgoingSettings = definition.pick({ label: true, object: true, parameters: true, actionKey: true }).extend({
  scope: z.enum(['record', 'object', 'global']),
  trigger, http: stepFields.shape.http.unwrap(), active: z.boolean(),
  primaryDisabled: z.boolean().optional(),
  additional: z.strictObject({
    active: z.boolean(), origin: z.string(), keepURL: z.boolean().optional(),
    url: z.strictObject({ literal: z.string() }).optional(),
  }).optional(),
  keepURL: z.boolean().optional(), keepBody: z.boolean().optional(), keepHeaders: z.boolean().optional(),
})

export const versionFields = {
  versions: z.array(z.int().positive()).optional(),
  workingVersion: z.int().positive().optional(), activeVersion: z.int().nonnegative().optional(),
}
export const draftSchema = z.object({
  ...versionFields,
  integrationLabels: z.record(z.string(), z.string()).optional(),
  publishedInputs: z.object({ label: z.string(), scope: z.enum(scopes), parameters: parameters.optional() }).optional(),
  revision: z.int().positive(), published: z.int().nonnegative(), publishedWebhook: z.boolean().optional(), publishedAction: z.boolean().optional(), definition,
  previousVersion: z.int().positive().optional(), previousWebhook: z.boolean().optional(),
})
export const managedAction = z.strictObject({
  key: workflowKey, process: workflowKey.optional(), outgoingId: z.guid().optional(), outgoingLabel: z.string().optional(), revision: z.int().positive(), published: z.int().nonnegative(),
  settings: definition.pick({ label: true, object: true, placements: true, parameters: true, button: true })
    .extend({ scope: z.enum([...actionScopes, '']) }),
}).refine(item => !(item.process && item.outgoingId))
export const actionCatalog = z.object({
  items: managedAction.transform(({ settings, ...row }) => ({ ...row, ...settings, scope: settings.scope || undefined })).array(),
  nextCursor: workflowKey.optional(),
})
export const columnAutomations = z.strictObject({ key: workflowKey, phase: z.enum(['before', 'after']) }).array().optional()
export const catalog = z.object({
  items: draftSchema.omit({ definition: true, publishedInputs: true, integrationLabels: true }).extend({
    process: workflowKey.optional(), outgoingId: z.guid().optional(), outgoingLabel: z.string().optional(), hasPublishedInputs: z.boolean().optional(),
    key: workflowKey, object: z.string(), label: z.string(),
    actionKey: workflowKey.optional(), previousAction: z.boolean().optional(),
    publishedLabel: z.string().optional(), publishedObject: z.string().optional(), pipeline: z.boolean().optional(), beforeSave: z.boolean().optional(),
    scope: z.enum(actionScopes).optional(), placements: z.string().array().optional(), button: buttonSchema.optional(),
    publishedScope: z.enum(scopes).optional(), webhook: z.boolean().optional(), combined: z.boolean().optional(),
  }).array(),
  nextCursor: workflowKey.optional(),
})
export type Binding = z.infer<typeof binding>
export type Command = z.infer<typeof command>
export type Definition = z.infer<typeof definition>
export type Draft = z.infer<typeof draftSchema>

export function saveDefinition(value: Definition, unfinished?: string) {
  const draftTrigger = unfinished ? definition.shape.draftTrigger.parse(unfinished) : undefined
  return z.encode(definition, { ...value, draftTrigger })
}

// The trigger is projected from the definition. It cannot collide with a legal step key.
export const triggerId = '$trigger'

// Inline event fields remain valid on existing definitions. Keep other
// launch methods outside the list when the author adds an alternative.
export function splitTrigger(trigger: NonNullable<Definition['trigger']>) {
  const { events, fields, fieldMode, filter, beforeFilter, relationKey, targetKey, conditions, ...sources } = trigger
  const inline = { events, fields, fieldMode, filter, beforeFilter, relationKey, targetKey }
  return { sources, rows: conditions ?? [inline] }
}

export function triggerKind(d: Definition) {
  const tr = d.trigger
  const sources = [
    ...d.actionKey || d.placements?.length ? ['action'] : [],
    ...tr?.conditions?.length ? ['conditions'] : tr?.events ?? [],
    ...tr?.pipeline ? ['pipeline'] : [],
    ...tr?.cron || tr?.startAt ? ['schedule'] : [],
    ...tr?.dateField ? ['dateField'] : [],
    ...tr?.webhookKey ? ['webhook'] : [],
  ]
  return sources.length > 1 ? 'combined' : sources[0] ?? 'subworkflow'
}

export function newProcessKey() {
  return 'wf' + crypto.randomUUID().replaceAll('-', '')
}

export function newDraft(object: string, pipeline = false, label = 'Untitled-01', manual = false): Draft {
  return { revision: 0, published: 0, definition: {
    object, label, start: '', nodes: {},
    ...pipeline ? { scope: 'record', trigger: { pipeline: true } } as const : { scope: 'object' as const, draftTrigger: manual ? 'action' : undefined },
  } }
}

export function nextStepKey(kind: Block, keys: string[]) {
  const base = kind === 'compound-command' ? 'compoundCommand' : kind
  let key = base
  for (let suffix = 2; keys.includes(key); suffix++) key = base + suffix
  return key
}

export function branching(kind: Kind) {
  return kind === 'approval' || kind === 'condition'
}

// A task type may still be restricted to a single board.
// TaskBoard.name is required. The query language checks links with has,
// and an absent board yields null on the related name.
export function taskBoardFilter(board: string | null | undefined) {
  if (board === undefined) return
  const shared = { field: 'board.name', op: 'isNull' }
  return board === null ? shared : { op: 'or', args: [shared, { field: 'board', op: 'has', value: board }] }
}

export function newCommand(object: string, op: Command['op'] = 'create'): Command {
  return { object, op }
}

export function stepBlock(step: Step): Block {
  if (step.kind === 'read' && step.object === 'Task') return 'readTask'
  const command = step.kind === 'command' && step.commands?.[0]
  if (!command) return step.kind
  if (command.object === 'Task' && command.op === 'create') return 'createTask'
  if (command.object === 'Task' && command.op === 'update') return 'updateTask'
  return command.op
}

export function stepTitle(step: Step, w: (key: string) => string) {
  return step.label?.trim() || w(stepBlock(step))
}

function step(kind: Block, { object, scope }: Definition, next?: string): Step {
  const id = scope === 'record' ? { ref: 'context.id' } : undefined
  const current = id ? { id, version: { ref: 'context.version' } } : {}
  if (kind === 'readTask') return { kind: 'read', object: 'Task', next, query: { limit: 50 } }
  if (kind === 'createTask' || kind === 'updateTask') {
    return { kind: 'command', next, commands: [kind === 'createTask' ? newCommand('Task')
      : { ...newCommand('Task', 'update'), ...(object === 'Task' && current) }] }
  }
  if (kind === 'create' || kind === 'update' || kind === 'transition' || kind === 'link' ||
    kind === 'unlink' || kind === 'delete' || kind === 'restore') {
    return { kind: 'command', next, commands: [{ ...newCommand(object, kind),
      ...(kind !== 'create' && kind !== 'restore' && current) }] }
  }
  const base = { kind, next }
  switch (kind) {
    case 'end': return { kind }
    case 'wait': return { ...base, seconds: 60 }
    case 'read': return { ...base, object, id }
    case 'approval': return { ...base, else: next, assignee: { ref: 'context.actor' } }
    case 'form': return { ...base, assignee: { ref: 'context.actor' } }
    case 'condition': return { ...base, else: next }
    case 'command':
    case 'compound-command': return { ...base, commands: [newCommand(object)] }
    case 'parallel': return { ...base, branches: [{ start: '', nodes: {} }, { start: '', nodes: {} }] }
    case 'foreach': return { ...base, limit: 200, items: scope === 'selection' ? { ref: 'context.ids' } : undefined,
      body: { start: '', nodes: {} } }
    default: return base
  }
}

function redirect(nodes: Definition['nodes'], from: string, to?: string) {
  return Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, {
    ...node, ...(node.next === from ? { next: to } : {}), ...(node.else === from ? { else: to } : {}),
  }]))
}

// Insert on a selected edge, or just before a terminal step. This keeps
// both incoming branches at a join connected when extending a process.
export function addNode(d: Definition, selected: string, edge: Target, name: string, kind: Block): Definition {
  const source = d.nodes[selected]
  let start = d.start
  let nodes = { ...d.nodes }
  let next: string | undefined
  if (!source) {
    if (kind !== 'end' && Object.hasOwn(nodes, start)) next = start
    start = name
  }
  else if (source.kind === 'end') {
    if (kind !== 'end') {
      nodes = redirect(nodes, selected, name)
      next = selected
      if (start === selected) start = name
    }
  } else {
    next = source[edge]
    nodes[selected] = { ...source, [edge]: name }
  }
  const added = step(kind, d, next)
  if (added.body && source?.query) added.items = { ref: selected + '.items' }
  nodes[name] = added
  return { ...d, start, nodes }
}

export function removeNode(d: Definition, name: string): Definition {
  const step = d.nodes[name]
  const next = branching(step.kind) && step.next !== step.else || step.next === name ? undefined : step.next
  const nodes = redirect(d.nodes, name, next)
  delete nodes[name]
  return { ...d, nodes, start: d.start === name ? next || Object.keys(nodes)[0] || '' : d.start }
}

type GraphIssue = {
  kind: 'cycle' | 'noStart' | 'emptyLoop' | 'emptyBranch' | 'missingNext' | 'missingYes' | 'missingNo' | 'disconnected'
  node: string
  branch?: Branch
}

export function graphProblem({ start, nodes }: Graph, owner = triggerId, branch?: Branch): GraphIssue | undefined {
  if (!Object.hasOwn(nodes, start)) {
    return { kind: branch === 'body' ? 'emptyLoop' : branch ? 'emptyBranch' : 'noStart', node: owner, branch }
  }
  const seen = new Set<string>()
  const visiting = new Set<string>()
  function visit(key: string): GraphIssue | undefined {
    if (visiting.has(key)) return { kind: 'cycle', node: key }
    if (seen.has(key)) return
    visiting.add(key)
    const node = nodes[key]
    if (node.body) {
      const problem = graphProblem(node.body, key, 'body')
      if (problem) return problem
    }
    for (const [index, graph] of node.branches?.entries() ?? []) {
      const problem = graphProblem(graph, key, branchPort(index))
      if (problem) return problem
    }
    if (node.kind !== 'end') {
      for (const edge of branching(node.kind) ? targets : ['next'] as const) {
        const target = node[edge]
        if (!target && (branch || node.kind === 'parallel' || node.kind === 'command' && Object.keys(nodes).length === 1 ||
          node.kind === 'approval' && node.task?.decision === (edge === 'next' ? 'reject' : 'approve'))) continue
        if (!target || !Object.hasOwn(nodes, target)) {
          return { node: key, branch: edge, kind: edge === 'else' ? 'missingNo' : branching(node.kind) ? 'missingYes' : 'missingNext' }
        }
        const issue = visit(target)
        if (issue) return issue
      }
    }
    visiting.delete(key)
    seen.add(key)
  }
  const issue = visit(start)
  if (issue) return issue
  const orphan = Object.keys(nodes).find(key => !seen.has(key))
  if (orphan) return { kind: 'disconnected', node: orphan }
}

// A binding can use outputs that dominate this step, including the values
// from before a branch when both paths rejoin. The server verifies types.
export function availableReferences(d: Definition, name: string, inherited?: string[]) {
  const values = ['context.actor']
  if (d.scope === 'record') values.push('context.id', 'context.version')
  if (d.scope === 'selection') values.push('context.ids')
  if (d.trigger?.pipeline) values.push('context.from', 'context.to')
  for (const key of Object.keys(d.parameters ?? {})) values.push('input.' + key)
  if (inherited) values.splice(0, values.length, ...inherited)
  // Incomplete drafts still need references while a branch is being built.
  const visiting = new Set<string>()
  const memo = new Map<string, string[]>()
  function before(key: string): string[] {
    const saved = memo.get(key)
    if (saved) return saved
    if (key === d.start || visiting.has(key)) return []
    visiting.add(key)
    const parents = Object.entries(d.nodes).filter(([, step]) => step.kind !== 'end' &&
      (step.next === key || branching(step.kind) && step.else === key))
    const paths = parents.map(([id]) => [...before(id), id])
    const ids = (paths[0] ?? []).filter(id => paths.every(path => path.includes(id)))
    visiting.delete(key)
    memo.set(key, ids)
    return ids
  }
  for (const id of before(name)) {
    const step = d.nodes[id]
    if (step.kind === 'read') {
      if (step.query) values.push(id + '.ids', id + '.items', id + '.count', id + '.total')
      else values.push(id + '.id', id + '.version', ...(step.fields ?? []).map(key => id + '.' + key))
    }
    if (step.kind === 'call') values.push(id + '.result')
    if (step.kind === 'http' && step.http?.method) values.push(id + '.status', id + '.body', id + '.contentType')
    if (step.kind === 'approval') values.push(id + '.approved', id + '.comment')
    if (step.kind === 'form' || step.kind === 'approval') values.push(...Object.keys(step.form ?? {}).map(key => id + '.' + key))
    const command = step.commands?.at(-1)
    if (command && command.op !== 'delete') values.push(id + '.id', id + '.version')
  }
  return values
}

export type Branch = Target | 'body' | `branch${number}`
export function isInner(branch: Branch): branch is Exclude<Branch, Target> {
  return branch !== 'next' && branch !== 'else'
}
export function innerGraph(step: Step | undefined, branch: Branch) {
  if (!isInner(branch)) return undefined
  return branch === 'body' ? step?.body : step?.branches?.[Number(branch.slice(6))]
}
export function branchPort(index: number): Branch {
  return `branch${index}`
}
export type Location = { graph: Graph; owner?: string; inherited?: string[]; step: Step }

// Keys are unique across the definition. Edges and entry points are local
// to one graph, including the graphs nested inside a loop.
export function stepLocations(definition: Definition) {
  const result = new Map<string, Location>()
  function collect(graph: Graph, owner?: string, inherited?: string[], parents: Graph[] = []) {
    // A branch can loop over an outer query serialized after the branch.
    // Resolve its columns from the enclosing graphs regardless of traversal order.
    const scopes = [graph, ...parents]
    for (const [id, step] of Object.entries(graph.nodes)) {
      result.set(id, { graph, owner, inherited, step })
      if (!step.body && !step.branches) continue
      const outer = availableReferences({ ...definition, ...graph }, id, inherited)
      step.branches?.forEach(branch => collect(branch, id, outer, scopes))
      if (!step.body) continue
      const refs = outer.filter(key => !key.startsWith('loop.'))
      refs.push('loop.item', 'loop.index')
      if (step.items && 'ref' in step.items) {
        const [source, field] = step.items.ref.split('.')
        const read = scopes.find(scope => Object.hasOwn(scope.nodes, source))?.nodes[source]
        if (field === 'items' && read?.query) {
          refs.push('loop.item.id', 'loop.item.version', ...(read.fields ?? []).map(key => 'loop.item.' + key))
        }
        const parameter = source === 'input' ? definition.parameters?.[field] : read?.form?.[field]
        for (const column of Object.keys(parameter?.columns ?? {})) refs.push('loop.item.' + column)
      }
      collect(step.body, id, refs, scopes)
    }
  }
  collect(definition)
  return result
}

export function changeGraph(definition: Definition, scope: Graph, change: (local: Definition) => Graph): Definition {
  function replace(graph: Graph): Graph {
    if (graph === scope) {
      const { nodes, start } = change({ ...definition, ...graph })
      return { nodes, start }
    }
    for (const [id, step] of Object.entries(graph.nodes)) {
      if (step.branches) {
        const branches = step.branches.map(replace)
        if (branches.some((branch, i) => branch !== step.branches?.[i])) {
          return { ...graph, nodes: { ...graph.nodes, [id]: { ...step, branches } } }
        }
      }
      if (!step.body) continue
      const body = replace(step.body)
      if (body !== step.body) return { ...graph, nodes: { ...graph.nodes, [id]: { ...step, body } } }
    }
    return graph
  }
  return { ...definition, ...replace(definition) }
}

export function moveSteps(definition: Definition, positions: Map<string, Point | undefined>): Definition {
  function move(graph: Graph): Graph {
    const nodes = Object.fromEntries(Object.entries(graph.nodes).map(([id, step]) => {
      const next = positions.has(id) ? { ...step, position: positions.get(id) } : step
      if (next.branches) return [id, { ...next, branches: next.branches.map(move) }]
      return [id, next.body ? { ...next, body: move(next.body) } : next]
    }))
    return { start: graph.start, nodes }
  }
  return { ...definition, ...move(definition),
    triggerPosition: positions.has(triggerId) ? positions.get(triggerId) : definition.triggerPosition }
}

export function canConnect(definition: Definition, locations: Map<string, Location>, source: string, branch: Branch, target: string) {
  const from = locations.get(source)
  const scope = source === triggerId ? definition : isInner(branch) ? innerGraph(from?.step, branch) : from?.graph
  if (!scope || locations.get(target)?.graph !== scope || source === target || from?.step.kind === 'end') return false
  if (branch === 'else' && (!from || !branching(from.step.kind))) return false
  if (source === triggerId || isInner(branch)) return !scope.start
  if (from?.step[branch]) return false
  const seen = new Set<string>()
  function reachesSource(id?: string): boolean {
    if (!id || seen.has(id)) return false
    if (source === id) return true
    seen.add(id)
    const step = locations.get(id)?.step
    return !!step && (reachesSource(step.next) || reachesSource(step.else))
  }
  return !reachesSource(target)
}
