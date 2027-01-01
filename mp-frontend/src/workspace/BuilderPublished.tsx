import { Tabs } from '@base-ui/react/tabs'
import { factorySettings, FactoryReset } from './FactoryReset'
import { useState, type ReactNode } from 'react'
import { IconArchive, IconArchiveOff, IconTrash } from '@tabler/icons-react'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { ChangesDialog, useDialogChanges } from '../ui/SettingsDialog'
import { Hint } from '../ui/Hint'
import { MessageDialog } from '../ui/feedback/Feedback'
import { optionLabel, type CatalogOption } from '../ui/catalog-model'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { RecordTable } from '../ui/records/RecordTable'
import { filterCatalog } from './BuilderCatalog'
import { FieldDialogFrame, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { Permissions, type AccessSave, type AccessSource } from './BuilderAccess'
import { BuilderFieldPreview } from './BuilderFieldPreview'
import { pairedField, related } from './builder-relations'
import { BuilderParameters, FieldBasics, FileSelection, type FieldParameters } from './BuilderParameters'
import { PublishedProperties } from './BuilderOverview'
import { BuilderRules, CreationRule } from './BuilderRules'
import { TaskFieldScope } from './TaskFieldScope'
import { catalogOptions, FieldCatalog } from './BuilderOptions'
import {
  caption, computed, fieldCaption, fieldKinds, invalidFileLimits, missingFormula, objectValue, primaryCardFields, relationType, setting, typeOf,
  captionTarget, taskScopeProblem, withTaskFieldScope, withFieldTranslation,
  type Definition, type DraftField, type Manager, type FieldSummary, type ObjectSummary, type Settings,
} from './builder-model'

type Props = {
  dark: boolean
  archived: boolean
  query: string
  csrfToken: string
  item: ObjectSummary
  objects: ObjectSummary[]
  maxHops?: number
  fieldTypes: Manager['fieldTypes']
  catalogs: Manager['optionCatalogs']
  drafts?: DraftField[]
  draft: Definition
  update?: (next: Definition) => void
  editCatalog?: (id: string, options: CatalogOption[]) => void
  renderRelation?: (field: FieldSummary, close: () => void) => ReactNode
  paired?: Set<string>
  prepareBackground?: () => void
  canUpdateAll?: (field: string, settings: Settings) => boolean
  access?: AccessSource
}

const typeLabels = new Set<string>(fieldKinds)
function typeCaption(type: string, b: (key: string) => string) {
  if (type === 'createdAt' || type === 'updatedAt') return b('datetime')
  if (type === 'createdBy' || type === 'updatedBy') return b('relation')
  return typeLabels.has(type) ? b(type) : type || '—'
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

export function PublishedFields(props: Props) {
  const relations = !!props.renderRelation
  const { item, draft, dark } = props
  const { t, i18n, b, action } = useBuilderLabels(dark)
  const [selected, select] = useState<FieldSummary>()
  const [removing, confirm] = useState<FieldSummary>()
  const entries = (item.fields ?? []).filter(f => !relations || relationType(typeOf(f))).map(f => visibleValues(f, draft))
    .filter(f => !setting(f, 'deleted')?.value && !draft.fields?.[f.key]?.settings?.deleted)
    .map(field => ({ ...field, displayName: fieldCaption(item, field, i18n.locale, draft) }))
  const pipeline = objectValue(draft.settings?.pipeline)
  const locked = new Set([draft.settings?.titleField ?? setting(item, 'titleField')?.value ?? 'name',
    pipeline.field, pipeline.selector])
  for (const { key, type } of primaryCardFields) {
    const field = draft.fields?.[key]
    if (field?.type === type && !field.settings?.archived) locked.add(key)
  }
  function allowed(field: FieldSummary, property: 'archived' | 'deleted') {
    const link = related(field, draft)
    if (link && (props.paired?.has(field.key) ||
      pairedField(item.key, field, props.objects.find(obj => obj.key === link.targets[0])))) return false
    return props.update && field.open && !locked.has(field.key) &&
      !setting(field, 'systemManaged')?.value && !link?.inverseOf && !link?.cascadeDelete && setting(field, property)?.editable
  }
  function mark(field: FieldSummary, property: 'archived' | 'deleted') {
    const original = draft.fields?.[field.key]
    if (!allowed(field, property)) return
    const settings = { ...original?.settings, [property]: !setting(field, property)?.value }
    if (property === 'deleted') delete settings.archived
    const removeScope = settings[property] && !!draft.settings?.taskFieldScopes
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
        <ButtonControl label={b('deleteField') + ' · ' + caption(field)} iconOnly appearance={{ ...appearance, tone: 'danger' }} leading={<IconTrash />}
          onClick={() => confirm(field)} />} />}
    </div>
  }
  const rows = filterCatalog(entries, props.query, props.archived, i18n.locale, caption, item)
  const heading = b(relations ? 'relations' : 'fields')
  return <section className="grid min-w-0 gap-3">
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
    {removing && <MessageDialog open dark={dark} tone="error" title={b('deleteField') + ' · ' + caption(removing)}
      description={b('deleteFieldInfo')} cancelLabel={t('cancel')} onClose={() => confirm(undefined)}
      confirm={{ label: b('deleteField'), onClick: () => { mark(removing, 'deleted'); confirm(undefined) } }} />}
    {selected && (props.renderRelation ? props.renderRelation(selected, () => select(undefined)) :
      <FieldDialog {...props} field={selected} close={() => select(undefined)} />)}
  </section>
}

function FieldDialog({ dark, csrfToken, access, item, objects, prepareBackground, canUpdateAll, catalogs, maxHops, fieldTypes, drafts, draft, update, editCatalog, field, close }: Props & { field: FieldSummary; close: () => void }) {
  const { b, i18n } = useBuilderLabels(dark)
  const key = field.key
  const type = typeOf(field)
  const original = draft.fields?.[key]
  const targets = related(field, draft)?.targets
  const factory = item.instance === false && !original?.type
  const effective = factorySettings(field, factory)
  const [settings, configure] = useState<Settings>(() => ({ ...effective, ...original?.settings }))
  const editable = Boolean(update && field.open && field.properties?.some(p => p.editable))
  const scoped = editable && setting(item, 'taskFieldScopes')?.editable
  const originalScope = objectValue(draft.settings?.taskFieldScopes)[key]
  const [scope, setScope] = useState(typeof originalScope === 'string' ? originalScope : 'all')
  const activeScope = settings.hidden === true || settings.archived === true ? 'all' : scope
  const scopeIssue = scoped ? taskScopeProblem(activeScope, settings) : undefined
  const allows = (name: string) => editable && setting(field, name)?.editable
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
  const choice = type === 'enum' || type === 'multi_enum' || allows('options')
  const sourceId = objectValue(settings.optionSource).catalogId
  const catalogId = typeof sourceId === 'string' ? sourceId : ''
  const [edits, setEdits] = useState<CatalogOption[]>()
  const [blocked, setBlocked] = useState(false)
  const options = edits ?? catalogOptions(Array.isArray(settings.options) ? settings.options : catalogs[catalogId]?.options ?? [])
  const optionValues = choice ? options.map(option => ({ ...option, label: optionLabel(option, i18n.locale) })) : undefined
  const changed = (name: string, value: boolean | string) => configure({ ...settings, [name]: value })
  function configured() {
    const next = { ...settings }
    for (const [name, value] of Object.entries(limits)) {
      if (badLimit(name)) continue
      if (value) next[name] = Number(value)
      else delete next[name]
    }
    return next
  }
  function save(updateAll = false) {
    if (!editable || !update || numbers.some(badLimit) || fileLimits || missingFormula(settings) || scopeIssue) return
    if (updateAll) prepareBackground?.()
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
    // Factory values are shown in the form but only explicit edits belong
    // in the override. Preserve a removal even if it clears the last key.
    for (const name of Object.keys(effective)) {
      if (!Object.hasOwn(original?.settings ?? {}, name) && JSON.stringify(next[name]) === JSON.stringify(effective[name])) delete next[name]
    }
    const fields = { ...draft.fields }
    if (factory && !Object.keys(next).length && !original?.type && !draft.relations?.[key]) delete fields[key]
    else fields[key] = { ...(original ?? (factory ? {} : { type })), settings: next }
    update({ ...draft, fields, ...(objectSettings && { settings: objectSettings }) })
    close()
  }
  const calculationSetting = type === 'expression' ? 'expressionTemplate' : 'calculation'
  const updateAllChanged = computed.has(type) && settings.materialized === true &&
    (original?.settings?.materialized !== true ||
      JSON.stringify(settings[calculationSetting]) !== JSON.stringify(original?.settings?.[calculationSetting]))
  const updateAllAllowed = updateAllChanged && !blocked && !!label.trim() && !numbers.some(badLimit) && !fileLimits &&
    !missingFormula(settings) && !scopeIssue && canUpdateAll?.(key, settings) === true
  const parameters: FieldParameters = { dark, csrfToken, type, field, settings, update: configure, optionValues,
    updateAll: computed.has(type) ? { disabled: !updateAllAllowed, onClick: () => save(true) } : undefined,
    stage: Boolean(stage), objects, maxHops, fieldTypes, drafts, object: item.key, local: Object.keys(draft.fields ?? {}) }
  const dirty = useDialogChanges(settings, label, limits, scope, edits) || blocked
  const content = <>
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
      </div>
      {!editable && <PublishedProperties dark={dark} item={field} catalogs={catalogs} />}
      {editable && factory && <FactoryReset dark={dark} item={field} overrides={original?.settings} settings={settings} update={configure} />}
      {editable && <BuilderParameters {...parameters} />}
      {editable && !!targets?.length && <CreationRule dark={dark} csrfToken={csrfToken} object={item.key}
        field={field} settings={settings} update={configure} />}
      {editable && <BuilderRules dark={dark} csrfToken={csrfToken} object={item.key} optionValues={optionValues}
        field={field} targets={targets} settings={settings} update={configure} />}
      {editable && descriptor && <BuilderFieldPreview dark={dark} csrfToken={csrfToken} object={item.key} name={key}
        descriptor={descriptor} targets={targets} settings={{ ...configured(), label, ...(optionValues && { options: optionValues }) }} />}
  </>
  const [tab, select] = useState('settings')
  const [permissionsDirty, setPermissionsDirty] = useState(false)
  const [accessCommand, setAccessCommand] = useState<AccessSave>()
  const [saving, setSaving] = useState(false)
  const [discard, prompt] = useState(false)
  // A field can disappear from the writable projection while its draft
  // is open. Keep the original row visible until the conflict is dismissed.
  const published = access?.item.fields?.find(f => f.key === key && f.grantActions?.includes('read')) ??
    (permissionsDirty ? field : undefined)
  const permissions = tab === 'permissions' && !!published
  function leaveAccess() {
    setPermissionsDirty(false)
    select('settings')
  }
  const applyField = dirty && editable ? save : undefined
  const saveOnClose = permissionsDirty ? accessCommand && (() => accessCommand.save(applyField ?? close)) : applyField
  return <FieldDialogFrame dirty={dirty || permissionsDirty} dark={dark} title={caption(field)} close={close} busy={saving}
    wide={permissions} save={editable && !permissions ? save : undefined} saveOnClose={saveOnClose}
    blocked={blocked || !label.trim() || numbers.some(badLimit) || fileLimits || missingFormula(settings) || !!scopeIssue}>
    {access && published ? <Tabs.Root value={tab} className="grid min-w-0 grid-cols-1 gap-2.5"
      onValueChange={(next, { event }) => {
        // Returning focus after Cancel must not open the same prompt again.
        if (saving || event instanceof FocusEvent) return
        if (permissionsDirty) prompt(true)
        else select(next)
      }}>
      <ViewTabList label={caption(field)} dark={dark} variant="subtle-pill">
        {['settings', 'permissions'].map(id => <ViewTab key={id} value={id} name={b(id)} active={tab === id} />)}
      </ViewTabList>
      <Tabs.Panel value="settings" keepMounted className="flex min-w-0 flex-col gap-2.5">{content}</Tabs.Panel>
      <Tabs.Panel value="permissions">
        {permissions && <Permissions {...access} dark={dark} csrfToken={csrfToken} field={published}
          onDirty={setPermissionsDirty} onSaving={setSaving} onCommand={setAccessCommand} />}
      </Tabs.Panel>
      {discard && <ChangesDialog dark={dark} onClose={() => prompt(false)} onDiscard={leaveAccess}
        onSave={accessCommand && (() => accessCommand.save(leaveAccess))} busy={saving} />}
    </Tabs.Root> : content}
  </FieldDialogFrame>
}
