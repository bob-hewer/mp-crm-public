import { z } from 'zod'
import { relation, type Definition } from './builder-model'
import { options } from './schema'

export const kinds = ['start', 'normal', 'success', 'failure'] as const
const limits = { wip: z.int().optional(), perAssignee: z.int().optional() }
const fields = z.string().array().optional()
const predicates = z.record(z.string(), z.json()).array().optional()
const stage = z.strictObject({
  key: z.string(), kind: z.enum(kinds), ...limits, required: fields, entry: predicates, exit: predicates,
})
const effect = z.strictObject({
  field: z.string(), kind: z.enum(['actor', 'now', 'clear', 'set']), value: z.json().optional(),
})
const transition = z.strictObject({
  from: z.string(), to: z.string(), roles: fields, required: fields, effects: effect.array().optional(), hooks: fields,
})
const alternative = z.strictObject({
  key: z.string(), assignee: z.string().optional(), ...limits, stages: stage.array(), transitions: transition.array(),
})
const graph = alternative.extend({
  field: z.string(), key: z.string().optional(), selector: z.string().optional(), alternatives: alternative.array().optional(),
})
export type Graph = z.infer<typeof graph>
export type Stage = z.infer<typeof stage>
export type Effect = z.infer<typeof effect>
export type Transition = z.infer<typeof transition>
type Labels = Record<typeof kinds[number] | 'stage', string>

export function readGraph(source: Definition, key?: string): Graph | undefined {
  const root = graph.safeParse(source.settings?.pipeline).data
  if (!root || !key || root.key === key) return root
  const selected = root.alternatives?.find(other => other.key === key)
  return selected && { ...selected, field: root.field, selector: root.selector }
}

export function writeGraph(source: Definition, next: Graph): Definition {
  // Clear optional properties completely. Nulls and empty lists have a
  // different meaning (or are invalid) in the published settings schema.
  const root = readGraph(source)
  if (root?.alternatives && next.key && next.key !== root.key) {
    // Replace just the selected graph. The shared fields and primary
    // graph stay at the root of the authored pipeline setting.
    const { field, selector, alternatives, ...body } = next
    next = { ...root, alternatives: root.alternatives.map(other =>
      other.key === body.key ? { ...body, key: other.key } : other) }
  }
  const pipeline = z.json().parse(JSON.parse(JSON.stringify(next)))
  return { ...source, settings: { ...source.settings, pipeline } }
}

export function addPipeline(source: Definition, key: string, label: string, primary: string, selectorLabel: string) {
  const root = readGraph(source)
  if (!root) return source
  let selector = root.selector ?? 'pipeline'
  if (!root.selector) {
    for (let i = 2; source.fields?.[selector]; i++) selector = 'pipeline' + i
  }
  const first = root.key ?? 'main'
  const field = source.fields?.[selector]
  const current = field?.settings?.options
  const options = Array.isArray(current) ? current : [{ key: first, label: primary }]
  const settings = { ...field?.settings, label: field?.settings?.label ?? selectorLabel,
    defaultValue: first, options: [...options, { key, label }] }
  // Start with a simple graph using shared statuses, with no inherited
  // business effects, process launches, guards or capacity constraints.
  const stages = root.stages.filter(stage => stage.kind !== 'normal').map(({ key, kind }) => ({ key, kind }))
  const start = stages.find(stage => stage.kind === 'start')
  if (!start) return source
  const transitions = stages.filter(terminal).map(stage => ({ from: start.key, to: stage.key }))
  return writeGraph({ ...source, fields: { ...source.fields, [selector]: { ...field, type: 'enum', settings } } }, {
    ...root, selector, key: first, alternatives: [...(root.alternatives ?? []), { key, stages, transitions }],
  })
}

export type Catalogs = Record<string, NonNullable<Definition['settings']>[string][]>

export function stageOptions(source: Definition, key: string, available?: Catalogs) {
  const settings = { ...source.fields?.[key]?.settings }
  const catalog = z.object({ kind: z.literal('catalog'), catalogId: z.string() }).safeParse(settings.optionSource).data
  const lists = source.settings?.optionCatalogs
  if (catalog) {
    const local = lists && typeof lists === 'object' && !Array.isArray(lists) ? lists[catalog.catalogId] : undefined
    settings.options = local ?? available?.[catalog.catalogId] ?? []
  }
  return options({ type: 'enum', settings, create: false, update: false, multiple: false, attributes: [] })
}

export function eligibleFields(source: Definition, available?: Catalogs) {
  return Object.entries(source.fields ?? {}).flatMap(([key, { type, settings }]) => {
    if (type !== 'enum' || settings?.archived || settings?.deleted || settings?.allowCustomOptions ||
      settings?.systemManaged || settings?.editability && settings.editability !== 'editable') return []
    const active = stageOptions(source, key, available).filter(item => item.active)
    return active.length >= 3 && active.length <= 200 ? [key] : []
  })
}

export function userFields(source: Definition) {
  return Object.entries(source.fields ?? {}).flatMap(([key, { type, settings }]) => {
    const target = relation.safeParse(source.relations?.[key]).data
    return type === 'relation' && !settings?.archived && !settings?.deleted && !target?.inverseOf &&
      target?.targets.length === 1 && target.targets[0] === 'User' ? [key] : []
  })
}

export function activatePipeline(source: Definition, field: string | undefined, labels: Labels, fieldOnly = false, available?: Catalogs) {
  if (!field) {
    field = 'stage'
    for (let i = 2; source.fields?.[field]; i++) field = 'stage' + i
    const options = [
      { key: 'new', label: labels.start, color: '#3b82f6' },
      { key: 'work', label: labels.normal, color: '#8b5cf6' },
      { key: 'won', label: labels.success, color: '#16a34a' },
      { key: 'lost', label: labels.failure, color: '#e11d48' },
    ]
    source = { ...source, fields: { ...source.fields, [field]: { type: 'enum', settings: { label: labels.stage, options } } } }
  }
  if (fieldOnly) return source
  const keys = stageOptions(source, field, available).filter(option => option.active).map(option => option.key)
  const first = source.fields?.[field]?.settings?.defaultValue
  if (typeof first === 'string' && keys.includes(first)) keys.unshift(...keys.splice(keys.indexOf(first), 1))
  const stages = keys.map((key, index): Stage => ({
    key, kind: index === 0 ? 'start' : index === keys.length - 1 ? 'failure' :
      index === keys.length - 2 ? 'success' : 'normal',
  }))
  const transitions = keys.slice(0, -2).flatMap((from, i) => [{ from, to: keys[i + 1] }, { from, to: keys[keys.length - 1] }])
  return writeGraph(source, { field, stages, transitions })
}

export function saveStage(source: Definition, pipeline: Graph, stage: Stage, label: string, color: string, position: number) {
  const current = pipeline.stages.find(item => item.key === stage.key)
  const stages = pipeline.stages.filter(item => item !== current).map(item =>
    stage.kind !== 'normal' && item.kind === stage.kind ? { ...item, kind: current?.kind ?? 'normal' } : item)
  stages.splice(position, 0, stage)
  const field = source.fields?.[pipeline.field]
  if (!field || field.type !== 'enum') return source
  const settings = { ...field?.settings }
  if (Array.isArray(settings.options)) {
    const index = settings.options.findIndex(item =>
      typeof item === 'string' ? item === stage.key : item && !Array.isArray(item) && typeof item === 'object' && item.key === stage.key)
    const previous = settings.options[index]
    const before = stageOptions(source, pipeline.field).find(option => option.key === stage.key)
    if (!before || before.label !== label || (before.color ?? '') !== color) {
      const updated = { ...(previous && !Array.isArray(previous) && typeof previous === 'object' ? previous : {}),
        key: stage.key, label }
      if ('color' in updated) delete updated.color
      settings.options = [...settings.options]
      settings.options[index < 0 ? settings.options.length : index] = { ...updated, ...(color && { color }) }
    }
  }
  const first = stages.find(item => item.kind === 'start')
  if (first && settings.defaultValue != null && pipeline.key === readGraph(source)?.key) settings.defaultValue = first.key
  const fields = settings.options === field.settings?.options && settings.defaultValue === field.settings?.defaultValue
    ? source.fields : { ...source.fields, [pipeline.field]: { ...field, settings } }
  return writeGraph({ ...source, fields }, { ...pipeline, stages })
}

export function removeStage(pipeline: Graph, key: string) {
  // The graph owns its edges, but existing cards may still use the enum key.
  return { ...pipeline, stages: pipeline.stages.filter(stage => stage.key !== key),
    transitions: pipeline.transitions.filter(edge => edge.from !== key && edge.to !== key) }
}

export function terminal(stage: Stage) {
  return stage.kind === 'success' || stage.kind === 'failure'
}

export function canLink(pipeline: Graph, from: string, to: string, index = -1) {
  const a = pipeline.stages.find(stage => stage.key === from)
  const b = pipeline.stages.find(stage => stage.key === to)
  return !!a && !!b && a !== b && !(terminal(a) && terminal(b)) &&
    !pipeline.transitions.some((edge, i) => i !== index && edge.from === from && edge.to === to)
}

export function graphIssue(pipeline: Graph) {
  const { stages, transitions } = pipeline
  if (!pipeline.assignee && (pipeline.perAssignee || stages.some(item => item.perAssignee))) return 'missingAssignee'
  if (kinds.some(kind => kind !== 'normal' && stages.filter(item => item.kind === kind).length !== 1)) return 'missingKind'
  const start = stages.find(item => item.kind === 'start')!
  const active = new Set(stages.filter(item => !terminal(item)).map(item => item.key))
  const seen = new Set([start.key])
  const pairs = new Map(stages.map(item => [item.key, new Set<string>()]))
  for (const { from, to } of transitions) {
    const outgoing = pairs.get(from)
    if (!outgoing || !pairs.has(to) || from === to || outgoing.has(to) || (!active.has(from) && !active.has(to))) return 'invalidEdge'
    outgoing.add(to)
  }
  for (const from of seen) {
    if (active.has(from)) for (const to of pairs.get(from)!) seen.add(to)
  }
  if (seen.size !== stages.length) return 'unreachable'
}
