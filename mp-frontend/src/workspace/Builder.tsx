import { Tabs } from '@base-ui/react/tabs'
import { IconArrowLeft, IconCheck, IconPlus } from '@tabler/icons-react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { RecordRequestError, request } from '../records'
import { useDraftGuard } from '../unsaved'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { RecordList } from '../ui/records/RecordList'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { Permissions } from './BuilderAccess'
import { BuilderCatalog } from './BuilderCatalog'
import { BuilderLocalization, TranslationDirectory } from './BuilderLocalization'
import { BuilderMetadata } from './BuilderMetadata'
import { BuilderOverview } from './BuilderOverview'
import { BuilderIndexes } from './BuilderIndexes'
import { BuilderPlan, preparationAvailable, useBuilderPlan } from './BuilderPlan'
import { CatalogDirectory, SharedOptions, TagOptions } from './BuilderOptions'
import { PublishedFields } from './BuilderPublished'
import { BuilderTransfer, TransferDialog } from './BuilderTransfer'
import { PipelineSettings } from './PipelineSettings'
import { Choice, FieldEditor, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import {
  caption, compileFields, conditionChoices, fieldKinds, fieldProblem, manager, managerCaptions, newField, policy, receipt, relationType, review, setting,
  ImpreciseSource, retype, sourceFor, type Definition, type DraftField, type Manager, type ObjectSummary,
  type Publication,
} from './builder-model'
import { quiet, useSubject } from './runtime'
import { objectIcons } from './object-icons'
import { objectKey } from './schema'
import { useTagCatalog } from './tag-catalog'

type Props = {
  dark: boolean
  csrfToken: string
  object?: string
  admin?: boolean
  canManage?: boolean
  onSelect?: (key?: string) => void
  onPublished: (object: string) => void
  onRestored?: () => void
}

const path = 'admin/metadata'
const editing = { ...quiet, staleTime: Infinity }
const reserved = ['id', 'name', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy']

function Failure({ dark, error, reload }: { dark: boolean; error: unknown; reload: () => void }) {
  const { action, b, t, problem } = useBuilderLabels(dark)
  const issue = error instanceof RecordRequestError && error.issues[0]
  return <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={error instanceof ImpreciseSource ? b('precisionRisk') : issue ? b('invalidChange') : problem(error)}
      description={issue ? [issue.path || issue.field, issue.code].filter(Boolean).join(' · ') : undefined} />
    <div><ButtonControl appearance={action} label={t('reload')} onClick={reload} /></div>
  </div>
}

export function Builder({ admin = true, canManage = true, ...rest }: Props) {
  const props = { ...rest, admin, canManage }
  const subject = useSubject()
  const canTransfer = admin && canManage
  const { dark, object } = props
  const { t, i18n, b, action } = useBuilderLabels(dark)
  const [selected, setSelected] = useState(object)
  const select = props.onSelect ?? setSelected
  const [languageObject, translate] = useState<string>()
  const [catalog, pick] = useState<string>()
  const [generation, reset] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [pending, prompt] = useState<() => void>()
  function leave(next: () => void) {
    if (dirty) prompt(() => next)
    else next()
  }
  useDraftGuard(dirty)
  const reload = () => leave(() => reset(value => value + 1))
  const result = useQuery({
    ...editing, queryKey: ['crm', 'builder', subject, admin, canManage, generation],
    queryFn: async ({ signal }) => manager.parse(await request(path, { method: 'GET' }, signal)),
    select: (data: Manager) => managerCaptions(data, i18n.locale),
  })
  const data = result.data
  const tagList = catalog === 'tags'
  const directory = selected === 'catalogs' && !catalog
  const tags = useTagCatalog(!!data && (directory || tagList))
  const current = data?.objects.find(item => item.key === (languageObject ?? selected))
  const listName = catalog && (tagList ? b('tagCatalog') : data?.optionCatalogs[catalog]?.name ?? b('addCatalog'))
  function closeCatalog() {
    setDirty(false)
    pick(undefined)
  }
  const creating = canManage && (selected === 'new' || !selected && !data?.objects.length)
  const denied = selected === 'new' && !canManage || selected === 'transfer' && !canTransfer
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="min-h-0 flex-1 overflow-auto p-3 sm:p-5">
      <div className="mx-auto grid max-w-5xl gap-4">
        <header className="flex flex-wrap items-center gap-3">
          {selected && !directory && <ButtonControl label={b(catalog ? 'optionCatalogs' : languageObject ? 'translations' : 'catalog')} appearance={action} leading={<IconArrowLeft />}
            onClick={() => leave(() => catalog ? closeCatalog() : languageObject ? translate(undefined) : select(undefined))} />}
          <h1 className="text-xl font-semibold">{listName || (selected === 'catalogs' ? b('optionCatalogs') : current ? caption(current) :
            selected === 'metadata' ? b('metadata') : selected === 'localization' ? b('translations') :
            selected === 'transfer' ? b('transfer') : data && creating ? b('newObject') : t('builder'))}</h1>
          {data && !selected && canTransfer && <div className="ms-auto">
            <BuilderTransfer data={data} dark={dark} csrfToken={props.csrfToken} onPublished={props.onPublished}
              onRestored={props.onRestored} />
          </div>}
        </header>
        {result.isError ? <Failure error={result.error} dark={dark} reload={reload} /> :
          !data ? <p role="status">{t('loading')}</p> :
          denied ? <Alert dark={dark} tone="error" title={t('denied')} /> :
          creating ? <Editor {...props} key={generation} data={data} source={{}} reload={reload} onDirty={setDirty} /> :
          !selected ? <BuilderCatalog canManage={canManage} dark={dark} objects={data.objects} select={select} /> :
          selected === 'metadata' ? <BuilderMetadata dark={dark} data={data} open={select} reload={reload} /> :
          selected === 'localization' && !languageObject ? <TranslationDirectory readOnly={!canTransfer} dark={dark} objects={data.objects} open={translate} /> :
          selected === 'transfer' ? <TransferDialog {...props} data={data} standalone close={() => select(undefined)} /> :
          directory || tagList ? <>
            {directory && <CatalogDirectory dark={dark} data={data} tags={tags.data} open={pick} canManage={canManage} />}
            {tags.isError && <Failure error={tags.error} dark={dark} reload={() => void tags.refetch()} />}
            {tags.isPending && <p role="status">{t('loading')}</p>}
            {tagList && tags.data && <TagOptions dark={dark} csrfToken={props.csrfToken} data={tags.data} editable={canTransfer}
              onDirty={() => setDirty(true)} cancel={() => leave(closeCatalog)} saved={closeCatalog}
              reload={() => leave(() => { closeCatalog(); void tags.refetch() })} />}
          </> :
          catalog ? <SharedOptions key={catalog} dark={dark} csrfToken={props.csrfToken} data={data} editable={canManage}
            selected={catalog} onDirty={() => setDirty(true)} cancel={() => leave(closeCatalog)} saved={closeCatalog}
            reload={() => leave(() => { closeCatalog(); void result.refetch() })} /> :
          !current ? <Alert dark={dark} tone="error" title={t('denied')} /> :
            <Existing {...props} leave={leave} onDirty={setDirty} key={[selected, generation, admin, canManage].join(':')} data={data} item={current} localization={Boolean(languageObject)} reload={reload} />}
        {pending && <MessageDialog open dark={dark} tone="warning" size="md" title={b('discardTitle')}
          cancelLabel={t('cancel')} onClose={() => prompt(undefined)}
          confirm={{ label: b('discard'), onClick: () => {
            prompt(undefined)
            setDirty(false)
            pending()
          } }} />}
      </div>
    </section>
  </FieldSet>
}

type EditorProps = Props & { admin: boolean; canManage: boolean; data: Manager; reload: () => void; localization?: boolean; onDirty: (dirty: boolean) => void }

function Existing(props: EditorProps & { item: ObjectSummary; leave: (next: () => void) => void }) {
  const { dark, item, data, csrfToken, reload, admin, canManage } = props
  const { b, t } = useBuilderLabels(dark)
  const [selectedTab, select] = useState(props.localization ? 'translations' : 'fields')
  const access = admin && selectedTab === 'permissions'
  const subject = useSubject()
  // An authorized manager projection is never a full replacement document.
  // Existing objects require the separate, administrator-only export grant.
  const authored = admin && canManage && item.open && item.instance !== false
  const source = useQuery({
    ...editing, enabled: authored, queryKey: ['crm', 'builder', 'source', subject, item.key, data.revision],
    queryFn: ({ signal }) => sourceFor(item.key, csrfToken, signal),
  })
  const acl = useQuery({
    ...editing, enabled: access, queryKey: ['crm', 'builder', 'acl', subject, item.key, data.revision],
    queryFn: async ({ signal }) => policy.parse(await request('admin/acl/' + item.key, { method: 'GET' }, signal)),
  })
  const unavailable = !authored || source.error instanceof RecordRequestError && source.error.status === 403
  const sections = ['fields', 'relations']
  for (const name of ['indexes', 'pipeline', 'translations']) {
    const property = setting(item, name)
    if (unavailable ? property?.value != null : property?.editable) sections.push(name === 'pipeline' ? 'pipelineTab' : name)
  }
  if (admin) sections.push('permissions')
  const tab = sections.includes(selectedTab) ? selectedTab : 'fields'
  return <Tabs.Root value={tab} onValueChange={next => {
    // Permissions publish independently. Switching between object tabs
    // keeps the shared draft alive, crossing the boundary needs consent.
    if (access !== (next === 'permissions')) props.leave(() => select(next))
    else select(next)
  }} className="@container grid min-w-0 gap-4">
    <ViewTabList label={t('builder')} dark={dark}>
      {sections.map(id => <ViewTab key={id} value={id} name={b(id)} active={tab === id} />)}
    </ViewTabList>
    <Tabs.Panel value={access ? 'fields' : tab}>
      {unavailable ? <div className="grid gap-3">
        <Alert dark={dark} tone="info" title={b(!canManage ? 'readOnly' : admin ? 'unavailable' : 'delegate')} />
        <BuilderOverview dark={dark} item={item} tab={tab} catalogs={data.optionCatalogs} />
        {(tab === 'fields' || tab === 'relations') && <PublishedFields fieldTypes={data.fieldTypes} catalogs={data.optionCatalogs}
          dark={dark} csrfToken={csrfToken} item={item} objects={data.objects} draft={{}} relations={tab === 'relations'} />}
      </div> : source.isError ? <Failure error={source.error} dark={dark} reload={reload} /> :
        !source.data ? <p role="status">{t('loading')}</p> :
          <Editor {...props} source={source.data} tab={tab} />}
    </Tabs.Panel>
    {admin && <Tabs.Panel value="permissions">
      {acl.isError ? <Failure error={acl.error} dark={dark} reload={reload} /> :
        acl.data ? <Permissions {...props} base={acl.data} /> :
          access && <p role="status">{t('loading')}</p>}
    </Tabs.Panel>}
  </Tabs.Root>
}

const scheduleFields = ['scheduleStartField', 'scheduleEndField', 'taskDeadlineField', 'scheduleAllDayField', 'scheduleDurationField']

function Editor({ data, source, item, dark, csrfToken, onPublished, reload, onDirty, tab = 'fields' }: EditorProps & {
  source: Definition; item?: ObjectSummary; tab?: string
}) {
  const { t, b, action, primary } = useBuilderLabels(dark)
  const [key, setKey] = useState(item?.key ?? '')
  const [draft, setDraft] = useState(source)
  const [name, setName] = useState(item ? caption(item) : '')
  const archived = draft.settings?.archived === true
  const settings = draft.settings ?? {}
  function configure(key: string, value?: string | boolean) {
    const next = { ...settings }
    if (value === undefined || value === '') delete next[key]
    else next[key] = value
    setDraft({ ...draft, settings: next })
  }
  const canEdit = (key: string) => !item || setting(item, key)?.editable
  const icon = typeof settings.icon === 'string' ? settings.icon : '$auto'
  const Icon = objectIcons.get(icon)
  const color = typeof settings.color === 'string' ? settings.color : undefined
  const title = setting(item, 'titleField')
  const candidates = title?.declaration?.choices ?? []
  const titleValue = settings.titleField ?? title?.value
  const canRename = !item || setting(item, 'label')?.editable
  const [fields, setFields] = useState<DraftField[]>([])
  const [checked, check] = useState(false)
  const dirty = fields.length > 0 || (item ? name !== caption(item) || draft !== source :
    Boolean(name || key || Object.keys(draft).length))
  const plan = useBuilderPlan(item?.key, csrfToken)
  useEffect(() => { onDirty(dirty && !plan.id) }, [dirty, onDirty, plan.id])
  const existing = new Set([...reserved, ...Object.keys(draft.fields ?? {}), ...item?.fields?.map(f => f.key) ?? []])
  const allowed = new Set(data.fieldTypes.filter(type => type.instanceOpen).map(type => type.key))
  const types = fieldKinds.filter(type => allowed.has(type) && (!relationType(type) || !item || item.addRelations))
  const targets = !item && objectKey.safeParse(key).success ? [...data.relationTargets, key] : data.relationTargets
  const conditions = conditionChoices(draft, fields)
  const keyIssue = !objectKey.safeParse(key).success ? 'invalidObject' :
    !item && data.objects.some(obj => obj.key === key) ? 'duplicate' : undefined
  const problems = fields.map(field => fieldProblem(field, fields, existing, conditions))
  const preview = useMutation({
    ...quiet,
    mutationFn: async (body: Publication) => {
      const result = review.parse(await request(path + '/preview', { method: 'POST', csrfToken, body }))
      const proposed = result.objects.find(obj => obj.key === key)
      if (!proposed || result.revision !== body.revision) throw new RecordRequestError(409)
      return { body, proposed }
    },
  })
  const publish = useMutation({
    ...quiet,
    mutationFn: async (body: Publication) => receipt.parse(await request(path, { method: 'POST', csrfToken, body })),
    onSuccess: (_, body) => onPublished(body.objects[key].settings?.archived === true ? '' : key),
  })
  const candidate = preview.data
  const migration = publish.error instanceof RecordRequestError && publish.error.status === 400 &&
    publish.error.code === 'invalid_metadata_change' && retype.safeParse(publish.error.issues[0]).data
  const approved = publish.variables?.retypes ?? []
  const confirm = migration && migration.object === key && candidate?.body.objects[key].fields?.[migration.field] &&
    !approved.some(item => item.field === migration.field)
  const busy = publish.isPending || plan.start.isPending
  function revise() {
    preview.reset()
    publish.reset()
    plan.forget()
  }
  if (plan.id) return <BuilderPlan id={plan.id} dark={dark} csrfToken={csrfToken} back={revise}
    published={() => { plan.forget(); onPublished(key) }} />
  const planError = plan.start.error
  const code = planError instanceof RecordRequestError && planError.issues[0]?.code
  const background = candidate && item && !migration && preparationAvailable(source, candidate.body.objects[key])
  if (candidate) return <div className="grid min-w-0 gap-4">
    <h2 className="font-semibold">{b('review')}</h2>
    <div className="grid gap-2 sm:grid-cols-2">
      <CrmValue fieldType="text" widthUnits="full" label={b('name')} value={name.trim()} />
      <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={key} />
    </div>
    {archived && <Alert dark={dark} tone="info" title={b('archiveHint')} />}
    {source.settings?.archived === true && !archived && <p>{b('restoreObject')}</p>}
    {['description', 'pluralLabel', 'icon', 'color', 'showNavigation', 'tasksEnabled', 'bookingEnabled', ...scheduleFields, 'titleField', 'translations', 'indexes', 'pipeline'].map(name =>
      settings[name] !== source.settings?.[name] && <div key={name}>
        {b(name === 'pipeline' ? 'pipelineTab' : name)} · {typeof settings[name] === 'string' ? settings[name] : b('modified')}
      </div>)}
    {!!candidate.proposed.fields?.length && <RecordList readOnly label={b('fields')} emptyLabel={t('empty')}
      data={candidate.proposed.fields} rowId={field => field.key}>
      {field => {
        const added = fields.find(f => f.key === field.key)
        const changed = draft.fields?.[field.key] !== source.fields?.[field.key] ||
          draft.relations?.[field.key] !== source.relations?.[field.key]
        return <div className="flex min-w-0 flex-1 flex-wrap justify-between gap-2 whitespace-normal">
          <span className="wrap-anywhere">{added ? added.label.trim() + ' · ' + field.key : caption(field) === field.key ? field.key : caption(field) + ' · ' + field.key}</span>
          {changed && <span>{setting(field, 'archived')?.value ? b('archived') : b('modified')}</span>}
          {field.program && <span>{b('resultType')} · {field.program.result}</span>}
          {added && <span className="text-muted">{b(added.type)}</span>}
        </div>
      }}
    </RecordList>}
    {confirm && migration ? <MessageDialog open dark={dark} tone="warning" size="md" title={b('confirmType')}
      description={key + '.' + migration.field + ' · ' + migration.params.from + ' → ' + migration.params.to + '. ' + b('typeWarning')}
      cancelLabel={t('cancel')} onClose={() => publish.reset()}
      confirm={{ label: b('confirmPublish'), onClick: () => publish.mutate({ ...candidate.body,
        retypes: [...approved, { object: key, field: migration.field, ...migration.params }] }) }} /> :
      publish.isError && <Failure error={publish.error} dark={dark} reload={reload} />}
    {background && <p className="text-sm text-muted">{b('planHint')}</p>}
    {planError && (code === 'schema_plan_limit' || code === 'schema_plan_unsupported' ?
      <Alert dark={dark} tone="error" title={b(code)} /> : <Failure error={planError} dark={dark} reload={reload} />)}
    <div className="flex flex-wrap justify-end gap-2">
      <ButtonControl label={t('back')} appearance={action} disabled={busy} onClick={revise} />
      {background && <ButtonControl label={b('planStart')} appearance={action} disabled={busy}
        onClick={() => { publish.reset(); plan.start.mutate(candidate.body) }} />}
      <ButtonControl label={b('publish')} leading={<IconCheck />} appearance={primary} disabled={busy}
        onClick={() => { plan.start.reset(); publish.mutate(candidate.body) }} />
    </div>
  </div>

  const fieldTypes = tab === 'relations' ? types.filter(relationType) : types
  const pendingFields = fields.map((field, index) => ({ field, index }))
    .filter(({ field }) => tab === 'fields' || relationType(field.type))
  function submit() {
    check(true)
    if (preview.isPending || keyIssue || !name.trim() || problems.some(Boolean)) return
    const doc: Definition = compileFields(draft, name, fields)
    if (item && name === caption(item)) {
      if (settings.label === undefined) delete doc.settings?.label
      else if (doc.settings) doc.settings.label = settings.label
    }
    preview.mutate({ revision: data.revision, objects: { [key]: doc } })
  }
  return <fieldset disabled={preview.isPending} className="grid min-w-0 gap-4">
    {item && tab === 'translations' && <BuilderLocalization dark={dark} item={item} draft={draft} update={setDraft} />}
    {item && tab === 'indexes' && <BuilderIndexes dark={dark} item={item} draft={draft} update={setDraft} />}
    {item && tab === 'pipelineTab' && <PipelineSettings dark={dark} object={key} csrfToken={csrfToken}
      allowNewField={item.addFields && allowed.has('enum')} catalogs={data.optionCatalogs} definition={draft} onChange={setDraft} />}
    {tab === 'fields' && <>
      <div className="grid gap-3 sm:grid-cols-2">
        <TextEntry dark={dark} label={b('name')} value={name} change={setName} disabled={!canRename}
          issue={checked && !name.trim() ? b('missingName') : undefined} />
        {item ? <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={key} framed /> :
          <TextEntry dark={dark} label={b('key')} value={key} change={setKey} description={b('invalidObject')}
            issue={checked && keyIssue ? b(keyIssue) : undefined} />}
        {canEdit('pluralLabel') && <TextEntry dark={dark} label={b('pluralLabel')}
          value={typeof settings.pluralLabel === 'string' ? settings.pluralLabel : ''} required={false}
          change={value => configure('pluralLabel', value)} />}
        {canEdit('description') && <TextEntry dark={dark} label={b('description')}
          value={typeof settings.description === 'string' ? settings.description : ''} required={false}
          change={value => configure('description', value)} />}
        {title?.editable && candidates.length > 0 && <Choice dark={dark} label={b('titleField')}
          value={typeof titleValue === 'string' ? titleValue : ''} items={candidates}
          display={name => {
            const field = item?.fields?.find(f => f.key === name)
            return field && caption(field) !== name ? caption(field) + ' · ' + name : name
          }} change={value => configure('titleField', value)} />}
        {!item && <TextEntry dark={dark} label={b('titleLabel')} required={false}
          value={String(draft.fields?.name?.settings?.label ?? '')} change={value => {
            const next = { ...draft.fields }
            if (value) next.name = { type: 'short_text', settings: { label: value } }
            else delete next.name
            setDraft({ ...draft, fields: next })
          }} />}
        {canEdit('icon') && <div className="flex items-center gap-2">
          {Icon && <Icon aria-hidden className="size-icon-lg shrink-0" style={{ color }} />}
          <div className="min-w-0 flex-1"><Choice dark={dark} label={b('icon')} value={icon}
            items={[...new Set(['$auto', ...objectIcons.keys(), icon])]}
            display={key => key === '$auto' ? b('automatic') : objectIcons.has(key) ? b('icon.' + key) : key}
            change={next => configure('icon', next === '$auto' ? undefined : next)} /></div>
        </div>}
        {canEdit('color') && <div className="flex items-end gap-2">
          <CrmField dark={dark} standalone widthUnits="full" fieldType="text" label={b('color')}>
            {control => <InputControl {...control} type="color" value={color ?? '#64748b'} onValueChange={v => configure('color', v)} />}
          </CrmField>
          <ButtonControl label={b('clearColor')} appearance={action} disabled={!color} onClick={() => configure('color')} />
        </div>}
        {canEdit('showNavigation') && <Toggle dark={dark} label={b('showNavigation')} checked={settings.showNavigation !== false}
          change={value => configure('showNavigation', value)} />}
      </div>
      {item && (canEdit('tasksEnabled') || scheduleFields.some(canEdit)) && <fieldset className="grid gap-2 sm:grid-cols-2">
        <legend className="mb-2 font-semibold">{b('schedule')}</legend>
        {canEdit('tasksEnabled') && <Toggle dark={dark} label={b('tasksEnabled')} checked={settings.tasksEnabled === true}
          change={value => configure('tasksEnabled', value)} />}
        {canEdit('bookingEnabled') && settings.tasksEnabled === true &&
          <Toggle dark={dark} label={b('bookingEnabled')} checked={settings.bookingEnabled === true}
            change={value => configure('bookingEnabled', value)} />}
        {scheduleFields.map(key => {
          const options = setting(item, key)?.declaration?.choices
          if (!canEdit(key) || !options?.length) return null
          return <Choice key={key} dark={dark} label={b(key)} items={['$none', ...options]}
            value={typeof settings[key] === 'string' ? settings[key] : '$none'}
            display={name => {
              const field = item.fields?.find(f => f.key === name)
              return name === '$none' ? b('unbound') : field && caption(field) !== name ? caption(field) + ' · ' + name : name
            }} change={value => configure(key, value === '$none' ? undefined : value)} />
        })}
        {settings.tasksEnabled === true && <p className="text-sm text-muted sm:col-span-2">{b('scheduleHelp')}</p>}
      </fieldset>}
      {!item && <p className="text-sm text-muted">{b('defaultFields')}</p>}
      {item && setting(item, 'archived')?.editable && <div>
        <ButtonControl label={b(archived ? 'restoreObject' : 'archiveObject')} appearance={action}
          onClick={() => configure('archived', !archived)} />
        {archived && <Alert dark={dark} tone="info" title={b('archiveHint')} />}
      </div>}
    </>}
    {(tab === 'fields' || tab === 'relations') && <>
      {item && <PublishedFields fieldTypes={data.fieldTypes} catalogs={data.optionCatalogs} dark={dark} csrfToken={csrfToken} item={item} objects={data.objects} draft={draft} drafts={fields} update={setDraft} relations={tab === 'relations'} />}
      {!!pendingFields.length && <RecordList readOnly label={b(tab)} emptyLabel={t('empty')} data={pendingFields}
        rowId={row => String(row.index)}>
        {({ field, index }) => <FieldEditor dark={dark} csrfToken={csrfToken} field={field} types={fieldTypes} object={key} objects={data.objects}
          fieldTypes={data.fieldTypes} drafts={fields} local={['name', ...Object.keys(draft.fields ?? {}), ...fields.map(f => f.key)]}
          catalogs={data.optionCatalogs} targets={targets} problem={checked ? problems[index] : undefined}
          conditions={new Map([...conditions].filter(([key]) => key !== field.key))}
          allowPipeline={!item && !fields.some(f => f !== field && f.pipeline)}
          update={patch => setFields(fields.map(f => f === field ? { ...f, ...patch } : f))}
          remove={() => setFields(fields.filter(f => f !== field))} />}
      </RecordList>}
      {(!item || item.addFields) && fieldTypes.length > 0 && <div>
        <ButtonControl appearance={action} leading={<IconPlus />} label={b(tab === 'relations' ? 'addRelation' : 'add')}
          onClick={() => setFields([...fields, { ...newField(), type: fieldTypes[0] }])} />
      </div>}
    </>}
    {checked && tab !== 'fields' && (!name.trim() || problems.some(Boolean)) &&
      <Alert dark={dark} tone="error" title={b('checkFields')} />}
    {preview.isError && <Failure error={preview.error} dark={dark} reload={reload} />}
    <div className="flex justify-end">
      <ButtonControl appearance={primary} label={b('preview')} onClick={submit} disabled={preview.isPending} />
    </div>
  </fieldset>
}
