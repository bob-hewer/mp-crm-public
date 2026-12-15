import { z } from 'zod'
import { Temporal } from 'temporal-polyfill'
import en from '../../resources/i18n/en/tasks.json'
import ru from '../../resources/i18n/ru/tasks.json'
import { requestRaw, type RecordValues } from '../records'
import { factoryCaptions, factoryFieldCaption, objectKey, type FieldInfo } from './schema'

const property = z.object({
  path: z.string(), editable: z.boolean(), value: z.json().optional(),
  declaration: z.object({
    choices: z.string().array().optional(), minimum: z.number().optional(), maximum: z.number().optional(),
    shape: z.json().optional(), kind: z.string().optional(), integerChoices: z.number().array().optional(),
  }).optional(),
})
const managerField = z.object({
  key: z.string(), open: z.boolean(), properties: property.array().optional(),
  attributes: z.object({
    key: z.string(), role: z.string(), open: z.boolean(), kind: z.string().optional(), storage: z.string().optional(),
  }).array().optional(),
  program: z.object({ result: z.string() }).optional(),
  scopeTarget: z.enum(['User', 'Group']).optional(),
})
const managerObject = z.object({
  key: objectKey, instance: z.boolean().optional(), open: z.boolean(), addFields: z.boolean(), addRelations: z.boolean(),
  fields: managerField.array().optional(), properties: property.array().optional(),
})
const revision = z.string().regex(/^[0-9a-f]{64}$/)
export const manager = z.object({
  revision, objects: managerObject.array(), relationTargets: objectKey.array(),
  fieldTypes: z.object({
    key: z.string(), instanceOpen: z.boolean(), properties: property.array().optional(),
    composition: z.object({
      collection: z.boolean().optional(), relation: z.string().optional(), component: z.string().optional(),
      attributes: z.object({ suffix: z.string(), role: z.string().optional(), kind: z.string(), storage: z.string() }).array(),
    }).optional(),
  }).array(),
})
export const review = z.object({ revision, candidate: revision, objects: managerObject.array() })
export const receipt = z.object({ revision })

const values = z.record(z.string(), z.json())
const definition = z.strictObject({
  settings: values.optional(),
  fields: z.record(z.string(), z.looseObject({ type: z.string(), settings: values.optional() })).optional(),
  relations: values.optional(),
})
export const exported = z.strictObject({
  format: z.literal('mpcrm.configuration'), version: z.literal(1),
  objects: z.record(objectKey, definition), records: z.array(z.never()).length(0),
})
export type Definition = z.infer<typeof definition>
export type Manager = z.infer<typeof manager>
export type ObjectSummary = z.infer<typeof managerObject>
export type FieldSummary = z.infer<typeof managerField>
export type FieldDefinition = NonNullable<Definition['fields']>[string]
export type Settings = NonNullable<FieldDefinition['settings']>
export const retype = z.object({
  object: objectKey, field: z.string().min(1), code: z.literal('migration_required'),
  params: z.object({ from: z.string().min(1), to: z.string().min(1), irreversible: z.literal(true) }),
})
type Retype = { object: string; field: string; from: string; to: string; irreversible: true }
export type Publication = { revision: string; objects: Record<string, Definition>; retypes?: Retype[] }

export function objectValue(value: Settings[string] | undefined): Settings {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export function withSetting(settings: Settings, key: string, value: Settings[string] | undefined) {
  const next = { ...settings }
  if (value === undefined || value === '') delete next[key]
  else next[key] = value
  return next
}

// Use the published component and attribute roles for both an editable default and its preview.
export function localField(descriptor: Manager['fieldTypes'][number], name: string, settings: Settings, update: boolean): FieldInfo | undefined {
  const { key: type, composition } = descriptor
  if (!composition || !composition.attributes.length || composition.attributes.some(attr => !attr.role)) return
  // The currency code can be incomplete while its setting is being typed. Intl only accepts three letters.
  if (type === 'currency' && typeof settings.currency === 'string' && !/^[A-Za-z]{3}$/.test(settings.currency)) {
    settings = withSetting(settings, 'currency', undefined)
  }
  return {
    type, settings, component: composition.component, multiple: !!composition.collection,
    create: false, update, relation: composition.relation,
    attributes: composition.attributes.map(attr => ({
      key: name + attr.suffix, kind: attr.kind, role: attr.role!, sortable: false,
    })),
  }
}

export function initialValues(field: FieldInfo, name: string): RecordValues {
  const value = field.settings?.defaultValue
  if (value == null) return {}
  if (field.multiple) return { [name]: value }
  if (field.type === 'datetime' && typeof value === 'string') {
    // The form can contain an unfinished timestamp while the preview is open.
    try { Temporal.Instant.from(value) } catch { return {} }
  }
  const values: RecordValues = {}
  for (const { key, role } of field.attributes) {
    const part = field.type === 'currency' ? objectValue(value)[role] : role === 'value' ? value : undefined
    if (part != null) values[key] = part
  }
  return values
}

export function setting(item: FieldSummary | undefined, key: string) {
  return item?.properties?.find(p => p.path === '/settings/' + key)
}

// These captions only decorate the visible manager summary. Never insert a
// translated default into the authored definition sent for publication.
export function managerCaptions(data: Manager, locale: string): Manager {
  return { ...data, objects: data.objects.map(item => ({
    ...item, fallback: factoryCaptions(item.key, locale)?.label,
    fields: item.fields?.map(field => ({ ...field, fallback: factoryFieldCaption(item.key, field.key, locale) })),
  })) }
}

export function caption(item: FieldSummary & { fallback?: string }) {
  const label = setting(item, 'label')?.value
  return typeof label === 'string' && label ? label : item.fallback || item.key
}

export function typeOf(field: FieldSummary) {
  const type = field.properties?.find(p => p.path === '/type')?.value
  return typeof type === 'string' ? type : ''
}

export class ImpreciseSource extends Error {}

function parseDefinition(source: string, object: string) {
  // Retain decimal tokens that change when encoded as a JS number. A bound
  // or decimal default may use exact decimal text. An unknown setting has
  // no such contract, so an unrelated edit must never rewrite it rounded.
  const pending = new Map<object, Map<string, string>>()
  let unsupported: boolean | undefined
  const raw = JSON.parse(source, function (this: object, key: string, value: unknown, context?: { source?: string }) {
    if (typeof value !== 'number') return value
    const token = context?.source
    if (!token) {
      // Older engines lack the source argument. Only plain small integers
      // can be handled without a lexical precision check.
      unsupported ??= /(?:\d[.eE]|\d{16})/.test(source.replace(/"(?:[^"\\]|\\.)*"/g, ''))
      if (!Number.isSafeInteger(value) || unsupported) throw new ImpreciseSource()
    } else if (token !== JSON.stringify(value)) {
      const row = pending.get(this) ?? new Map<string, string>()
      row.set(key, token)
      pending.set(this, row)
    }
    return value
  })
  for (const field of Object.values<unknown>(raw?.objects?.[object]?.fields ?? {})) {
    if (!field || typeof field !== 'object' || !('type' in field) || !('settings' in field)) continue
    const { type, settings } = field
    if (!settings || typeof settings !== 'object' || type !== 'decimal' && type !== 'currency') continue
    const exact = pending.get(settings)
    if (!exact) continue
    for (const [key, token] of exact) {
      if (key !== 'min' && key !== 'max' && !(type === 'decimal' && key === 'defaultValue')) throw new ImpreciseSource()
      Object.assign(settings, { [key]: token })
    }
    pending.delete(settings)
  }
  if (pending.size) throw new ImpreciseSource()
  return exported.parse(raw).objects[object]
}

export async function sourceFor(object: string, csrfToken: string, signal: AbortSignal) {
  // The manager's properties can omit settings. Only a complete, authored
  // document is safe to extend and send back to the replacement endpoint.
  const response = await requestRaw('admin/configuration/export', {
    method: 'POST', csrfToken, body: { objects: [object] },
  }, signal)
  const source = parseDefinition(await response.text(), object)
  if (!source) throw new Error('Missing object definition')
  return source
}

export const fieldKinds = ['short_text', 'long_text', 'integer', 'decimal', 'currency', 'boolean',
  'email', 'phone', 'url', 'date', 'datetime', 'duration', 'enum', 'multi_enum', 'relation', 'relation_many',
  'rich_text', 'contact', 'multi_contact', 'string_array', 'multi_email', 'multi_phone', 'multi_url',
  'image', 'attachments', 'parent', 'parent_many', 'uuid', 'auto_number', 'expression', 'lookup', 'rollup'] as const

export const computed = new Set(['expression', 'lookup', 'rollup'])
export const generated = new Set([...computed, 'uuid', 'auto_number'])

export function relationType(type: string) {
  return type === 'relation' || type === 'relation_many' || type === 'parent' || type === 'parent_many'
}

export const relation = z.object({
  targets: z.string().array(), inverseOf: z.string().optional(), cascadeDelete: z.boolean().optional(),
})

export function newField() {
  return {
    key: '', label: '', type: 'short_text', required: false, when: '', options: '', catalog: '',
    pipeline: false, reopen: false, moves: new Map<string, string[]>(), target: '', targets: [] as string[],
    cascade: false, inverse: '', mode: 'none',
    settings: {} as Settings,
  }
}
export type DraftField = ReturnType<typeof newField>

export function choices(text: string) {
  return text.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const delimiter = line.indexOf('=')
    return delimiter < 0 ? { key: line, label: line } :
      { key: line.slice(0, delimiter).trim(), label: line.slice(delimiter + 1).trim() }
  })
}

export function conditionChoices(source: Definition, fields: DraftField[]) {
  const result = new Map<string, string>()
  for (const [key, { type, settings }] of Object.entries(source.fields ?? {})) {
    if (type !== 'boolean' || settings?.archived || settings?.deleted) continue
    result.set(key, typeof settings?.label === 'string' ? settings.label : key)
  }
  for (const { type, key, label } of fields) {
    if (type === 'boolean' && key) result.set(key, label || key)
  }
  return result
}

export function formulaSource(settings: Settings) {
  const expression = objectValue(settings.formula).expression
  const source = typeof expression === 'string' ? expression : objectValue(expression).source
  return typeof source === 'string' ? source : ''
}

export function missingFormula(settings: Settings) {
  return objectValue(settings.formula).enabled === true && !formulaSource(settings).trim()
}

export function invalidFileLimits(type: string, { minItems, maxItems }: Settings) {
  return type === 'attachments' && maxItems != null && maxItems !== '' && Number(minItems) > Number(maxItems)
}

export function fieldProblem(field: DraftField, fields: DraftField[], existing: Set<string>, conditions: Map<string, string>) {
  if (!/^[a-z][A-Za-z0-9]{0,127}$/.test(field.key)) return 'invalidField'
  if (existing.has(field.key) || fields.some(other => other !== field && field.key === other.key)) return 'duplicate'
  if (!field.label.trim()) return 'missingName'
  if (invalidFileLimits(field.type, field.settings)) return 'fileLimits'
  if (missingFormula(field.settings) || field.type === 'expression' && !objectValue(field.settings.expressionTemplate).source) return 'missingExpression'
  if ((field.type === 'lookup' || field.type === 'rollup') && !objectValue(field.settings.calculation).path) return 'missingPath'
  if ((field.type === 'enum' || field.type === 'multi_enum') && !field.catalog) {
    const options = choices(field.options)
    if (!options.length || options.some(item => !item.key || !item.label) ||
        new Set(options.map(item => item.key)).size !== options.length) return 'invalidOptions'
    if (field.pipeline && options.length < 3) return 'shortPipeline'
    if (field.pipeline && field.moves.size) {
      const keys = options.map(option => option.key)
      const active = new Set(keys.slice(0, -2))
      const reachable = new Set([keys[0]])
      for (const [from, destinations] of field.moves) {
        if (!active.has(from) || destinations.some(key => key === from || !keys.includes(key))) return 'invalidMoves'
      }
      for (const from of reachable) {
        if (active.has(from)) for (const to of destinations(field, keys, from)) reachable.add(to)
      }
      if (reachable.size !== keys.length) return 'unreachable'
    }
  }
  if (field.type.startsWith('relation') && !field.target) return 'missingTarget'
  if (field.type.startsWith('parent') && !field.targets.length) return 'missingTarget'
  if (field.when && (field.when === field.key || !conditions.has(field.when))) return 'missingCondition'
}

export function destinations(field: DraftField, keys: string[], from: string) {
  return field.moves.get(from) ?? [keys[keys.indexOf(from) + 1], keys[keys.length - 1]]
}

function pipeline(field: DraftField, keys: string[]) {
  const stages = keys.map((key, index) => {
    const kind = index === 0 ? 'start' : index === keys.length - 1 ? 'failure' :
      index === keys.length - 2 ? 'success' : 'normal'
    return { key, kind }
  })
  const transitions = stages.slice(0, -2).flatMap(({ key: from }) =>
    destinations(field, keys, from).map(to => ({ from, to })))
  if (field.reopen) transitions.push(...keys.slice(-2).map(from => ({ from, to: keys[0] })))
  return { field: field.key, stages, transitions }
}

export function compileFields(source: Definition, label: string, added: DraftField[]) {
  const settings: z.infer<typeof values> = { ...source.settings, label: label.trim() }
  const fields = { ...source.fields }
  const relations = { ...source.relations }
  for (const field of added) {
    const config: z.infer<typeof values> = { ...field.settings, label: field.label.trim() }
    if (field.type === 'image') config.mode = field.mode
    else if (field.when) config.rules = { ...objectValue(config.rules), required: [{ field: field.when, op: 'eq', value: true }] }
    else if (field.required) config.required = true
    if (field.catalog) config.optionSource = { kind: 'catalog', catalogId: field.catalog }
    else if (field.type === 'enum' || field.type === 'multi_enum') {
      const options = choices(field.options)
      config.options = options
      if (field.pipeline) settings.pipeline = pipeline(field, options.map(option => option.key))
    }
    if (relationType(field.type)) relations[field.key] = {
      targets: field.type.startsWith('parent') ? field.targets : [field.target],
      ...(field.cascade && { cascadeDelete: true }), ...(field.inverse && { inverseOf: field.inverse }),
    }
    fields[field.key] = { type: field.type, settings: config }
  }
  return { ...source, settings, fields, ...(Object.keys(relations).length && { relations }) }
}

// Keep a clean installation eligible for archive restore. The first object
// and its tag catalog are reviewed and published together by the builder.
export function newObjectDefinitions(data: Manager, key: string, doc: Definition): Publication['objects'] {
  const objects: Publication['objects'] = { [key]: doc }
  const available = (type: string) => data.fieldTypes.some(item => item.key === type && item.instanceOpen)
  if (key === 'Tag' || !available('relation_many')) return objects
  const target = data.objects.find(item => item.key === 'Tag')
  if (target) {
    if (!data.relationTargets.includes('Tag') || !target.open ||
      !target.fields?.some(field => field.key === 'name' && typeOf(field) === 'short_text')) return objects
  } else {
    if (!available('short_text') || data.relationTargets.includes('Tag')) return objects
    const labels = (text: typeof en) => ({
      label: text['tasks.TaskTagLabel'], pluralLabel: text['tasks.TaskTag'], fields: { name: text['tasks.field.name'] },
    })
    objects.Tag = {
      settings: { showNavigation: false, translations: { en: labels(en), ru: labels(ru) } },
      fields: { name: { type: 'short_text' } },
    }
  }
  // A user field called tags or tagsIds must keep its own key and storage.
  const taken = new Set(Object.keys(doc.fields ?? {}))
  let name = 'tags'
  for (let n = 1; [name, name + 'Ids', name + 'Names'].some(id => taken.has(id)); n++) {
    name = n === 1 ? 'crmTags' : 'crmTags' + n
  }
  const presentation = { list: false, create: false, detail: false, compact: false, layoutEditor: false, copyable: false }
  objects[key] = {
    ...doc,
    fields: { ...doc.fields, [name]: { type: 'relation_many', settings: { presentation } } },
    relations: { ...doc.relations, [name]: { targets: ['Tag'] } },
  }
  return objects
}

const levels = z.record(z.string(), z.enum(['all', 'own', 'group', 'none']))
export const policy = z.looseObject({
  revision, defaultRoleId: z.guid(), availableScopes: z.array(z.string()),
  ownerField: z.string().optional(), groupField: z.string().optional(),
  grants: z.array(z.looseObject({
    roleId: z.guid(), action: z.string(), scope: z.string(), fields: z.string().array().optional(),
    fieldAccess: levels.optional(), attributeAccess: levels.optional(),
  })),
})
export type Policy = z.infer<typeof policy>
export type Grant = Policy['grants'][number]

// Never replace scoped field-level exceptions with a broad role grant.
export function roleScope(base: Policy, action: string, roleId: string) {
  const grants = base.grants.filter(g => g.action === action && g.roleId === roleId)
  if (grants.length === 0) return 'none'
  if (grants.length > 1 || Object.keys(grants[0]).length !== 3) return 'custom'
  return grants[0].scope
}
