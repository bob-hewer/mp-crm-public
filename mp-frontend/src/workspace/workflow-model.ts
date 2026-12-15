import { z } from 'zod'

export const workflowKey = z.string().regex(/^[a-z][A-Za-z0-9]{0,62}$/)
export const parameters = z.record(workflowKey, z.strictObject({
  kind: z.string(), label: z.string().optional(), required: z.boolean().optional(),
}))
export const buttonSchema = z.strictObject({
  label: z.string().optional(), iconOnly: z.boolean().optional(), position: z.int().min(-100).max(100).optional(),
  color: z.enum(['blue', 'green', 'teal', 'orange', 'red', 'purple', 'pink', 'slate']).optional(),
  icon: z.enum(['bolt', 'play', 'check', 'send', 'edit', 'copy', 'clock', 'mail', 'file', 'user', 'star', 'flag']).optional(),
  variant: z.enum(['outline', 'solid', 'soft', 'ghost', 'link']).optional(),
})
export type WorkflowButton = z.infer<typeof buttonSchema>
export const taskSchema = z.strictObject({
  title: z.string().optional(), description: z.string().optional(), approve: z.string().optional(), reject: z.string().optional(),
})
export type Parameters = z.infer<typeof parameters>
export const stepGroups = {
  records: ['read', 'command', 'compound-command'],
  people: ['form', 'approval'],
  flow: ['condition', 'wait', 'foreach', 'end'],
  services: ['call', 'http'],
} as const
export const kinds = Object.values(stepGroups).flat()
export const operations = ['create', 'update', 'delete', 'transition', 'link', 'unlink'] as const
export const scopes = ['object', 'record', 'selection'] as const
export const valueTypes = ['text', 'integer', 'decimal', 'boolean', 'uuid', 'date', 'datetime', 'json']
export const targets = ['next', 'else'] as const
export type Target = typeof targets[number]
export type Kind = typeof kinds[number]

const ref = z.strictObject({ ref: z.string().min(1) })
const expression = z.strictObject({ expression: z.string().min(1) })
const text = z.strictObject({ literal: z.string() })
const json = z.strictObject({ json: z.string().refine(value => {
  try { return z.json().safeParse(JSON.parse(value)).success } catch { return false }
}) })
// Keep partially typed JSON in the editor. Only the binding's value is
// decoded, so arbitrary object keys inside a literal stay unchanged.
const binding = z.codec(
  z.union([ref, expression, z.strictObject({ literal: z.json() })]),
  z.union([ref, expression, text, json]),
  {
    decode: b => 'literal' in b
      ? typeof b.literal === 'string' ? { literal: b.literal } : { json: JSON.stringify(b.literal) } : b,
    encode: b => 'json' in b ? { literal: z.json().parse(JSON.parse(b.json)) } : b,
  },
)
const bindings = z.record(z.string(), binding)
const command = z.strictObject({
  op: z.enum(operations), object: z.string(), id: binding.optional(), version: binding.optional(),
  values: bindings.optional(), to: z.string().optional(), field: z.string().optional(),
  targetObject: z.string().optional(), targetId: binding.optional(),
})
const node = z.strictObject({
  kind: z.enum(kinds), next: workflowKey.optional(), else: workflowKey.optional(),
  commands: command.array().min(1).max(32).optional(), object: z.string().optional(), id: binding.optional(),
  fields: z.string().array().optional(), test: binding.optional(), process: workflowKey.optional(),
  items: binding.optional(), limit: z.int().min(1).max(200).optional(), with: bindings.optional(),
  destination: z.guid().optional(), seconds: z.int().min(1).max(31536000).optional(),
  assignee: binding.optional(), form: parameters.optional(), task: taskSchema.optional(),
})
const trigger = z.strictObject({
  events: z.string().array().optional(), dateField: z.string().optional(), cron: z.string().optional(),
  zone: z.string().optional(), pipeline: z.boolean().optional(), webhookKey: z.guid().optional(),
})
const definition = z.strictObject({
  label: z.string(), object: z.string(), scope: z.enum([...scopes, '']), placements: z.string().array().optional(),
  parameters: parameters.optional(), trigger: trigger.optional(), button: buttonSchema.optional(), start: z.string(), nodes: z.record(workflowKey, node),
  suppressTriggers: z.boolean().optional(), compensation: workflowKey.optional(),
})
export const draftSchema = z.object({
  revision: z.int().positive(), published: z.int().nonnegative(), publishedWebhook: z.boolean().optional(), definition,
})
export const catalog = z.object({
  items: draftSchema.omit({ definition: true }).extend({
    key: workflowKey, object: z.string(), label: z.string(),
    publishedLabel: z.string().optional(), publishedObject: z.string().optional(), pipeline: z.boolean().optional(),
    scope: z.enum(scopes).optional(), placements: z.string().array().optional(), button: buttonSchema.optional(),
    publishedScope: z.enum(scopes).optional(), webhook: z.boolean().optional(), combined: z.boolean().optional(),
  }).array(),
  nextCursor: workflowKey.optional(),
})
export type Binding = z.infer<typeof binding>
export type Command = z.infer<typeof command>
export type Step = z.infer<typeof node>
export type Definition = z.infer<typeof definition>
export type Draft = z.infer<typeof draftSchema>

export function saveDefinition(value: Definition) {
  return z.encode(definition, value)
}

// The trigger is projected from the definition. It cannot collide with a legal step key.
export const triggerId = '$trigger'

export function triggerKind(d: Definition) {
  const tr = d.trigger
  const sources = [
    ...d.placements?.length ? ['action'] : [],
    ...tr?.events ?? [],
    ...tr?.pipeline ? ['pipeline'] : [],
    ...tr?.cron ? ['schedule'] : [],
    ...tr?.dateField ? ['dateField'] : [],
    ...tr?.webhookKey ? ['webhook'] : [],
  ]
  return sources.length > 1 ? 'combined' : sources[0] ?? 'subworkflow'
}

export function newDraft(object: string, pipeline = false, label = 'Untitled-01', manual = true): Draft {
  return { revision: 0, published: 0, definition: {
    object, label, start: '', nodes: {},
    ...pipeline ? { scope: 'record', trigger: { pipeline: true } } as const : { scope: 'object' as const, placements: manual ? ['button'] : undefined },
  } }
}

export function nextStepKey(kind: Kind, keys: string[]) {
  const base = kind === 'compound-command' ? 'compoundCommand' : kind
  let key = base
  for (let suffix = 2; keys.includes(key); suffix++) key = base + suffix
  return key
}

export function branching(kind: Kind) {
  return kind === 'approval' || kind === 'condition'
}

export function newCommand(object: string, op: Command['op'] = 'create'): Command {
  return op === 'create' ? { object, op } : { object, op, id: { ref: 'context.id' } }
}

function step(kind: Kind, object: string, next?: string): Step {
  const base = { kind, next }
  switch (kind) {
    case 'end': return { kind }
    case 'wait': return { ...base, seconds: 60 }
    case 'read': return { ...base, object, id: { ref: 'context.id' } }
    case 'approval': return { ...base, else: next, assignee: { ref: 'context.actor' } }
    case 'form': return { ...base, assignee: { ref: 'context.actor' } }
    case 'condition': return { ...base, else: next }
    case 'command':
    case 'compound-command': return { ...base, commands: [newCommand(object)] }
    case 'foreach': return { ...base, limit: 200, items: { ref: 'context.ids' } }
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
export function addNode(d: Definition, selected: string, edge: Target, name: string, kind: Kind): Definition {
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
  nodes[name] = step(kind, d.object, next)
  return { ...d, start, nodes }
}

export function removeNode(d: Definition, name: string): Definition {
  const step = d.nodes[name]
  const next = step.next === name ? undefined : step.next
  const nodes = redirect(d.nodes, name, next)
  delete nodes[name]
  return { ...d, nodes, start: d.start === name ? next || Object.keys(nodes)[0] || '' : d.start }
}

export function graphProblem({ start, nodes }: Definition) {
  if (!Object.hasOwn(nodes, start)) return 'edges'
  const seen = new Set<string>()
  const visiting = new Set<string>()
  function visit(key: string): 'cycle' | 'edges' | undefined {
    if (visiting.has(key)) return 'cycle'
    if (seen.has(key)) return
    if (!Object.hasOwn(nodes, key)) return 'edges'
    visiting.add(key)
    const node = nodes[key]
    if (node.kind !== 'end' && !(node.kind === 'command' && Object.keys(nodes).length === 1 && !node.next)) {
      for (const edge of branching(node.kind) ? targets : ['next'] as const) {
        const issue = visit(node[edge] ?? '')
        if (issue) return issue
      }
    }
    visiting.delete(key)
    seen.add(key)
  }
  return visit(start) ?? (seen.size !== Object.keys(nodes).length ? 'disconnected' : undefined)
}

// A binding can use outputs that dominate this step, including the values
// from before a branch when both paths rejoin. The server verifies types.
export function availableReferences(d: Definition, name: string) {
  const values = ['context.actor']
  if (d.scope === 'record') values.push('context.id')
  if (d.scope === 'selection') values.push('context.ids')
  if (d.trigger?.pipeline) values.push('context.from', 'context.to')
  for (const key of Object.keys(d.parameters ?? {})) values.push('input.' + key)
  if (graphProblem(d)) return values
  const memo = new Map<string, string[]>()
  function before(key: string): string[] {
    const saved = memo.get(key)
    if (saved) return saved
    const parents = Object.entries(d.nodes).filter(([, step]) => step.kind !== 'end' &&
      (step.next === key || branching(step.kind) && step.else === key))
    const paths = parents.map(([id]) => [...before(id), id])
    const ids = (paths[0] ?? []).filter(id => paths.every(path => path.includes(id)))
    memo.set(key, ids)
    return ids
  }
  for (const id of before(name)) {
    const step = d.nodes[id]
    if (step.kind === 'read') values.push(id + '.id', id + '.version', ...(step.fields ?? []).map(key => id + '.' + key))
    if (step.kind === 'form') values.push(...Object.keys(step.form ?? {}).map(key => id + '.' + key))
    const command = step.commands?.at(-1)
    if (command && command.op !== 'delete') values.push(id + '.id', id + '.version')
  }
  return values
}
