import { translatedOverride } from '../i18n'
import taskLayout from './layouts/Task.json'
import { z } from 'zod'
import { englishOptionName } from '../ui/catalog-model'
import { catalogColors } from '../ui/catalog-colors'
import enIdentity from '../../resources/i18n/en/identity.json'
import ruIdentity from '../../resources/i18n/ru/identity.json'
import enPlanning from '../../resources/i18n/en/planning.json'
import ruPlanning from '../../resources/i18n/ru/planning.json'
import enTasks from '../../resources/i18n/en/tasks.json'
import ruTasks from '../../resources/i18n/ru/tasks.json'
import type { RecordValues } from '../records'
import { cardAnalytics, totalOperation } from './dashboard-source'
import { displayPath } from './display-path'
import { defaultPipelineLabel } from './pipeline'

export const objectKey = z.string().regex(/^[A-Z][A-Za-z0-9]{0,127}$/)
export const catalogColor = z.union([z.enum(catalogColors), z.string().regex(/^#[0-9a-f]{6}$/i)])
export const cardMode = z.enum(['panel', 'dialog'])
const cardSettings = z.object({
  openCard: cardMode, createCard: cardMode, openRelatedCard: cardMode, createRelatedCard: cardMode,
  openCalendarCard: cardMode, createCalendarCard: cardMode, openBoardCard: cardMode, createBoardCard: cardMode,
})
export type CardSettings = Partial<z.infer<typeof cardSettings>>
export const cardDefaults: Required<CardSettings> = {
  openCard: 'panel', createCard: 'dialog', openRelatedCard: 'dialog', createRelatedCard: 'dialog',
  openCalendarCard: 'dialog', createCalendarCard: 'dialog', openBoardCard: 'dialog', createBoardCard: 'dialog',
}
export const cardColumns = {
  direct: { label: 'direct', openRecord: 'openCard', createRecordCard: 'createCard' },
  relation: { label: 'relationSource', openRecord: 'openRelatedCard', createRecordCard: 'createRelatedCard' },
  calendar: { label: 'calendarSource', openRecord: 'openCalendarCard', createRecordCard: 'createCalendarCard' },
  board: { label: 'boardSource', openRecord: 'openBoardCard', createRecordCard: 'createBoardCard' },
} as const
export const catalog = z.object({
  revision: z.string(),
  items: z.array(z.object({
    ...cardSettings.partial().shape,
    allowCreateManual: z.boolean().optional(), allowCreateRelation: z.boolean().optional(),
    object: objectKey, label: z.string().optional(), navigation: z.boolean(), tasksEnabled: z.boolean().optional(),
    personalListsOnly: z.boolean().optional(), bookingEnabled: z.boolean().optional(), serviceOnly: z.boolean().optional(), actions: z.string().array(),
    translations: z.record(z.string(), z.object({ label: z.string().optional(), pluralLabel: z.string().optional() })).optional(),
    pluralLabel: z.string().optional(), icon: z.string().optional(), color: catalogColor.optional(),
  })),
})
export type CatalogItem = z.infer<typeof catalog>['items'][number]

export function canCreateManually(item?: CatalogItem) {
  return !!item && item.allowCreateManual !== false && item.actions.includes('create')
}

const scheduleParts = z.object({
  start: z.string().optional(), end: z.string().optional(), duration: z.string().optional(),
  allDay: z.string().optional(), deadline: z.string().optional(),
})
export type ScheduleParts = z.infer<typeof scheduleParts>

export const conditions = z.record(z.string(), z.json()).array()
export const optionRules = z.object({
  input: z.enum(['current', 'persisted']).optional(), conditions, optionKeys: z.string().array(),
}).array()
const field = z.object({
  optionRules: optionRules.optional(),
  rules: z.object({ visible: conditions.optional(), editable: conditions.optional(), required: conditions.optional(),
    allowCreateRelation: conditions.optional() }).optional(),
  componentOnly: z.boolean().optional(), schedule: scheduleParts.optional(),
  type: z.string(), component: z.string().optional(), create: z.boolean(), update: z.boolean(), multiple: z.boolean(),
  calculated: z.boolean().optional(), previewRules: z.boolean().optional(),
  program: z.object({ result: z.string() }).optional(),
  settings: z.record(z.string(), z.json()).optional(), targets: z.string().array().optional(), relation: z.string().optional(),
  conditionalCreation: z.boolean().optional(), inverseField: z.string().optional(), createTargets: z.string().array().optional(), allowCreateEditable: z.boolean().optional(),
  attributes: z.array(z.object({
    key: z.string(), kind: z.string(), role: z.string(), sortable: z.boolean(),
    operators: z.string().array().optional(), filterTargets: z.string().array().optional(),
  })),
})
export type FieldInfo = z.infer<typeof field> & { booleanLabels?: Record<'yes' | 'no' | 'unset', string> }

export function collectionLimit({ settings }: FieldInfo) {
  return typeof settings?.maxItems === 'number' ? Math.min(2048, settings.maxItems) : 2048
}

// Existing relations can omit this setting. All presentations and the
// settings switch share the same default as the original related table.
export function relationCreationAllowed(value: unknown) {
  return value === undefined || value === true
}

// The field's server projection includes global target restrictions and inverse
// write permissions. An empty list differs from a legacy, absent hint.
export function canCreateRelated(field: FieldInfo, item?: CatalogItem, evaluated?: boolean) {
  return !!item && item.allowCreateRelation !== false && item.actions.includes('read') && item.actions.includes('create') &&
    (field.conditionalCreation ? evaluated === true : relationCreationAllowed(field.settings?.allowCreateRelation)) && !!field.targets?.includes(item.object) &&
    (!field.createTargets || field.createTargets.includes(item.object))
}

export const recordSchema = z.object({
  kanban: z.object({
    entryRequired: z.boolean().optional(), exitRequired: z.boolean().optional(),
    entryConditions: z.boolean(), exitConditions: z.boolean(), manage: z.boolean(),
    transitions: z.boolean().optional(), entryAutomations: z.boolean().optional(), exitAutomations: z.boolean().optional(),
  }).optional(),
  schedule: scheduleParts.optional(),
  taskFieldScopes: z.record(z.string(), z.string()).optional(),
  object: objectKey, revision: z.string(), maxHops: z.int().nonnegative(), titleField: z.string().optional(), tagField: z.string().optional(),
  descriptionField: z.string().optional(), assigneeField: z.string().optional(), observeView: z.boolean().optional(),
  views: z.object({
    priorityEnabled: z.boolean().optional(), priorityField: z.string().optional(),
    historyEnabled: z.boolean().optional(), calendarEnabled: z.boolean().optional(), scheduleStartField: z.string().optional(), scheduleEndField: z.string().optional(),
    scheduleDurationField: z.string().optional(), scheduleAllDayField: z.string().optional(),
    kanbanEnabled: z.boolean().optional(), kanbanField: z.string().optional(), kanbanColorColumns: z.boolean().optional(),
    kanbanCreateInOptions: z.string().array().optional(), kanbanTotalField: z.string().optional(), kanbanTotalOperation: totalOperation.optional(),
  }).optional(),
  pipelines: z.object({
    key: z.string(), field: z.string(), label: z.string(), selector: z.string().optional(),
    stages: z.string().array(), start: z.string(), success: z.string().optional(), failure: z.string().optional(),
    startActions: z.string().array().optional(), completeLabel: z.string().optional(), cancelLabel: z.string().optional(),
  }).array().optional(),
  fields: z.record(z.string(), field),
})
export type Schema = z.infer<typeof recordSchema>

export function label(name: string, field: FieldInfo) {
  return typeof field.settings?.label === 'string' && field.settings.label || name
}

export function options(field: FieldInfo): { key: string; label: string; active: boolean; color?: string; icon?: string }[] {
  const values = field.settings?.options
  if (!Array.isArray(values)) return []
  return values.flatMap<ReturnType<typeof options>[number]>(item => {
    if (typeof item === 'string') return [{ key: item, label: item, active: true }]
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.key !== 'string') return []
    return [{ key: item.key, label: typeof item.label === 'string' ? item.label : item.key, active: item.active !== false,
      icon: typeof item.icon === 'string' ? item.icon : undefined,
      color: typeof item.color === 'string' ? item.color : undefined }]
  })
}

export function catalogOf(field: FieldInfo) {
  const source = field.settings?.optionSource
  if (source && typeof source === 'object' && !Array.isArray(source) && source.kind === 'catalog' &&
    typeof source.catalogId === 'string') return source.catalogId
}

// A removed catalog choice stays in the record. Only a new selection replaces
// the stored value. A later list revision can therefore reveal the same key.
export function catalogOnly(field: FieldInfo) {
  const source = field.settings?.optionSource
  return !!source && typeof source === 'object' && !Array.isArray(source) && source.kind === 'catalog' &&
    field.settings?.allowCustomOptions !== true
}

function text(value: RecordValues[string]): string {
  if (value == null) return ''
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(', ')
  if (typeof value !== 'object') return String(value)
  if (value.text != null) return text(value.text)
  if (Array.isArray(value.content)) return value.content.map(text).join(' ')
  if (value.doc) return text(value.doc)
  return text(value.name ?? value.value ?? value.label ?? '')
}

export function display(field: FieldInfo, values: RecordValues, name?: string): string {
  if (field.booleanLabels && field.type === 'boolean') {
    const raw = values[field.attributes[0]?.key]
    return raw === undefined ? '' : field.booleanLabels[raw === null ? 'unset' : raw ? 'yes' : 'no']
  }
  const names = options(field)
  const strict = catalogOnly(field)
  const show = (value: RecordValues[string]): string => {
    if (Array.isArray(value)) return value.map(show).filter(Boolean).join(', ')
    return names.find(option => option.key === value)?.label ?? (strict ? '' : text(value))
  }
  if (name && field.multiple && Array.isArray(values[name])) return show(values[name])
  const attrs = field.relation ? field.attributes.filter(a => a.role === 'name') : field.attributes
  return attrs.map(a => show(values[a.key])).filter(Boolean).join(' ')
}

const titleKey = z.enum(['main', 'details', 'taskOverview', 'taskRecordInfo', 'taskLinks', 'subtasks', 'resources']).optional()
const fieldStyle = z.enum(['linear', 'tile'])
const labelPixels = z.int().min(64).max(320)
export { totalOperation }
const tableColumns = z.string().array().max(1000).refine(keys => new Set(keys).size === keys.length)
const tableWidths = z.record(z.string(), z.int().min(40).max(4096))
export const personalTable = z.strictObject({
  columns: tableColumns.optional(),
  widths: tableWidths.optional(),
})
const relationMode = z.enum(['table', 'kanban', 'calendar'])
export type RelationMode = z.infer<typeof relationMode>
const relationTable = personalTable.extend({
  preference: z.guid().optional(),
  views: relationMode.array().max(3).refine(keys => new Set(keys).size === keys.length).optional(),
  expandedColumns: tableColumns.optional(),
  expandedWidths: tableWidths.optional(),
  boardFields: tableColumns.optional(),
  calendarFields: tableColumns.optional(),
  filter: z.record(z.string(), z.json()).optional(),
  sort: z.array(z.strictObject({ field: z.string(), desc: z.boolean().optional() })).max(5).optional(),
  totals: z.record(z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/), totalOperation).optional(),
})
export type RelationTable = z.infer<typeof relationTable>

export function relationModes(table?: RelationTable): RelationMode[] {
  const views = table?.views?.filter(key => key === 'table' ||
    (key === 'kanban' ? table.boardFields : table.calendarFields) !== undefined)
  return views?.length ? views : ['table']
}

export function personalRelationTable(table: RelationTable, override: unknown, expanded: boolean): RelationTable {
  const personal = personalTable.safeParse(override)
  if (!personal.success) return table
  const { columns, widths } = personal.data
  if (!expanded) return {
    ...table,
    columns: columns ?? table.columns,
    widths: widths ? { ...table.widths, ...widths } : table.widths,
  }
  return {
    ...table,
    expandedColumns: columns ?? table.expandedColumns,
    expandedWidths: widths ? { ...(table.expandedWidths ?? table.widths), ...widths } : table.expandedWidths,
  }
}

export function disabledPriorityKey(schema: Schema) {
  if (schema.views?.priorityEnabled === false) return schema.object === 'Task' ? 'priority' : schema.views.priorityField
}

export function priorityKey(schema: Schema) {
  if (schema.views?.priorityEnabled === false) return
  const key = schema.object === 'Task' ? 'priority' : schema.views?.priorityEnabled && schema.views.priorityField
  if (key && schema.fields[key]?.type === 'enum' && !schema.fields[key].multiple) return key
}

export function scheduleKey(schema: Schema) {
  return Object.keys(schema.fields).find(key => !key.includes('.') && schema.fields[key].schedule)
}

// A saved preference may still name individual components, including
// projected fields. Keep unresolved related paths until their schema loads.
export function displayAliases(schema: Schema) {
  const members = new Map<string, string>()
  for (const [key, field] of Object.entries(schema.fields)) {
    if (field.schedule) for (const part of Object.values(field.schedule)) if (part) members.set(part, key)
  }
  return members
}

export function displayKeys(schema: Schema, keys: readonly string[]) {
  const members = displayAliases(schema)
  return [...new Set(keys.flatMap(key => members.get(key) ?? (schema.fields[key]?.componentOnly ? [] : key)))]
}

function orderedFields(schema: Schema) {
  const hidden = disabledPriorityKey(schema)
  return Object.keys(schema.fields).filter(key => key !== hidden && fieldVisible(schema.fields[key], 'list'))
    .sort((a, b) => Number(b === schema.titleField) - Number(a === schema.titleField))
}

// Computations consume physical values. Display pickers see the composite.
export function valueFields(schema: Schema) {
  return orderedFields(schema).filter(key => !schema.fields[key].schedule)
}

export function listFields(schema: Schema) {
  // Keep the composite at the first member's position, including in
  // long pickers where the synthetic key would otherwise trail audit fields.
  return displayKeys(schema, orderedFields(schema))
}

export function relationColumns(schema: Schema, table?: RelationTable) {
  const available = listFields(schema).filter(key => {
    const field = schema.fields[key]
    return (field.component ?? field.type) !== 'rich_text'
  })
  const allowed = new Set(available)
  const columns = table?.columns ? displayKeys(schema, table.columns).filter(key => allowed.has(key)) : available.slice(0, 3)
  const aliases = displayAliases(schema)
  const widths: Record<string, number> = {}
  for (const [name, width] of Object.entries(table?.widths ?? {})) {
    const key = aliases.get(name) ?? name
    if (allowed.has(key) && (key === name || !Object.hasOwn(widths, key))) widths[key] = width
  }
  return { available, columns, widths }
}

const placement = z.strictObject({
  title: z.string().optional(), titleKey: z.enum(['cardList', 'cardType', 'cardStage']).optional(), style: fieldStyle.optional(), labelWidth: labelPixels.optional(),
  units: z.int().min(1).max(8).optional(), relationView: z.enum(['tags', 'rows', 'table']).optional(),
  tables: z.record(objectKey, relationTable).optional(), allowAdd: z.boolean().optional(),
})
export const group = z.strictObject({
  title: z.string(), titleKey, style: fieldStyle, labelWidth: labelPixels,
  width: z.enum(['half', 'full', 'column']),
  widget: z.enum(['fields', 'comments', 'history', 'tasks', 'taskContexts', 'subtasks', 'files', 'relations', 'recordActions', 'resources', 'analytics']),
  analytics: cardAnalytics.safeExtend({ object: objectKey }).optional(),
  rows: z.string().array().array(), settings: z.record(z.string(), placement).optional(),
  linearBlock: z.literal(true).optional(),
  section: z.int().nonnegative().optional(), collapsed: z.boolean().optional(), hideTitle: z.boolean().optional(),
})
const section = z.strictObject({
  color: z.enum(catalogColors).optional(),
  title: z.string(), titleKey, hideTitle: z.literal(true).optional(), columns: z.int().min(1).max(4), collapsed: z.boolean().optional(),
})
const document = z.array(z.strictObject({
  formatVersion: z.literal(2).optional(),
  title: z.string(), titleKey, groups: group.array().min(1), sections: section.array().min(1).optional(), start: z.boolean().optional(),
  tabOrder: z.int().nonnegative().optional(),
})).min(1)
export type Layout = z.infer<typeof document>
export type LayoutGroup = z.infer<typeof group>
export type Placement = z.infer<typeof placement>
export type LayoutSection = z.infer<typeof section>
export function isAuditField(key: string): key is 'createdAt' | 'createdBy' | 'updatedAt' | 'updatedBy' {
  return key === 'createdAt' || key === 'createdBy' || key === 'updatedAt' || key === 'updatedBy'
}

// System fields follow their placement like ordinary fields. Only a
// dedicated record information section supplies a default tiled style.
function tileRecordInfo(layout: Layout): Layout {
  for (const tab of layout) for (const item of tab.groups) {
    if (item.linearBlock || item.widget !== 'fields' && item.widget !== 'relations') continue
    const info = tab.titleKey === 'taskRecordInfo' || item.titleKey === 'taskRecordInfo' ||
      tab.sections?.[item.section ?? 0]?.titleKey === 'taskRecordInfo'
    if (!info) continue
    item.style = 'tile'
    for (const options of Object.values(item.settings ?? {})) {
      if (options.style === 'linear') options.style = 'tile'
    }
  }
  return layout
}

export function hasMainBlock(layout: Layout) {
  const page = layout[0]
  const first = page.groups[0]
  const section = page.sections?.[0]
  return first.widget === 'fields' && !first.linearBlock && first.width === 'full' &&
    !first.title && !first.titleKey && !first.collapsed &&
    (section ? !first.section && !section.title && !section.titleKey && !section.collapsed :
      !page.title && !page.titleKey && page.groups.length === 1 && first.style === 'linear')
}

export function layoutFields(layout: Layout) {
  return [...new Set(layout.flatMap(tab => tab.groups.flatMap(group => group.rows.flat())))]
}

// A card can place values authorized by a separate record service. Reserve
// a namespace outside CRM field keys so even a custom field called "crm"
// can coexist with the protected, possibly inherited context.
export const taskContextKey = '@crm'
export function cardFieldSchema(schema: Schema, locale: string): Schema {
  if (schema.object !== 'Task') return schema
  const text = locale === 'ru' ? ruTasks : enTasks
  const context: FieldInfo = {
    type: 'relation', component: 'taskContext', relation: 'parent', multiple: false,
    create: false, update: false, attributes: [],
    settings: { label: text['tasks.crmRecord'], presentation: { create: false, list: false, copyable: false } },
  }
  return { ...schema, fields: { ...schema.fields, [taskContextKey]: context } }
}

// The layout API authorizes local dependencies. Keep a linked placement's
// full path in the document and declare the local link only once. Projected
// values are authorized by their own query and never enter a record write.
export function layoutDependencies(layout: Layout) {
  return [...new Set(layoutFields(layout).filter(key => key !== taskContextKey).map(key => key.split('.', 1)[0]))]
}

export function parseLayout(content: unknown, fields: string[], schema: Schema, mode: 'read' | 'publish' = 'publish') {
  const { data } = document.safeParse(content)
  if (!data) return
  if (data.filter(tab => tab.start).length > 1) return
  const positions = data.map((page, index) => page.tabOrder ?? index)
  if (new Set(positions).size !== data.length || positions.some(position => position >= data.length)) return
  const actual = layoutDependencies(data)
  const declared = new Set(fields)
  if (declared.size !== actual.length || fields.length !== actual.length ||
    actual.some(key => !declared.has(key) || !Object.hasOwn(schema.fields, key))) return
  const title = schema.titleField
  for (const tab of data) {
    const count = tab.sections?.length ?? 1
    const placed = Array.from({ length: count }, () => new Set<string>())
    for (const item of tab.groups) {
      const section = placed[item.section ?? 0]
      if (item.linearBlock && (item.widget !== 'fields' || item.style !== 'linear')) return
      if (!section || (item.widget === 'analytics') !== !!item.analytics) return
      if ((item.widget === 'resources' || item.widget === 'taskContexts' || item.widget === 'subtasks') && schema.object !== 'Task') return
      if (item.widget !== 'fields' && item.widget !== 'relations' && item.rows.length) return
      if (item.widget === 'relations' && item.rows.some(row => row.some(name => !schema.fields[name]?.relation))) return
      // Older publications declared the heading as a body dependency. Validate the
      // original projection first, then retire only its own placements on read.
      if (title && item.rows.some(row => row.includes(title))) {
        if (mode !== 'read' || item.widget !== 'fields') return
        item.rows = item.rows.map(row => row.filter(name => name !== title)).filter(row => row.length)
        if (item.settings) {
          delete item.settings[title]
          if (!Object.keys(item.settings).length) delete item.settings
        }
      }
      const local = new Set<string>()
      for (const row of item.rows) for (const name of row) {
        if (name === taskContextKey && schema.object !== 'Task') return
        if (name.includes('.')) {
          const link = schema.fields[name.split('.', 1)[0]]
          if (!displayPath.safeParse(name).success || link.relation !== 'one' || link.multiple) return
        }
        if (section.has(name)) return
        section.add(name)
        local.add(name)
      }
      for (const [name, settings] of Object.entries(item.settings ?? {})) {
        if (!local.has(name)) return
        if ((settings.relationView || settings.tables || settings.allowAdd !== undefined) &&
          !['many', 'parents'].includes(schema.fields[name]?.relation ?? '')) return
      }
    }
    if (new Set(tab.groups.map(item => item.section ?? 0)).size !== count) return
  }
  return tileRecordInfo(data)
}
export const taskRequests = ['requestedPerformers', 'requestedResources']
export const taskLinkFields = ['predecessors', 'successors', 'relatedTasks'] as const

// A factory card is an ordinary layout document. Intersect its dependencies
// with this reader's schema before presenting or publishing a first edit.
const factoryLayouts: Record<string, Layout> = { Task: document.parse(taskLayout) }
export function factoryLayout(schema: Schema) {
  if (!Object.hasOwn(factoryLayouts, schema.object)) return
  const layout = structuredClone(factoryLayouts[schema.object])
  for (const tab of layout) for (const group of tab.groups) {
    group.rows = group.rows.map(keys => keys.filter(key => key === taskContextKey || Object.hasOwn(schema.fields, key))).filter(keys => keys.length)
    for (const key of Object.keys(group.settings ?? {})) {
      if (!Object.hasOwn(schema.fields, key)) delete group.settings![key]
    }
  }
  return layout
}

export function descriptionKey(schema: Schema) {
  const key = schema.descriptionField
  const field = key && schema.fields[key]
  if (field && !field.multiple && (field.component ?? field.type) === 'rich_text') return key
}

// Only the matching type and key designate the primary checklist. Other
// checklists stay ordinary, named placements in the card editor.
export function primaryChecklistKey(schema: Schema) {
  const field = schema.fields.checklist
  if (field?.multiple && field.type === 'checklist') return 'checklist'
}

export function describeLayout(schema: Schema): Layout {
  const factory = factoryLayout(schema)
  if (factory) return factory
  const description = descriptionKey(schema)
  const checklist = primaryChecklistKey(schema)
  const fields = Object.keys(schema.fields).filter(name => name !== schema.titleField && name !== schema.tagField &&
    name !== description && name !== checklist && !schema.fields[name].componentOnly && !schema.fields[name].schedule)
  const style = { title: '', style: 'linear', labelWidth: 160, width: 'full' } as const
  const info = fields.filter(isAuditField)
  const primary: Layout[number] = { title: '', groups: [
    { ...style, widget: 'fields', rows: fields.filter(name => !isAuditField(name)).map(name => [name]) },
  ] }
  if (info.length) {
    primary.sections = [{ title: '', columns: 1 }, {
      title: '', titleKey: 'taskRecordInfo', columns: 1,
    }]
    for (let i = 0; i < info.length; i += 2) {
      primary.groups.push({ ...style, style: 'tile', section: 1, widget: 'fields', rows: [info.slice(i, i + 2)] })
    }
  }
  return [primary,
    ...(['files', 'tasks', 'history', 'comments'] as const).map(widget => ({ title: '', groups: [{ ...style, widget, rows: [] }] }))]
}

export function fieldVisible(field: FieldInfo, mode: 'list' | 'create' | 'compact' | 'detail' | 'layoutEditor' | 'inlineEditable' | 'copyable') {
  const flags = field.settings?.presentation
  return !flags || Array.isArray(flags) || typeof flags !== 'object' || flags[mode] !== false
}

function messageKeys<T extends Record<string, string>>(catalog: T, prefix = '') {
  return Object.fromEntries(Object.keys(catalog).map(key => [key, prefix + key])) as Record<keyof T, string>
}

const captionKeys = { tasks: messageKeys(enTasks), planning: messageKeys(enPlanning, 'planning.'), identity: messageKeys(enIdentity) }

export function factoryCaptions(object: string, locale: string, keys = false) {
  const source = rawCaptions(object, locale, keys)
  if (!source || keys) return source
  const ids = rawCaptions(object, locale, true)!
  return {
    label: translatedOverride(locale, ids.label) ?? source.label,
    pluralLabel: translatedOverride(locale, ids.pluralLabel) ?? source.pluralLabel,
    field(key: string) {
      const id = ids.field(key)
      return id ? translatedOverride(locale, id) ?? source.field(key) : undefined
    },
  }
}

function rawCaptions(object: string, locale: string, keys: boolean) {
  if (object === 'Task' || object === 'TaskBoard' || object === 'TaskStage' || object === 'TaskList' || object === 'TaskType' || object === 'TaskFolder') {
    const text = keys ? captionKeys.tasks : locale === 'ru' ? ruTasks : enTasks
    return {
      label: text[`tasks.${object}Label`], pluralLabel: text[`tasks.${object}`],
      field: (name: string) => object === 'TaskStage' && name === 'outcome' ? text['tasks.field.stageOutcome'] :
        text[`tasks.field.${name}` as keyof typeof text],
    }
  }
  if (object === 'PlanningResource' || object === 'ResourceWorkingHours' || object === 'ResourceSection' ||
    object === 'Booking' || object === 'Occupancy') {
    const text = keys ? captionKeys.planning : locale === 'ru' ? ruPlanning : enPlanning
    return {
      label: text[object], pluralLabel: text[`${object}Plural`],
      field(key: string) {
        if (key === 'booking') return text.Booking
        if (key === 'quantity') return text.units
        if (object === 'ResourceSection' && key === 'wipLimit') return text.categoryWipLimit
        if (object === 'ResourceSection' && (key === 'resources' || key === 'requiresPresence')) return text[key]
        if (object === 'PlanningResource' && (key === 'allBookingUsers' || key === 'bookingUsers' ||
          key === 'allManagers' || key === 'managers')) return text[key]
        if (['name', 'kind', 'timeZone', 'capacity', 'wipLimit', 'taskWipLimit', 'showInCalendar', 'contact', 'section', 'resource', 'weekday',
          'startMinute', 'endMinute', 'start', 'end', 'performer', 'task'].includes(key)) return text[key as keyof typeof text]
      },
    }
  }
  if (object !== 'Role' && object !== 'Group' && object !== 'User') return
  const messages = keys ? captionKeys.identity : locale === 'ru' ? ruIdentity : enIdentity
  return {
    label: messages[`identity.${object}Label`], pluralLabel: messages[`identity.${object}Plural`],
    field(key: string) {
      if (key === 'name' && object === 'User') return messages['identity.fullName']
      if (!['name', 'key', 'roles', 'groups', 'users', 'login', 'email', 'userType'].includes(key)) return
      return messages['identity.' + key as keyof typeof messages]
    },
  }
}

export function factoryFieldCaption(object: string, key: string, locale: string, factoryOnly = false) {
  if (isAuditField(key)) {
    return (factoryOnly ? undefined : translatedOverride(locale, 'identity.' + key)) ?? (locale === 'ru' ? ruIdentity : enIdentity)[`identity.${key}`]
  }
  return (factoryOnly ? rawCaptions(object, locale, false) : factoryCaptions(object, locale))?.field(key)
}

// The manager and record schema receive installation translations in different
// places. Resolve them before applying any built-in caption or authored label.
export function localizedFieldCaption(object: string, key: string, locale: string, label: unknown, translated: unknown,
  tags = false, description = false, factoryOnly = false) {
  if (!factoryOnly && typeof translated === 'string' && translated) return translated
  function builtin(language: string, original: boolean) {
    const caption = factoryFieldCaption(object, key, language, original)
    if (caption && !tags) return caption
    if (!tags && key === 'tags') return
    const name = tags ? 'tags' : key
    if (name !== 'tags' && name !== 'name' && name !== 'status' && !(description && name === 'description')) return
    const id = `tasks.field.${name}` as const
    return (original ? undefined : translatedOverride(language, id)) ?? (language === 'ru' ? ruTasks : enTasks)[id]
  }
  // Compare persisted defaults with the original text, even after publication.
  if (tags || !label || label === key || label === builtin('en', true) || label === builtin('ru', true))
    return builtin(locale, factoryOnly)
}

export function localizedObjectCaptions(item: Pick<CatalogItem, 'object' | 'label' | 'pluralLabel' | 'translations'>, locale: string) {
  const labels = item.translations?.[locale]
  const fallback = factoryCaptions(item.object, locale)
  const label = labels?.label || item.label
  const pluralLabel = labels?.pluralLabel || item.pluralLabel
  if (fallback) return { label: label || fallback.label, pluralLabel: pluralLabel || label || fallback.pluralLabel }
  return { label, pluralLabel }
}

// Both the editor and the schema projection must resolve the same message
// for an option. Keys like "open" mean different things on tasks and stages.
export function factoryOptionKey(object: string, field: string, key: string) {
  if (object === 'User' && field === 'userType') return captionKeys.identity[`identity.userType.${key}` as keyof typeof enIdentity]
  if (object === 'TaskStage' && field === 'outcome') return captionKeys.tasks[`tasks.stage.${key}` as keyof typeof enTasks]
  if (object === 'TaskType' && field === 'personMode' || object === 'Task' &&
      ['status', 'priority', 'repeat', 'repeatWeekdays', 'importedWorkflowStatus', 'importedLocation'].includes(field))
    return captionKeys.tasks[`tasks.${key}` as keyof typeof enTasks]
  if ((object === 'PlanningResource' || object === 'ResourceSection') && field === 'kind' &&
      (key === 'place' || key === 'person' || key === 'equipment')) return captionKeys.planning[key]
}

export const presenceKeys = {
  yes: captionKeys.planning.presenceRequired, no: captionKeys.planning.durationOnly, unset: captionKeys.planning.bothModes,
}

export function translatedOptionLabel(option: NonNullable<FieldInfo['settings']>[string], locale: string, tags = false) {
  if (!option || typeof option !== 'object' || Array.isArray(option)) return
  const labels = option.labels
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return
  const name = labels[locale]
  if (typeof name === 'string' && name) return name
  if (!tags && locale === 'en' && labels.ru && typeof option.key === 'string') return englishOptionName(option.key)
}

// Keep the source response in the query cache. A language switch can then
// select new labels without replacing technical keys or refetching schemas.
export function translateCatalog(data: z.infer<typeof catalog>, locale: string) {
  return { ...data, items: data.items.map(item => ({ ...item, ...localizedObjectCaptions(item, locale) })) }
}

const statusColors: Record<string, string> = { open: 'blue', in_progress: 'amber', completed: 'emerald', cancelled: 'red' }

export function translateSchema(data: Schema, locale: string): Schema {
  const fields: Record<string, FieldInfo> = { ...data.fields }
  const description = descriptionKey(data)
  for (const [key, field] of Object.entries(fields)) {
    const labels = field.settings?.translations
    const translated = labels && typeof labels === 'object' && !Array.isArray(labels) ? labels[locale] : undefined
    const tags = key === data.tagField
    const label = localizedFieldCaption(data.object, key, locale, field.settings?.label, translated,
      tags, key === description)
    if (typeof label === 'string') fields[key] = { ...field, settings: { ...field.settings, label } }
    if (data.object === 'ResourceSection' && key === 'requiresPresence' && field.type === 'boolean') {
      const text = locale === 'ru' ? ruPlanning : enPlanning
      fields[key] = { ...fields[key], booleanLabels: { yes: translatedOverride(locale, presenceKeys.yes) ?? text.presenceRequired,
        no: translatedOverride(locale, presenceKeys.no) ?? text.durationOnly,
        unset: translatedOverride(locale, presenceKeys.unset) ?? text.bothModes } }
    }
    const taskStatus = data.object === 'Task' && key === 'status' || data.object === 'TaskStage' && key === 'outcome'
    if (Array.isArray(field.settings?.options)) {
      const text = locale === 'ru' ? ruPlanning : enPlanning
      const tasks = locale === 'ru' ? ruTasks : enTasks
      const options = field.settings.options.map(option => {
        const item = option && typeof option === 'object' && !Array.isArray(option) ? option : undefined
        const value = typeof option === 'string' ? option : item?.key
        const id = typeof value === 'string' && factoryOptionKey(data.object, key, value)
        const override = id && translatedOverride(locale, id)
        const label = override || translatedOptionLabel(option, locale, tags)
        if (item && label) return { ...item, label }
        if (!id || typeof value !== 'string' || item?.label && (id.startsWith('planning.') || item.label !== value)) return option
        const identity = locale === 'ru' ? ruIdentity : enIdentity
        const caption = override || (id.startsWith('planning.') ? text[value as keyof typeof text] :
          id.startsWith('identity.') ? identity[id as keyof typeof identity] : tasks[id as keyof typeof tasks])
        if (!caption) return option
        const color = taskStatus ? statusColors[value] : undefined
        return { ...color && { color }, ...item, key: value, label: caption }
      })
      fields[key] = { ...field, settings: { ...fields[key].settings, options } }
    }
  }
  if (data.schedule) {
    // The composite owns no storage attributes. In particular, never
    // shadow the scalar owner in filters, formulas or the write model.
    const schedule = Object.fromEntries(Object.entries(data.schedule).filter(([, key]) =>
      key && Object.hasOwn(fields, key) && fieldVisible(fields[key], 'list')))
    if (Object.keys(schedule).length) {
      let key = scheduleKey(data) ?? 'schedule'
      for (let i = 2; Object.hasOwn(fields, key) && !fields[key].schedule; i++) key = 'schedule' + i
      fields[key] = {
        type: 'schedule', create: false, update: false, multiple: false, attributes: [], schedule,
        settings: { label: translatedOverride(locale, 'tasks.quickDates') ?? (locale === 'ru' ? ruTasks : enTasks)['tasks.quickDates'],
          presentation: { compact: false, create: false, layoutEditor: false, detail: false, inlineEditable: false } },
      }
    }
  }
  if (!data.pipelines?.length) return { ...data, fields }
  // All variants share the selector. A bare option key has no caption of its
  // own, so it must not replace a name already supplied by the pipeline.
  const selector = data.pipelines[0].selector
  const captions = new Map(selector && fields[selector]
    ? options(fields[selector]).map(item => [item.key, item.label]) : [])
  const pipelines = data.pipelines.map(graph => {
    const translated = captions.get(graph.key)
    if (translated && translated !== graph.key) return { ...graph, label: translated }
    return graph.label ? graph : { ...graph, label: graph.selector ? graph.key : defaultPipelineLabel(locale) }
  })
  return { ...data, fields, pipelines }
}
