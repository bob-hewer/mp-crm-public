import { z } from 'zod'
import { optionLabel, type CatalogOption } from '../ui/catalog-model'
import { objectValue, relation, type Definition, type Manager, type Settings } from './builder-model'
import { defaultPipelineLabel } from './pipeline'
import { initialRoles, initialStages, stagePlan, type StageRoles } from './pipeline-stages'
import { options, translatedOptionLabel } from './schema'
import { columnAutomations } from './workflow-model'

export const kinds = ['start', 'normal', 'success', 'failure'] as const
const limits = { wip: z.int().optional(), perAssignee: z.int().optional() }
const fields = z.string().array().optional()
const predicates = z.record(z.string(), z.json()).array().optional()
const stage = z.strictObject({
  key: z.string(), kind: z.enum(kinds), ...limits, required: fields, exitRequired: fields, entry: predicates, exit: predicates,
  entryAutomations: columnAutomations, exitAutomations: columnAutomations,
})
const effect = z.strictObject({
  field: z.string(), kind: z.enum(['actor', 'now', 'clear', 'set']), value: z.json().optional(),
})
const transition = z.strictObject({
  conditions: predicates, automations: columnAutomations,
  from: z.string(), to: z.string(), disabled: z.boolean().optional(), roles: fields, required: fields, effects: effect.array().optional(), hooks: fields,
})
const alternative = z.strictObject({
  completeLabel: z.string().optional(), cancelLabel: z.string().optional(),
  key: z.string(), assignee: z.string().optional(), ...limits, stages: stage.array(), transitions: transition.array(),
})
const graph = alternative.extend({
  field: z.string(), key: z.string().optional(), label: z.string().optional(),
  selector: z.string().optional(), alternatives: alternative.array().optional(),
})
export type Graph = z.infer<typeof graph>
export type Stage = z.infer<typeof stage>
export type Effect = z.infer<typeof effect>
export type Transition = z.infer<typeof transition>
// Keep existing hooks in the authored document until the user changes a binding.
export function transitionAutomations(edge: Transition) {
  return [...edge.automations ?? [], ...(edge.hooks ?? []).map(key => ({ key, phase: 'after' as const }))]
}

type Labels = Record<typeof kinds[number] | 'stage', string> & { pipeline?: { key: string; label: string } }

// Older single graphs have no authored identity. Keep their display name
// localizable until the user renames them or adds a selector.
export function pipelineRows(root: Graph | undefined, choices: CatalogOption[], locale: string) {
  if (!root) return []
  const names = new Map(choices.map(option => [option.key, optionLabel(option, locale)]))
  return [root, ...(root.alternatives ?? [])].map(item => {
    const key = item.key || 'main'
    const label = root.selector ? names.get(key) || key : root.label || defaultPipelineLabel(locale)
    return { key, label, stages: item.stages.length, transitions: item.transitions.length }
  })
}
export type PipelineRow = ReturnType<typeof pipelineRows>[number]

function selectGraph(root: Graph | undefined, key?: string): Graph | undefined {
  if (!root || !key || (root.key || 'main') === key) return root
  const selected = root.alternatives?.find(other => other.key === key)
  return selected && { ...selected, field: root.field, selector: root.selector }
}

export function readGraph(source: Definition, key?: string): Graph | undefined {
  return selectGraph(graph.safeParse(source.settings?.pipeline).data, key)
}

export function writeGraph(source: Definition, next: Graph): Definition {
  // Clear optional properties completely. Nulls and empty lists have a
  // different meaning (or are invalid) in the published settings schema.
  const root = readGraph(source)
  if (next.cancelLabel && !next.stages.some(stage => stage.kind === 'failure')) next = { ...next, cancelLabel: undefined }
  if (root?.alternatives && next.key && next.key !== root.key) {
    // Replace just the selected graph. The shared fields and primary
    // graph stay at the root of the authored pipeline setting.
    const { field, selector, alternatives, label, ...body } = next
    next = { ...root, alternatives: root.alternatives.map(other =>
      other.key === body.key ? { ...body, key: other.key } : other) }
  }
  const field = source.fields?.[next.field]
  const start = next.stages.find(stage => stage.kind === 'start')
  if (start && field?.settings?.defaultValue != null && field.settings.defaultValue !== start.key) {
    source = { ...source, fields: { ...source.fields, [next.field]: {
      ...field, settings: { ...field.settings, defaultValue: start.key },
    } } }
  }
  const pipeline = z.json().parse(JSON.parse(JSON.stringify(next)))
  return { ...source, settings: { ...source.settings, pipeline } }
}

export function renamePipeline(source: Definition, key: string, label: string, locale: string, catalogs?: Catalogs) {
  const root = readGraph(source)
  if (!root || !selectGraph(root, key)) return source
  if (!root.selector) return writeGraph(source, { ...root, key, label })
  const field = source.fields?.[root.selector]
  const { values, editable } = pipelineOptions(source, root.selector, catalogs)
  if (!field || !editable) return source
  const options = values.map(value => {
    if (choiceKey(value) !== key) return value
    return renameOption(value, key, label, locale)
  })
  return { ...source, fields: { ...source.fields, [root.selector]: { ...field, settings: { ...field.settings, options } } } }
}

export function addPipeline(source: Definition, key: string, label: string, selectorLabel: string, catalogs?: Catalogs) {
  const root = readGraph(source)
  if (!root || selectGraph(root, key)) return source
  let selector = root.selector ?? 'pipeline'
  if (!root.selector) {
    for (let i = 2; source.fields?.[selector]; i++) selector = 'pipeline' + i
  }
  const first = root.key || 'main'
  const field = source.fields?.[selector]
  const { values, canAppend } = pipelineOptions(source, selector, catalogs)
  const choice = stageOptions(source, selector, catalogs).find(item => item.key === key)
  if (root.selector && (choice ? !choice.active : !canAppend)) return source
  let fields = source.fields
  if (!choice) {
    const options = root.selector ? values : [{ key: first, label: root.label || defaultPipelineLabel('en'),
      ...!root.label && { labels: { ru: defaultPipelineLabel('ru'), en: defaultPipelineLabel('en') } } }]
    const settings = { ...field?.settings, label: field?.settings?.label ?? selectorLabel,
      defaultValue: first, options: [...options, { key, label }] }
    fields = { ...fields, [selector]: { ...field, type: 'enum', settings } }
  }
  // Start with a simple graph using shared statuses, with no inherited
  // business effects, process launches, guards or capacity constraints.
  const stages = root.stages.filter(stage => stage.kind !== 'normal').map(({ key, kind }) => ({ key, kind }))
  const start = stages.find(stage => stage.kind === 'start')
  if (!start) return source
  const transitions = stages.filter(terminal).map(stage => ({ from: start.key, to: stage.key }))
  return writeGraph({ ...source, fields }, {
    ...root, selector, key: first, label: undefined,
    alternatives: [...(root.alternatives ?? []), { key, assignee: defaultAssignee(source), stages, transitions }],
  })
}

export type Catalogs = Manager['optionCatalogs']

function choiceKey(value: Settings[string]) {
  return typeof value === 'string' ? value : objectValue(value).key
}

// A draft may append to a private list before publication. Keep the original
// reference and every published value intact, including compact string entries.
export function pipelineOptions(source: Definition, key: string, catalogs?: Catalogs, editCatalog?: boolean) {
  const settings = source.fields?.[key]?.settings
  const { catalogId } = objectValue(settings?.optionSource)
  const linked = typeof catalogId === 'string'
  const list = linked ? catalogs?.[catalogId] : undefined
  const values = Array.isArray(settings?.options) ? settings.options : list?.options ?? []
  // The builder may append to a private catalog through its field. The board
  // submits explicit catalog edits, which require a separate catalog grant.
  const editable = linked ? !!list && !list.readOnly && (editCatalog ?? !list.multiUse) : Array.isArray(settings?.options)
  return {
    values, linked, editable, canAppend: editable && values.length < 1000,
    locked: (id: string) => !editable || !editCatalog && !!list?.options.some(value => choiceKey(value) === id),
  }
}

function renameOption(value: Settings[string], key: string, label: string, locale?: string) {
  const option = objectValue(value)
  if (!locale || !option.labels) return { ...option, key, label }
  const labels = { ...objectValue(option.labels), [locale]: label }
  return { ...option, key, label: locale === 'en' ? label : option.label ?? label, labels }
}

export function stageOptions(source: Definition, key: string, available?: Catalogs, locale?: string) {
  const { values } = pipelineOptions(source, key, available)
  const settings = { options: values.map(value => {
    const label = locale && translatedOptionLabel(value, locale)
    return label ? { ...objectValue(value), label } : value
  }) }
  return options({ type: 'enum', settings, create: false, update: false, multiple: false, attributes: [] })
}

export function eligibleFields(source: Definition, available?: Catalogs) {
  return Object.entries(source.fields ?? {}).flatMap(([key, { type, settings }]) => {
    if (type !== 'enum' || settings?.archived || settings?.deleted || settings?.allowCustomOptions ||
      settings?.systemManaged || settings?.editability && settings.editability !== 'editable') return []
    const active = stageOptions(source, key, available).filter(item => item.active)
    return active.length >= 2 && active.length <= 200 ? [key] : []
  })
}

export function userFields(source: Definition) {
  return Object.entries(source.fields ?? {}).flatMap(([key, { type, settings }]) => {
    const target = relation.safeParse(source.relations?.[key]).data
    return type === 'relation' && !settings?.archived && !settings?.deleted && !settings?.systemManaged &&
      (!settings?.editability || settings.editability === 'editable') && !target?.inverseOf &&
      target?.targets.length === 1 && target.targets[0] === 'User' ? [key] : []
  })
}

// The imported assignee lives under Relations. Other User links can
// represent completely different roles and require an explicit choice.
export function defaultAssignee(source: Definition) {
  const available = userFields(source)
  return ['assignee', 'assign'].find(key => available.includes(key))
}

export function activatePipeline(source: Definition, field: string | undefined, labels: Labels,
  { fieldOnly, available, roles }: { fieldOnly?: boolean; available?: Catalogs; roles?: StageRoles } = {}) {
  if (!field) {
    field = 'stage'
    for (let i = 2; source.fields?.[field]; i++) field = 'stage' + i
    const options = initialStages(labels)
    roles = initialRoles
    source = { ...source, fields: { ...source.fields, [field]: { type: 'enum', settings: { label: labels.stage, options } } } }
  }
  if (fieldOnly) return source
  const keys = stageOptions(source, field, available).filter(option => option.active).map(option => option.key)
  const plan = roles && stagePlan(keys, roles)
  if (!plan) return source
  return writeGraph(source, { ...labels.pipeline, field, assignee: defaultAssignee(source),
    stages: plan.stages, transitions: plan.transitions })
}

export function saveStage(source: Definition, pipeline: Graph, stage: Stage, label: string, color: string, position: number,
  catalogs?: Catalogs, locale?: string, editCatalog?: boolean) {
  const current = pipeline.stages.find(item => item.key === stage.key)
  const stages = pipeline.stages.filter(item => item !== current).map(item =>
    stage.kind !== 'normal' && item.kind === stage.kind ? { ...item, kind: current?.kind ?? 'normal' } : item)
  stages.splice(position, 0, stage)
  const field = source.fields?.[pipeline.field]
  if (!field || field.type !== 'enum') return source
  const settings = { ...field?.settings }
  const { values, canAppend, locked } = pipelineOptions(source, pipeline.field, catalogs, editCatalog)
  const index = values.findIndex(value => choiceKey(value) === stage.key)
  const before = stageOptions(source, pipeline.field, catalogs, locale).find(option => option.key === stage.key)
  if (!current && (before ? !before.active : !canAppend)) return source
  if (!locked(stage.key)) {
    const previous = values[index]
    if (!before || before.label !== label || (before.color ?? '') !== color) {
      const updated = before?.label === label && typeof previous === 'object'
        ? { ...objectValue(previous) } : renameOption(previous, stage.key, label, locale)
      if ('color' in updated) delete updated.color
      const options = [...values]
      options[index < 0 ? options.length : index] = { ...updated, ...(color && { color }) }
      settings.options = options
    }
  }
  const fields = settings.options === field.settings?.options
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
  if (stages.filter(item => item.kind === 'start').length !== 1 || stages.filter(item => item.kind === 'success').length !== 1 ||
    stages.filter(item => item.kind === 'failure').length > 1) return 'missingKind'
  const start = stages.find(item => item.kind === 'start')!
  const active = new Set(stages.filter(item => !terminal(item)).map(item => item.key))
  const seen = new Set([start.key])
  const pairs = new Map(stages.map(item => [item.key, new Map<string, boolean>()]))
  for (const { from, to, disabled } of transitions) {
    const outgoing = pairs.get(from)
    if (!outgoing || !pairs.has(to) || from === to || outgoing.has(to) || (!active.has(from) && !active.has(to))) return 'invalidEdge'
    outgoing.set(to, !disabled)
  }
  for (const from of seen) {
    if (!active.has(from)) continue
    for (const [to, enabled] of pairs.get(from)!) if (enabled) seen.add(to)
  }
  if (seen.size !== stages.length) return 'unreachable'
}

export function pipelineIssue(root?: Graph) {
  if (!root) return
  for (const graph of [root, ...root.alternatives ?? []]) {
    const issue = graphIssue({ ...graph, field: root.field })
    if (issue) return { issue, key: graph.key ?? 'main' } as const
  }
}
