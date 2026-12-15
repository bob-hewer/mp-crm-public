import { useState } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { RecordTable } from '../ui/records/RecordTable'
import { filterCatalog } from './BuilderCatalog'
import { Choice, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { BuilderFieldPreview } from './BuilderFieldPreview'
import { BuilderParameters, FileSelection } from './BuilderParameters'
import { PublishedProperties } from './BuilderOverview'
import { BuilderRules } from './BuilderRules'
import { BuilderOptions } from './BuilderOptions'
import {
  caption, catalogLabels, fieldKinds, invalidFileLimits, missingFormula, objectValue, relation, relationType, setting, typeOf, type Definition, type DraftField, type Manager, type FieldSummary, type ObjectSummary,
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
  const { t, i18n, b } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const [archived, showArchived] = useState(false)
  const [selected, select] = useState<FieldSummary>()
  const entries = (item.fields ?? []).filter(f => !relations || relationType(typeOf(f))).map(f => visibleValues(f, draft))
  const rows = filterCatalog(entries, query, archived, i18n.locale)
  const heading = b(relations ? 'relations' : 'fields')
  return <section className="grid min-w-0 gap-3">
    <div className="grid items-end gap-3 sm:grid-cols-[2fr_1fr]">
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
      ]} />
    {selected && <FieldDialog {...props} field={selected} close={() => select(undefined)} />}
  </section>
}

function FieldDialog({ dark, csrfToken, item, objects, catalogs, fieldTypes, drafts, draft, update, field, close }: Props & { field: FieldSummary; close: () => void }) {
  const { primary, t, b } = useBuilderLabels(dark)
  const key = field.key
  const type = typeOf(field)
  const original = draft.fields?.[key]
  const [settings, configure] = useState({ ...original?.settings })
  const [endpoint, setEndpoint] = useState(related(field, draft))
  // Only an authored field or the generated title supports an override.
  // Never synthesize a writable definition for audit or closed fields.
  const editable = Boolean(update && field.open && (original || key === 'name' && type === 'short_text'))
  const allows = (name: string) => editable && setting(field, name)?.editable
  const canCascade = editable && draft.relations?.[key] && field.properties?.some(p => p.path === relationPath && p.editable)
  const title = draft.settings?.titleField ?? setting(item, 'titleField')?.value
  const pipeline = draft.settings?.pipeline
  const stage = pipeline && typeof pipeline === 'object' && !Array.isArray(pipeline) && (pipeline.field === key || pipeline.selector === key)
  const flags = ['required', 'hidden', 'showInFeed', 'allowCustomOptions']
    .filter(name => allows(name) && !(name === 'required' && objectValue(settings.formula).enabled === true) && !(stage && (name === 'required' || name === 'allowCustomOptions')))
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
  const label = typeof settings.label === 'string' ? settings.label : caption(field)
  const descriptor = fieldTypes.find(item => item.key === type)
  const catalogId = objectValue(settings.optionSource).catalogId
  const optionValues = typeof catalogId === 'string' ?
    Array.isArray(settings.options) ? settings.options : catalogs[catalogId]?.options : undefined
  const changed = (name: string, value: boolean | string) => configure({ ...settings, [name]: value })
  const modes = setting(field, 'editability')?.declaration?.choices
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
    if (!editable || !update || numbers.some(badLimit) || fileLimits || missingFormula(settings)) return
    const next = configured()
    const fields = { ...draft.fields, [key]: { ...(original ?? { type }), settings: next } }
    const relations = canCascade && endpoint ? { ...draft.relations, [key]: endpoint } : draft.relations
    update({ ...draft, fields, ...(relations && { relations }) })
    close()
  }
  return <Modal title={caption(field)} open onClose={close}>
    <section className="grid max-h-[85dvh] w-2xl max-w-full gap-4 overflow-auto p-4">
      <h2 className="font-semibold">{caption(field)}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <CrmValue fieldType="text" widthUnits="full" label={b('fieldKey')} value={key} framed />
        <CrmValue fieldType="text" widthUnits="full" label={b('type')} value={typeCaption(type, b)} framed />
        {editable && typeof catalogId === 'string' && optionValues &&
          <CrmValue fieldType="text" widthUnits="full" label={b('optionSource')} value={catalogLabels(catalogs).get(catalogId) ?? catalogId} framed />}
        {allows('label') && <TextEntry dark={dark} label={b('fieldName')} value={label} change={v => changed('label', v)}
          issue={!label.trim() ? b('missingName') : undefined} />}
        {allows('description') && <TextEntry dark={dark} label={b('description')} required={false}
          value={typeof settings.description === 'string' ? settings.description : ''} change={v => changed('description', v)} />}
        {allows('editability') && modes?.length ? <Choice dark={dark} label={b('editability')} items={modes} display={b}
          value={typeof settings.editability === 'string' ? settings.editability : 'editable'} change={v => changed('editability', v)} /> : null}
        {type === 'attachments' && allows('maxItems') && <FileSelection dark={dark}
          minimum={limit('minItems')} maximum={limit('maxItems')} change={maxItems => setLimits({ ...limits, maxItems })} />}
        {numbers.map(name => <TextEntry dark={dark} key={name} label={b(name)} required={false}
          value={limit(name)} change={v => setLimits({ ...limits, [name]: v })}
          issue={badLimit(name) ? b('invalidLimit') : fileLimits ? b('fileLimits') : undefined} />)}
        {flags.map(name => <Toggle key={name} dark={dark} label={b(name)} checked={(settings[name] ?? setting(field, name)?.value) === true}
          change={v => changed(name, v)} />)}
        {endpoint && <CrmValue widthUnits="full" fieldType="text" label={b('targets')} value={endpoint.targets.join(', ')} framed />}
        {endpoint?.inverseOf && <CrmValue widthUnits="full" fieldType="text" label={b('inverse')} value={endpoint.inverseOf} framed />}
        {canCascade && endpoint && <Toggle dark={dark} label={b('cascade')} checked={endpoint.cascadeDelete === true}
          change={cascadeDelete => setEndpoint({ ...endpoint, cascadeDelete })} />}
        {allows('archived') && key !== title && !stage && <Toggle dark={dark} label={b('archivedField')}
          checked={settings.archived === true} change={v => changed('archived', v)} />}
      </div>
      {!editable && <PublishedProperties dark={dark} item={field} catalogs={catalogs} />}
      {editable && <BuilderParameters dark={dark} csrfToken={csrfToken} type={type} field={field} settings={settings} update={configure} optionValues={optionValues}
        stage={Boolean(stage)} objects={objects} fieldTypes={fieldTypes} drafts={drafts} object={item.key} local={Object.keys(draft.fields ?? {})} />}
      {allows('options') && !stage && objectValue(settings.optionSource).kind !== 'catalog' && Array.isArray(settings.options) &&
        <BuilderOptions dark={dark} options={settings.options} update={options => configure({ ...settings, options })} />}
      {editable && <BuilderRules dark={dark} csrfToken={csrfToken} object={item.key} optionValues={optionValues}
        field={field} settings={settings} update={configure} targets={endpoint?.targets} />}
      {editable && descriptor && <BuilderFieldPreview dark={dark} csrfToken={csrfToken} object={item.key} name={key}
        descriptor={descriptor} targets={endpoint?.targets} settings={{ ...configured(), label, ...(optionValues && { options: optionValues }) }} />}
      <footer className="flex flex-wrap justify-end gap-2">
        <ButtonControl label={t('back')} appearance={dialogSecondary(dark)} onClick={close} />
        {editable && <ButtonControl label={b('applyField')} appearance={primary} onClick={save}
          disabled={!label.trim() || numbers.some(badLimit) || fileLimits || missingFormula(settings)} />}
      </footer>
    </section>
  </Modal>
}
