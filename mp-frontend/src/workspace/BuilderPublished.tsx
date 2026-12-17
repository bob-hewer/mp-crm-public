import { useState } from 'react'
import { IconArchive, IconArchiveOff, IconTrash } from '@tabler/icons-react'
import { Hint } from '../ui/Hint'
import { MessageDialog } from '../ui/feedback/Feedback'
import { optionLabel, type CatalogOption } from '../ui/catalog-model'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { RecordTable } from '../ui/records/RecordTable'
import { filterCatalog } from './BuilderCatalog'
import { FieldDialogFrame, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { BuilderFieldPreview } from './BuilderFieldPreview'
import { BuilderRelationTables, type TableChanges } from './BuilderRelationTables'
import { BuilderParameters, FieldBasics, FileSelection, type FieldParameters } from './BuilderParameters'
import { PublishedProperties } from './BuilderOverview'
import { BuilderRules } from './BuilderRules'
import { TaskFieldScope } from './TaskFieldScope'
import { catalogOptions, FieldCatalog } from './BuilderOptions'
import {
  caption, fieldCaption, fieldKinds, invalidFileLimits, missingFormula, multipleRelation, objectValue, relation, relationType, setting, typeOf,
  captionTarget, taskScopeProblem, withTaskFieldScope, withFieldTranslation,
  type Definition, type DraftField, type Manager, type FieldSummary, type ObjectSummary,
} from './builder-model'

type Props = {
  dark: boolean
  csrfToken: string
  item: ObjectSummary
  objects: ObjectSummary[]
  fieldTypes: Manager['fieldTypes']
  catalogs: Manager['optionCatalogs']
  drafts?: DraftField[]
  draft: Definition
  update?: (next: Definition) => void
  editCatalog?: (id: string, options: CatalogOption[]) => void
  tables?: { revision: string; changes: TableChanges; update: (next: TableChanges) => void }
}

const typeLabels = new Set<string>(fieldKinds)
function typeCaption(type: string, b: (key: string) => string) {
  if (type === 'createdAt' || type === 'updatedAt') return b('datetime')
  if (type === 'createdBy' || type === 'updatedBy') return b('relation')
  return typeLabels.has(type) ? b(type) : type || '—'
}
const relationPath = '/relation'

function related(field: FieldSummary, draft: Definition) {
  const prop = field.properties?.find(p => p.path === relationPath)
  return relation.safeParse(draft.relations?.[field.key] ?? prop?.value).data
}

function visibleValues(field: FieldSummary, draft: Definition) {
  const settings = draft.fields?.[field.key]?.settings
  if (!settings) return field
  const properties = field.properties?.map(p => {
    const name = p.path.slice('/settings/'.length)
    return p.path.startsWith('/settings/') && Object.hasOwn(settings, name) ? { ...p, value: settings[name] } : p
  })
  return { ...field, properties }
}

export function PublishedFields({ relations = false, ...props }: Props & { relations?: boolean }) {
  const { item, draft, dark } = props
  const { t, i18n, b, action } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const [archived, showArchived] = useState(false)
  const [selected, select] = useState<FieldSummary>()
  const [removing, confirm] = useState<FieldSummary>()
  const entries = (item.fields ?? []).filter(f => relations === relationType(typeOf(f))).map(f => visibleValues(f, draft))
    .filter(f => !setting(f, 'deleted')?.value && !draft.fields?.[f.key]?.settings?.deleted)
    .map(field => ({ ...field, displayName: fieldCaption(item, field, i18n.locale, draft) }))
  const pipeline = objectValue(draft.settings?.pipeline)
  const locked = new Set([draft.settings?.titleField ?? setting(item, 'titleField')?.value ?? 'name',
    pipeline.field, pipeline.selector, 'id', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy', 'tags'])
  const description = draft.fields?.description
  if (description?.type === 'rich_text' && !description.settings?.archived) locked.add('description')
  function allowed(field: FieldSummary, property: 'archived' | 'deleted') {
    const link = related(field, draft)
    return props.update && field.open && !!draft.fields?.[field.key] && !locked.has(field.key) &&
      !setting(field, 'systemManaged')?.value && !link?.inverseOf && !link?.cascadeDelete && setting(field, property)?.editable
  }
  function mark(field: FieldSummary, property: 'archived' | 'deleted') {
    const original = draft.fields?.[field.key]
    if (!original || !allowed(field, property)) return
    const settings = { ...original.settings, [property]: !setting(field, property)?.value }
    if (property === 'deleted') delete settings.archived
    const removeScope = settings[property] && item.key === 'Task' && !!draft.settings?.taskFieldScopes
    props.update?.({ ...draft, fields: { ...draft.fields, [field.key]: { ...original, settings } },
      ...removeScope && { settings: withTaskFieldScope(draft.settings ?? {}, field.key) } })
  }
  function actions(field: FieldSummary) {
    const archive = b(setting(field, 'archived')?.value ? 'restoreField' : 'archiveField')
    const Archive = setting(field, 'archived')?.value ? IconArchiveOff : IconArchive
    const appearance = { ...action, variant: 'ghost' } as const
    return <div className="flex min-h-control-md justify-end gap-1">
      {allowed(field, 'archived') && <Hint content={archive} trigger={
        <ButtonControl label={archive + ' · ' + caption(field)} iconOnly appearance={appearance} leading={<Archive />}
          onClick={() => mark(field, 'archived')} />} />}
      {allowed(field, 'deleted') && <Hint content={b('deleteField')} trigger={
        <ButtonControl label={b('deleteField') + ' · ' + caption(field)} iconOnly appearance={appearance} leading={<IconTrash />}
          onClick={() => confirm(field)} />} />}
    </div>
  }
  const rows = filterCatalog(entries, query, archived, i18n.locale)
  const heading = b(relations ? 'relations' : 'fields')
  return <section className="grid min-w-0 gap-3">
    <div className="grid gap-2">
      <TextEntry dark={dark} label={b('findField')} value={query} change={search} required={false} />
      <Toggle dark={dark} label={b('archivedFields')} checked={archived} change={showArchived} />
    </div>
    <RecordTable<FieldSummary> label={heading} emptyLabel={t('empty')} data={rows} rowId={row => row.key}
      onRowOpen={select} columns={[
        { id: 'label', header: b('fieldName'), accessorFn: row => caption(row) },
        { id: 'key', header: b('fieldKey'), accessorFn: row => row.key },
        { id: 'type', header: b('type'), accessorFn: row => typeCaption(typeOf(row), b) },
        { id: 'flags', header: relations ? b('targets') : b('required'), accessorFn: row => {
          if (relations) return related(row, draft)?.targets.join(', ') ?? '—'
          return row.open && setting(row, 'required') ? b(setting(row, 'required')?.value ? 'always' : 'optional') : '—'
        } },
        ...(props.update ? [{ id: 'actions', header: b('fieldActions'), cell: ({ row }: { row: { original: FieldSummary } }) => actions(row.original) }] : []),
      ]} />
    {removing && <MessageDialog open dark={dark} tone="warning" title={b('deleteField') + ' · ' + caption(removing)}
      description={b('deleteFieldInfo')} cancelLabel={t('cancel')} onClose={() => confirm(undefined)}
      confirm={{ label: b('deleteField'), onClick: () => { mark(removing, 'deleted'); confirm(undefined) } }} />}
    {selected && <FieldDialog {...props} field={selected} close={() => select(undefined)} />}
  </section>
}

function FieldDialog({ dark, csrfToken, item, objects, catalogs, fieldTypes, drafts, draft, update, editCatalog, field, tables, close }: Props & { field: FieldSummary; close: () => void }) {
  const { b, i18n } = useBuilderLabels(dark)
  const key = field.key
  const type = typeOf(field)
  const original = draft.fields?.[key]
  const [initial] = useState(() => ({ settings: { ...original?.settings }, endpoint: related(field, draft) }))
  const [settings, configure] = useState(initial.settings)
  const [endpoint, setEndpoint] = useState(initial.endpoint)
  const [choices, choose] = useState(tables?.changes.get(key))
  const showTables = tables && multipleRelation(type) && !setting(field, 'archived')?.value && !settings.hidden
  const tableEdit = showTables && choices !== tables.changes.get(key)
  // Only an authored field or the generated title supports an override.
  // Never synthesize a writable definition for audit or closed fields.
  const editable = Boolean(update && field.open && (original || key === 'name' && type === 'short_text'))
  const scoped = editable && item.key === 'Task' && setting(item, 'taskFieldScopes')?.editable
  const originalScope = objectValue(draft.settings?.taskFieldScopes)[key]
  const [scope, setScope] = useState(typeof originalScope === 'string' ? originalScope : 'all')
  const activeScope = settings.hidden === true || settings.archived === true ? 'all' : scope
  const scopeIssue = scoped ? taskScopeProblem(activeScope, settings) : undefined
  const allows = (name: string) => editable && setting(field, name)?.editable
  const canCascade = editable && draft.relations?.[key] && field.properties?.some(p => p.path === relationPath && p.editable)
  const pipeline = draft.settings?.pipeline
  const stage = pipeline && typeof pipeline === 'object' && !Array.isArray(pipeline) && (pipeline.field === key || pipeline.selector === key)
  const numbers = ['minLength', 'maxLength', 'minItems', 'maxItems'].filter(allows)
  const [limits, setLimits] = useState<Record<string, string>>({})
  const limit = (name: string) => limits[name] ?? String(settings[name] ?? '')
  const fileLimits = invalidFileLimits(type, { minItems: limit('minItems'), maxItems: limit('maxItems') })
  const badLimit = (name: string) => {
    if (!limits[name]) return false
    const constraints = setting(field, name)?.declaration
    const number = Number(limits[name])
    return !/^\d+$/.test(limits[name]) || !Number.isSafeInteger(number) ||
      number < (constraints?.minimum ?? 0) || number > (constraints?.maximum ?? Number.MAX_SAFE_INTEGER)
  }
  const [label, rename] = useState(() => caption(field))
  const labelTarget = captionTarget(item, i18n.locale, key, true)
  const descriptor = fieldTypes.find(item => item.key === type)
  const choice = type === 'enum' || type === 'multi_enum'
  const sourceId = objectValue(settings.optionSource).catalogId
  const catalogId = typeof sourceId === 'string' ? sourceId : ''
  const [edits, setEdits] = useState<CatalogOption[]>()
  const [blocked, setBlocked] = useState(false)
  const options = edits ?? catalogOptions(Array.isArray(settings.options) ? settings.options : catalogs[catalogId]?.options ?? [])
  const optionValues = choice ? options.map(option => ({ ...option, label: optionLabel(option, i18n.locale) })) : undefined
  const changed = (name: string, value: boolean | string) => configure({ ...settings, [name]: value })
  const parameters: FieldParameters = { dark, csrfToken, type, field, settings, update: configure, optionValues,
    stage: Boolean(stage), objects, fieldTypes, drafts, object: item.key, local: Object.keys(draft.fields ?? {}) }
  function configured() {
    const next = { ...settings }
    for (const [name, value] of Object.entries(limits)) {
      if (badLimit(name)) continue
      if (value) next[name] = Number(value)
      else delete next[name]
    }
    return next
  }
  function save() {
    if (tables && tableEdit) {
      const next = new Map(tables.changes)
      if (choices) next.set(key, choices)
      else next.delete(key)
      tables.update(next)
      // Layout changes alone must not create metadata overrides, especially
      // for an inherited endpoint whose definition is read-only.
      if (!editable || settings === initial.settings && endpoint === initial.endpoint &&
        label === caption(field) && !Object.keys(limits).length && activeScope === (originalScope ?? 'all')) return close()
    }
    if (!editable || !update || numbers.some(badLimit) || fileLimits || missingFormula(settings) || scopeIssue) return
    const next = configured()
    let objectSettings = draft.settings
    if (label !== caption(field)) {
      if (labelTarget === 'translation') {
        objectSettings = withFieldTranslation(draft.settings ?? {}, i18n.locale, key, label.trim())
      } else next.label = label.trim()
    }
    if (edits && catalogId) editCatalog?.(catalogId, edits)
    if (scoped && activeScope !== (originalScope ?? 'all')) objectSettings = withTaskFieldScope(objectSettings ?? {}, key, activeScope)
    if (edits && !catalogId) next.options = edits
    const fields = { ...draft.fields, [key]: { ...(original ?? { type }), settings: next } }
    const relations = canCascade && endpoint ? { ...draft.relations, [key]: endpoint } : draft.relations
    update({ ...draft, fields, ...(objectSettings && { settings: objectSettings }), ...(relations && { relations }) })
    close()
  }
  return <FieldDialogFrame dark={dark} title={caption(field)} close={close} save={editable || tableEdit ? save : undefined}
    blocked={blocked || !label.trim() || numbers.some(badLimit) || fileLimits || missingFormula(settings) || !!scopeIssue}>
      <FieldBasics {...parameters} readOnly={!editable}>
        <CrmValue fieldType="text" widthUnits="full" label={b('fieldKey')} value={key} framed />
        {allows('label') && labelTarget !== 'readonly' ? <TextEntry dark={dark} label={b('fieldName')} value={label} change={rename}
          issue={!label.trim() ? b('missingName') : undefined} /> :
          <CrmValue fieldType="text" widthUnits="full" label={b('fieldName')} value={label} framed />}
        <CrmValue fieldType="text" widthUnits="full" label={b('type')} value={typeCaption(type, b)} framed />
      </FieldBasics>
      {scoped && settings.hidden !== true && settings.archived !== true &&
        <TaskFieldScope dark={dark} csrfToken={csrfToken} value={scope} issue={scopeIssue} change={setScope} />}
      {choice && editable && <FieldCatalog dark={dark} objects={objects} catalogs={catalogs} id={catalogId}
        options={options} onBlocked={setBlocked} update={setEdits}
        readOnly={!!stage || (catalogId ? !editCatalog : !allows('options'))} />}
      <div className="grid min-w-0 gap-2.5 empty:hidden @min-[26rem]:grid-cols-2">
        {type === 'attachments' && allows('maxItems') && <FileSelection dark={dark}
          minimum={limit('minItems')} maximum={limit('maxItems')} change={maxItems => setLimits({ ...limits, maxItems })} />}
        {numbers.map(name => <TextEntry dark={dark} key={name} label={b(name)} required={false}
          value={limit(name)} change={v => setLimits({ ...limits, [name]: v })}
          issue={badLimit(name) ? b('invalidLimit') : fileLimits ? b('fileLimits') : undefined} />)}
        {choice && allows('allowCustomOptions') && !stage && <Toggle label={b('allowCustomOptions')} dark={dark}
          disabled={catalogs[catalogId]?.readOnly || catalogs[catalogId]?.pipelineBound} checked={settings.allowCustomOptions === true}
          change={value => changed('allowCustomOptions', value)} />}
        {endpoint && <CrmValue widthUnits="full" fieldType="text" label={b('targets')} value={endpoint.targets.join(', ')} framed />}
        {endpoint?.inverseOf && <CrmValue widthUnits="full" fieldType="text" label={b('inverse')} value={endpoint.inverseOf} framed />}
        {canCascade && endpoint && <Toggle dark={dark} label={b('cascade')} checked={endpoint.cascadeDelete === true}
          change={cascadeDelete => setEndpoint({ ...endpoint, cascadeDelete })} />}
      </div>
      {showTables && <BuilderRelationTables dark={dark} source={{ object: item.key, name: key, revision: tables.revision }}
        value={choices} change={choose} />}
      {!editable && <PublishedProperties dark={dark} item={field} catalogs={catalogs} />}
      {editable && <BuilderParameters {...parameters} />}
      {editable && <BuilderRules dark={dark} csrfToken={csrfToken} object={item.key} optionValues={optionValues}
        field={field} settings={settings} update={configure} targets={endpoint?.targets} />}
      {editable && descriptor && <BuilderFieldPreview dark={dark} csrfToken={csrfToken} object={item.key} name={key}
        descriptor={descriptor} targets={endpoint?.targets} settings={{ ...configured(), label, ...(optionValues && { options: optionValues }) }} />}
  </FieldDialogFrame>
}
