import { z } from 'zod'
import { Temporal } from 'temporal-polyfill'
import type enBuilder from '../../resources/i18n/en/builder.json'
import type enPipelines from '../../resources/i18n/en/pipelines.json'
import { factoryMessages, translatedOverride } from '../i18n'
import { request, requestRaw, type RecordValues } from '../records'
import { englishOptionName, optionKey, type CatalogOption } from '../ui/catalog-model'
import { stagePlan, type StageRoles } from './pipeline-stages'
import { factoryCaptions, factoryFieldCaption, localizedFieldCaption, localizedObjectCaptions, objectKey, type FieldInfo } from './schema'

const property = z.object({
  path: z.string(), editable: z.boolean(), value: z.json().optional(),
  declaration: z.object({
    choices: z.string().array().optional(), minimum: z.number().optional(), maximum: z.number().optional(),
    shape: z.json().optional(), kind: z.string().optional(), integerChoices: z.number().array().optional(),
  }).optional(),
})
const managerField = z.object({
  grantActions: z.string().array().optional(),
  key: z.string(), open: z.boolean(), properties: property.array().optional(),
  attributes: z.object({
    key: z.string(), role: z.string(), open: z.boolean(), kind: z.string().optional(), storage: z.string().optional(),
  }).array().optional(),
  program: z.object({ result: z.string() }).optional(),
  calculationKind: z.string().optional(),
  scopeTarget: z.enum(['User', 'Group']).optional(),
})
const values = z.record(z.string(), z.json())
const definition = z.strictObject({
  settings: values.optional(),
  fields: z.record(z.string(), z.looseObject({ type: z.string(), settings: values.optional() })).optional(),
  relations: values.optional(),
})
// A factory override may contain one property without restating the field type.
// Complete instance definitions are still required on the export boundary.
const sparseDefinition = definition.extend({
  fields: z.record(z.string(), z.looseObject({ type: z.string().optional(), settings: values.optional() })).optional(),
})
const managerObject = z.object({
  key: objectKey, instance: z.boolean().optional(), open: z.boolean(), addFields: z.boolean(), addRelations: z.boolean(),
  overrideSource: sparseDefinition.optional(),
  fields: managerField.array().optional(), properties: property.array().optional(),
})
const revision = z.string().regex(/^[0-9a-f]{64}$/)
const optionCatalog = z.object({
  name: z.string().min(1), key: z.string().optional(), options: z.json().array(),
  names: z.object({ ru: z.string().optional(), en: z.string().optional() }).optional(),
})
const optionCatalogs = z.record(z.guid(), optionCatalog.extend({
  multiUse: z.boolean().optional(), readOnly: z.boolean().optional(), pipelineBound: z.boolean().optional(),
  factoryObject: z.string().optional(), factoryField: z.string().optional(),
}))
export const manager = z.object({
  maxHops: z.int().nonnegative().default(2),
  messageOverrides: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  revision, objects: managerObject.array(), relationTargets: objectKey.array(), optionCatalogs: optionCatalogs.default({}),
  fieldTypes: z.object({
    key: z.string(), instanceOpen: z.boolean(), properties: property.array().optional(),
    composition: z.object({
      collection: z.boolean().optional(), relation: z.string().optional(), component: z.string().optional(),
      attributes: z.object({ suffix: z.string(), role: z.string().optional(), kind: z.string(), storage: z.string() }).array(),
    }).optional(),
  }).array(),
}).transform(data => {
  // Keep the key reserved even though neither manager tab lists deleted objects.
  const deletedKeys = data.objects.filter(item => setting(item, 'deleted')?.value === true).map(item => item.key)
  return { ...data, objects: data.objects.filter(item => setting(item, 'deleted')?.value !== true),
    ...deletedKeys.length && { deletedKeys } }
})
export const review = z.object({ revision, candidate: revision, objects: managerObject.array() })
export const receipt = z.object({ revision })

export async function saveOptionCatalog(csrfToken: string, body: z.infer<typeof optionCatalog> & { id: string; revision: string }) {
  return receipt.parse(await request('admin/metadata/catalogs', { method: 'PUT', csrfToken, body }))
}

export const exported = z.strictObject({
  format: z.literal('mpcrm.configuration'), version: z.literal(1),
  catalogs: z.record(z.guid(), optionCatalog).optional(),
  objects: z.record(objectKey, definition), records: z.array(z.never()).length(0),
})
export type Definition = z.infer<typeof sparseDefinition>
export type Manager = z.infer<typeof manager> & {
  optionCatalogs: Record<string, z.infer<typeof optionCatalogs>[string] & { displayName?: string }>
}
export type ObjectSummary = z.infer<typeof managerObject>
export type FieldSummary = z.infer<typeof managerField>
export type FieldDefinition = NonNullable<Definition['fields']>[string]
export type Settings = NonNullable<FieldDefinition['settings']>
export const retype = z.object({
  object: objectKey, field: z.string().min(1), code: z.literal('migration_required'),
  params: z.object({ from: z.string().min(1), to: z.string().min(1), irreversible: z.literal(true) }),
})
type Retype = { object: string; field: string; from: string; to: string; irreversible: true }
export type CatalogEdits = Record<string, Settings[string][]>
export type Publication = { revision: string; objects: Record<string, Definition>; catalogOptions?: CatalogEdits; retypes?: Retype[] }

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
  // A previously saved draft may have an incomplete code from the old free-text input.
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

export function priorityCatalog(list?: Manager['optionCatalogs'][string]) {
  return list?.factoryObject === 'Task' && list.factoryField === 'priority'
}

export function translation(settings: Settings | undefined, locale: string) {
  return objectValue(objectValue(settings?.translations)[locale])
}

export function withTranslation(settings: Settings, locale: string, key: string, value: Settings[string] | undefined) {
  const next = withSetting(translation(settings, locale), key, value)
  const messages = withSetting(objectValue(settings.translations), locale, Object.keys(next).length ? next : undefined)
  return withSetting(settings, 'translations', Object.keys(messages).length ? messages : undefined)
}

export function withFieldTranslation(settings: Settings, locale: string, key: string, label: string) {
  const fields = withSetting(objectValue(translation(settings, locale).fields), key, label)
  return withTranslation(settings, locale, 'fields', Object.keys(fields).length ? fields : undefined)
}

// Use the published projection so clearing the input while typing cannot
// switch a translated caption back to the underlying English label.
export function captionTarget(item: ObjectSummary | undefined, locale: string, key: string, field = false) {
  const property = setting(item, 'translations')
  const current = objectValue(objectValue(property?.value)[locale])
  const explicit = Object.hasOwn(field ? objectValue(current.fields) : current, key)
  if (!property?.editable) return explicit ? 'readonly' : 'base'
  return locale === 'ru' || explicit ? 'translation' : 'base'
}

function text(value: Settings[string] | undefined) {
  return typeof value === 'string' ? value : undefined
}

export const primaryCardFields = [
  { key: 'description', type: 'rich_text' },
  { key: 'checklist', type: 'checklist' },
] as const

const generatedIds = {
  description: 'builder.description', checklist: 'builder.checklist',
  scheduleStart: 'builder.scheduleStartField', scheduleEnd: 'builder.scheduleEndField',
  scheduleDuration: 'builder.scheduleDurationField', scheduleAllDay: 'builder.scheduleAllDayField',
  scheduleDeadline: 'builder.taskDeadlineField', priority: 'builder.priorityEnabled', stage: 'pipelines.stage', pipeline: 'pipelines.title',
} satisfies Record<string, keyof typeof enBuilder | `pipelines.${keyof typeof enPipelines}`>
type GeneratedField = keyof typeof generatedIds

export function fieldCaption(item: ObjectSummary, field: FieldSummary, locale: string, draft?: Definition, factoryOnly = false) {
  const key = field.key
  const property = setting(field, 'label')
  const label = text(property?.editable ? draft?.fields?.[key]?.settings?.label ?? property.value : property?.value)
  const messages = setting(item, 'translations')
  const translations = messages?.editable ? draft?.settings?.translations ?? messages.value : messages?.value
  const translated = objectValue(objectValue(objectValue(translations)[locale]).fields)[key]
  return resolveCaption(item.key, key, locale, label, translated, factoryOnly)
}

export function definitionFieldCaption(object: string, definition: Definition, key: string, locale: string) {
  const translated = objectValue(translation(definition.settings, locale).fields)[key]
  return resolveCaption(object, key, locale, text(definition.fields?.[key]?.settings?.label), translated)
}

function resolveCaption(object: string, key: string, locale: string, label: string | undefined, translated: unknown, factoryOnly = false) {
  const name = localizedFieldCaption(object, key, locale, label, translated, key === 'tags', false, factoryOnly)
  if (name) return name
  if (Object.hasOwn(generatedIds, key)) {
    const id = generatedIds[key as GeneratedField]
    if (!label || label === key || label === factoryMessages.en[id] || label === factoryMessages.ru[id]) {
      const fallback = factoryMessages[locale === 'ru' ? 'ru' : 'en'][id]
      return factoryOnly ? fallback : translatedOverride(locale, id) ?? fallback
    }
  }
  return label || key
}

export function managerObjectCaptions(item: ObjectSummary, locale: string) {
  const translated = objectValue(objectValue(setting(item, 'translations')?.value)[locale])
  const labels = localizedObjectCaptions({
    object: item.key, label: text(setting(item, 'label')?.value), pluralLabel: text(setting(item, 'pluralLabel')?.value),
    translations: { [locale]: { label: text(translated.label), pluralLabel: text(translated.pluralLabel) } },
  }, locale)
  return {
    ...item, displayName: labels.label, displayPlural: labels.pluralLabel,
    fields: item.fields?.map(field => ({ ...field, displayName: fieldCaption(item, field, locale) })),
  }
}

// These captions only decorate the visible manager summary. Never insert a
// translated default into the authored definition sent for publication.
export function managerCaptions(data: Manager, locale: string): Manager {
  const optionCatalogs = Object.fromEntries(Object.entries(data.optionCatalogs).map(([id, list]) => {
    const { factoryObject: object, factoryField: key } = list
    let displayName = list.names?.[locale === 'ru' ? 'ru' : 'en']
    if (object && key) {
      const field = factoryFieldCaption(object, key, locale) ?? key
      displayName = priorityCatalog(list) ? field : [factoryCaptions(object, locale)?.label ?? object, field].join(' · ')
    }
    return [id, { ...list, displayName }]
  }))
  return { ...data, optionCatalogs, objects: data.objects.map(item => managerObjectCaptions(item, locale)) }
}

export function caption(item: FieldSummary & { displayName?: string }) {
  return item.displayName || text(setting(item, 'label')?.value) || item.key
}

export function pluralCaption(item: ObjectSummary & { displayPlural?: string }) {
  return item.displayPlural || caption(item)
}

// Two independently imported lists may have the same name. Only disambiguate their display labels.
export function catalogLabels(catalogs: Manager['optionCatalogs']) {
  const entries = Object.entries(catalogs).map(([id, list]) => [id, { ...list, name: list.displayName || list.name }] as const)
  const counts = new Map<string, number>()
  for (const [, { name }] of entries) counts.set(name, (counts.get(name) ?? 0) + 1)
  return new Map(entries.map(([id, { name }]) => [id, counts.get(name) === 1 ? name : name + ' · ' + id]))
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
    method: 'POST', csrfToken, body: { objects: [object], sourceOnly: true },
  }, signal)
  const source = parseDefinition(await response.text(), object)
  if (!source) throw new Error('Missing object definition')
  return source
}

export const fieldKinds = ['short_text', 'string_array', 'checklist', 'long_text', 'rich_text', 'integer', 'decimal', 'currency', 'boolean',
  'email', 'multi_email', 'phone', 'multi_phone', 'url', 'multi_url', 'date', 'datetime', 'duration', 'enum', 'multi_enum',
  'image', 'attachments', 'uuid', 'auto_number', 'expression', 'lookup', 'rollup', 'contact', 'multi_contact',
  'relation', 'relation_many', 'parent', 'parent_many'] as const

// Compound contact channels remain readable while their place in the authoring UI is under review.
export function creationTypes(types: Manager['fieldTypes'], relations: boolean) {
  const allowed = new Set(types.filter(type => type.instanceOpen).map(type => type.key))
  return fieldKinds.filter(key => allowed.has(key) && relationType(key) === relations && key !== 'contact' && key !== 'multi_contact')
}

export const computed = new Set(['expression', 'lookup', 'rollup'])
export const generated = new Set([...computed, 'uuid', 'auto_number'])

export function multipleRelation(type: string) {
  return type === 'relation_many' || type === 'parent_many'
}

export function relationType(type: string) {
  return type === 'relation' || type === 'parent' || multipleRelation(type)
}

export const relation = z.object({
  targets: z.string().array(), inverseOf: z.string().optional(), cascadeDelete: z.boolean().optional(),
})

const reserved = ['id', 'tags', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy']

export const standardLinkKeys = {
  teamEnabled: ['team', 'teamIds', 'teamNames'],
  contactEnabled: ['contact', 'contactId', 'contactName', 'contactParentType'],
  contactsEnabled: ['contacts', 'contactsIds', 'contactsNames', 'contactsParentTypes'],
}

export function existingFieldKeys(source: Definition, item?: ObjectSummary) {
  // Reserve generated keys only on objects that opt in. Existing custom
  // fields with these names remain ordinary editable fields.
  const links = Object.entries(standardLinkKeys).flatMap(([setting, keys]) => source.settings?.[setting] === true ? keys : [])
  return new Set([...reserved, ...links, ...Object.keys(source.fields ?? {}), ...item?.fields?.map(field => field.key) ?? []])
}

export function newField() {
  return {
    key: '', label: '', type: 'short_text', required: false, when: '', options: [] as CatalogOption[], catalog: '',
    pipeline: false, stageRoles: {} as StageRoles, reopen: false, moves: new Map<string, string[]>(), target: '', targets: [] as string[],
    cascade: false, inverse: '', mode: 'none',
    settings: {} as Settings,
  }
}
// Only the builder draft carries these choices. They address separate layout
// documents and must never become field settings in the metadata request.
export type CardTable = { visible: boolean; version?: number }
export type DraftField = ReturnType<typeof newField> & { automaticName?: GeneratedField; cardTable?: CardTable; taskScope?: string }
export type NewTitle = { key: string; label?: string }

export function titleName(title: NewTitle, locale: string) {
  if (title.label !== undefined) return title.label
  if (locale !== 'ru' && title.key !== 'name') return englishOptionName(title.key)
  const language = locale === 'ru' ? 'ru' : 'en'
  return translatedOverride(language, 'builder.defaultTitle') ?? factoryMessages[language]['builder.defaultTitle']
}

// Keep localized labels in the editor. Only the publication document needs
// the English base label and the matching installation overrides.
export function applyFieldCaptions(doc: ReturnType<typeof compileFields>, added: DraftField[], locale: string, title?: DraftField, localize = true) {
  if (title) {
    const key = title.key
    doc.settings.titleField = key
    if (key !== 'name') doc.settings.implicitName = false
    if (localize && locale === 'ru') {
      doc.settings = withFieldTranslation(doc.settings, locale, key, title.label.trim())
      doc.fields[key].settings = { ...doc.fields[key].settings, label: englishOptionName(key) }
    }
  }
  if (!localize) return
  for (const { key, automaticName, label } of added) {
    const settings = doc.fields[key]?.settings
    if (!automaticName || !settings) continue
    const english = factoryMessages.en[generatedIds[automaticName]]
    const russian = factoryMessages.ru[generatedIds[automaticName]]
    settings.label = locale === 'ru' ? english : label.trim()
    doc.settings = withFieldTranslation(doc.settings, 'ru', key, locale === 'ru' ? label.trim() : russian)
  }
}

export function conditionChoices(source: Definition, fields: DraftField[], item: ObjectSummary | undefined, locale: string) {
  const result = new Map<string, string>()
  for (const [key, { type, settings }] of Object.entries(source.fields ?? {})) {
    if (type !== 'boolean' || settings?.archived || settings?.deleted) continue
    const field = item?.fields?.find(field => field.key === key)
    result.set(key, field && item ? fieldCaption(item, field, locale, source) : typeof settings?.label === 'string' ? settings.label : key)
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

export function missingFormulaCurrency(type: string, settings: Settings) {
  return type === 'currency' && objectValue(settings.formula).enabled === true && !settings.currency
}

export function missingFormula(settings: Settings) {
  return objectValue(settings.formula).enabled === true && !formulaSource(settings).trim()
}

export function invalidFileLimits(type: string, { minItems, maxItems }: Settings) {
  return type === 'attachments' && maxItems != null && maxItems !== '' && Number(minItems) > Number(maxItems)
}

export function taskScopeProblem(scope: string | undefined, settings: Settings, required = false) {
  if (!scope || scope === 'all') return
  if (required || settings.required === true || objectValue(settings.rules).required) return 'scopeRequired'
  if (scope === 'board:' || scope === 'list:') return 'scopeTarget'
}

export function withTaskFieldScope(settings: Settings, key: string, scope?: string) {
  const scopes = withSetting(objectValue(settings.taskFieldScopes), key, scope === 'all' ? undefined : scope)
  return withSetting(settings, 'taskFieldScopes', Object.keys(scopes).length ? scopes : undefined)
}

const standardFieldKeys = new Set([
  'assignee', 'assigneeId', 'assigneeName', 'group', 'groupId', 'groupName', 'groupIds', 'groupNames',
  'scheduleStart', 'scheduleEnd', 'scheduleAllDay', 'scheduleDuration', 'scheduleDeadline',
])

export function reservedFieldKey(key: string) {
  return standardFieldKeys.has(key)
}

export function fieldProblem(field: DraftField, fields: DraftField[], existing: Set<string>, conditions: Map<string, string>) {
  if (!/^[a-z][A-Za-z0-9]{0,127}$/.test(field.key)) return 'invalidField'
  if (reservedFieldKey(field.key)) return 'reservedField'
  if (field.key === 'description' && field.automaticName !== 'description') return 'descriptionReserved'
  if (existing.has(field.key) || fields.some(other => other !== field && field.key === other.key)) return 'duplicate'
  if (!field.label.trim()) return 'missingName'
  if (invalidFileLimits(field.type, field.settings)) return 'fileLimits'
  if (missingFormula(field.settings) || field.type === 'expression' && !objectValue(field.settings.expressionTemplate).source) return 'missingExpression'
  if ((field.type === 'lookup' || field.type === 'rollup') && !objectValue(field.settings.calculation).path) return 'missingPath'
  if ((field.type === 'enum' || field.type === 'multi_enum') && !field.catalog) {
    const options = field.options
    if (options.length > 1000) return 'optionLimit'
    if (!options.length || new Set(options.map(item => item.key)).size !== options.length) return 'invalidOptions'
    if (options.some(item => !optionKey.test(item.key))) return 'optionKeyHint'
    if (options.some(item => !item.label || [...item.label].length > 120)) return 'optionLabelHint'
    if (field.pipeline) {
      const plan = fieldStagePlan(field)
      if (!plan) return 'shortPipeline'
      const keys = plan.stages.map(stage => stage.key)
      const reachable = new Set([plan.start])
      for (const [from, destinations] of field.moves) {
        if (!plan.destinations.has(from) || destinations.some(key => key === from || !keys.includes(key))) return 'invalidMoves'
      }
      for (const from of reachable) {
        for (const to of plan.destinations.get(from) ?? []) reachable.add(to)
      }
      if (reachable.size !== keys.length) return 'unreachable'
    }
  }
  if (field.type.startsWith('relation') && !field.target) return 'missingTarget'
  if (field.type.startsWith('parent') && !field.targets.length) return 'missingTarget'
  if (field.when && (field.when === field.key || !conditions.has(field.when))) return 'missingCondition'
  return taskScopeProblem(field.taskScope, field.settings, field.required || !!field.when)
}

export function fieldStagePlan(field: DraftField) {
  const keys = field.options.filter(option => option.active !== false).map(option => option.key)
  return stagePlan(keys, field.stageRoles, field.moves, field.reopen)
}

export function compileFields(source: Definition, label: string | undefined, added: DraftField[]) {
  let settings: Settings = { ...source.settings }
  if (label !== undefined) settings.label = label.trim()
  const fields = { ...source.fields }
  const relations = { ...source.relations }
  for (const field of added) {
    if (field.taskScope) settings = withTaskFieldScope(settings, field.key, field.taskScope)
    const config: z.infer<typeof values> = { ...field.settings, label: field.label.trim() }
    if (field.type === 'image') config.mode = field.mode
    else if (field.when) config.rules = { ...objectValue(config.rules), required: [{ field: field.when, op: 'eq', value: true }] }
    else if (field.required) config.required = true
    if (field.catalog) config.optionSource = { kind: 'catalog', catalogId: field.catalog }
    else if (field.options.length || field.type === 'enum' || field.type === 'multi_enum') {
      const options = field.options
      config.options = options
      if (field.pipeline) {
        delete config.allowCustomOptions
        const plan = fieldStagePlan(field)
        if (plan) settings.pipeline = { field: field.key, stages: plan.stages, transitions: plan.transitions }
      }
    }
    if (relationType(field.type)) relations[field.key] = {
      targets: field.type.startsWith('parent') ? field.targets : [field.target],
      ...(field.cascade && { cascadeDelete: true }), ...(field.inverse && { inverseOf: field.inverse }),
    }
    fields[field.key] = { type: field.type, settings: config }
  }
  return { ...source, settings, fields, ...(Object.keys(relations).length && { relations }) }
}

function boardFieldAvailable({ settings }: FieldDefinition) {
  return !settings?.deleted && !settings?.archived && objectValue(settings?.query).filter !== false &&
    objectValue(settings?.presentation).list !== false
}

export function canGroupBoard(field: FieldDefinition) {
  return boardFieldAvailable(field) && field.type === 'enum'
}

function boardTotalOperations({ type, settings }: FieldDefinition) {
  if (type === 'currency' && !settings?.currency) return ['count']
  if (type && ['integer', 'decimal', 'duration', 'currency'].includes(type)) {
    return ['sum', 'avg', 'min', 'max', 'count']
  }
  if (type === 'date' || type === 'datetime') return ['min', 'max', 'count']
  if (type && ['text', 'short_text', 'long_text', 'email', 'phone', 'url', 'enum', 'boolean', 'uuid', 'auto_number'].includes(type)) return ['count']
  return []
}

// Only the freshly compiled settings are changed. A disabled view keeps its
// bindings unless a field edit would now prevent publishing the object.
export function normalizeViewBindings({ settings, fields }: Definition) {
  if (!settings || !fields) return
  if (Array.isArray(settings.searchFields)) {
    settings.searchFields = settings.searchFields.filter(key => {
      if (typeof key !== 'string' || key === settings.titleField) return false
      // Factory fields may not appear in the authored override.
      const options = fields[key]?.settings
      return !options?.deleted && !options?.archived && !options?.hidden
    })
  }
  // Existing object defaults are preserved independently of the pipeline.
  // New boards store their grouping and creation choices on the tab.
  const group = typeof settings.kanbanField === 'string' ? fields[settings.kanbanField] : undefined
  if (group && !canGroupBoard(group)) delete settings.kanbanField
  if (!settings.kanbanField) delete settings.kanbanCreateInOptions
  // Generated fields may be absent from an authored definition. The server
  // also owns the result kind of a computed field.
  const total = typeof settings.kanbanTotalField === 'string' ? fields[settings.kanbanTotalField] : undefined
  if (total && (!boardFieldAvailable(total) || fieldKinds.some(kind => kind === total.type) && total.type && !computed.has(total.type) &&
      !boardTotalOperations(total).includes(String(settings.kanbanTotalOperation)))) {
    delete settings.kanbanTotalField
    delete settings.kanbanTotalOperation
  }
}

export const accessLevel = z.enum(['none', 'own', 'group', 'all'])
const grantScope = accessLevel.exclude(['none'])
const levels = z.record(z.string(), accessLevel)
export const policy = z.looseObject({
  revision, defaultRoleId: z.guid(), protectedRoleIds: z.guid().array().optional(), availableScopes: grantScope.array(),
  ownerField: z.string().optional(), groupField: z.string().optional(),
  grants: z.array(z.looseObject({
    roleId: z.guid(), action: z.string(), scope: grantScope, fields: z.string().array().optional(),
    fieldAccess: levels.optional(), attributeAccess: levels.optional(),
  })),
})
export type Policy = z.infer<typeof policy>
export type Grant = Policy['grants'][number]
