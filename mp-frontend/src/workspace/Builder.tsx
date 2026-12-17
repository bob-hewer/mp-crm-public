import { Tabs } from '@base-ui/react/tabs'
import { IconArrowLeft, IconCheck, IconPlus, IconTrash } from '@tabler/icons-react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import { RecordRequestError, request } from '../records'
import { useDraftGuard } from '../unsaved'
import { ButtonControl } from '../ui/ActionControls'
import { buttonTone } from '../ui/button-preview'
import { CrmValue } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { RecordList } from '../ui/records/RecordList'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { Permissions } from './BuilderAccess'
import { BuilderCatalog, canArchive, canDelete } from './BuilderCatalog'
import { BuilderLocalization, TranslationDirectory } from './BuilderLocalization'
import { BuilderMetadata } from './BuilderMetadata'
import { BuilderSettings, scheduleFields } from './BuilderSettings'
import { BuilderOverview } from './BuilderOverview'
import { BuilderIndexes } from './BuilderIndexes'
import { BuilderPlan, preparationAvailable, useBuilderPlan } from './BuilderPlan'
import { CatalogDirectory, SharedOptions, TagOptions, catalogOptions, serializeOptions } from './BuilderOptions'
import { PublishedFields } from './BuilderPublished'
import { TableReview, useTablePublication, type TableChanges } from './BuilderRelationTables'
import { BuilderTransfer, TransferDialog } from './BuilderTransfer'
import { PipelineSettings } from './PipelineSettings'
import { defaultPipelineLabel } from './pipeline'
import { defaultAssignee } from './pipeline-editor'
import { FieldEditor, useBuilderLabels } from './BuilderFields'
import {
  caption, compileFields, conditionChoices, creationTypes, fieldProblem, normalizeViewBindings, objectValue, withSetting,
  applyFieldCaptions, manager, managerCaptions, managerObjectCaptions, multipleRelation, newField, policy, receipt, relationType, review, setting,
  captionTarget, titleName, withTranslation, type NewTitle,
  ImpreciseSource, retype, sourceFor, type Definition, type DraftField, type Manager, type ObjectSummary,
  type Publication, type CatalogEdits,
} from './builder-model'
import { quiet, useSubject } from './runtime'
import type { CatalogOption } from '../ui/catalog-model'
import { ShellLoading } from '../ui/shell/ShellLoading'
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
const reserved = ['id', 'tags', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy']

function Failure({ dark, error, reload, deleting }: { dark: boolean; error: unknown; reload: () => void; deleting?: boolean }) {
  const { action, b, t, problem } = useBuilderLabels(dark)
  const issue = error instanceof RecordRequestError ? error.issues[0] : undefined
  const message = issue?.code === 'reserved_name' && !issue.field ? b('deletedKey') :
    deleting && error instanceof RecordRequestError && error.code === 'invalid_metadata_change' &&
      (!issue || issue.code === 'archive_dependency') ? b('deleteBlocked') : undefined
  return <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={message ?? (error instanceof ImpreciseSource ? b('precisionRisk') : issue ? b('invalidChange') : problem(error))}
      description={issue && !message ? [issue.path || issue.field, issue.code].filter(Boolean).join(' · ') : undefined} />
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
  const [operation, setOperation] = useState<{ key: string; deleting: boolean }>()
  const select = props.onSelect ?? setSelected
  const [translated, translate] = useWorkspaceState('settings.localization', z.string().optional(), undefined)
  const [picked, pick] = useWorkspaceState('settings.catalog', z.union([z.literal('tags'), z.guid()]).optional(), undefined)
  const [addingCatalog, setAddingCatalog] = useState(false)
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
  const directory = selected === 'catalogs'
  const languageObject = selected === 'localization' && data?.objects.some(item => item.key === translated) ? translated : undefined
  const existing = picked && (picked === 'tags' || Object.hasOwn(data?.optionCatalogs ?? {}, picked)) ? picked : undefined
  const catalog = addingCatalog && canManage ? 'new' : existing
  const tagList = catalog === 'tags'
  const tags = useTagCatalog(!!data && directory)
  const current = data?.objects.find(item => item.key === (languageObject ?? selected))
  const target = canTransfer && !selected && operation && data?.objects.find(item =>
    item.key === operation.key && (operation.deleting ? canDelete(item) : canArchive(item)))
  function closeCatalog() {
    setDirty(false)
    setAddingCatalog(false)
    pick(undefined)
  }
  const creating = canManage && (selected === 'new' || !selected && !data?.objects.length)
  const denied = selected === 'new' && !canManage || selected === 'transfer' && !canTransfer
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="min-h-0 flex-1 overflow-auto p-3 sm:p-5">
      <div className="mx-auto grid max-w-[960px] gap-4">
        <header className="flex flex-wrap items-center gap-3">
          {selected && !directory && <ButtonControl label={b(languageObject ? 'translations' : 'catalog')} appearance={action} leading={<IconArrowLeft />}
            onClick={() => leave(() => languageObject ? translate(undefined) : select(undefined))} />}
          <h1 className="text-xl font-semibold">{selected === 'catalogs' ? b('optionCatalogs') : current ? caption(current) :
            selected === 'metadata' ? b('metadata') : selected === 'localization' ? b('translations') :
            selected === 'transfer' ? b('transfer') : data && creating ? b('newObject') : t('builder')}</h1>
          {data && !selected && canTransfer && <div className="ms-auto">
            <BuilderTransfer data={data} dark={dark} csrfToken={props.csrfToken} onPublished={props.onPublished}
              onRestored={props.onRestored} />
          </div>}
        </header>
        {result.isError ? <Failure error={result.error} dark={dark} reload={reload} /> :
          !data ? <ShellLoading>{t('loading')}</ShellLoading> :
          denied ? <Alert dark={dark} tone="error" title={t('denied')} /> :
          creating ? <Editor {...props} key={generation} data={data} source={{}} reload={reload} onDirty={setDirty} /> :
          !selected ? <BuilderCatalog canManage={canManage} dark={dark} objects={data.objects} select={select}
            archive={canTransfer ? key => setOperation({ key, deleting: false }) : undefined}
            remove={canTransfer ? key => setOperation({ key, deleting: true }) : undefined} /> :
          selected === 'metadata' ? <BuilderMetadata dark={dark} data={data} open={select} reload={reload} /> :
          selected === 'localization' && !languageObject ? <TranslationDirectory readOnly={!canTransfer} dark={dark} objects={data.objects} open={translate} /> :
          selected === 'transfer' ? <TransferDialog {...props} data={data} standalone close={() => select(undefined)} /> :
          directory ? <>
            <CatalogDirectory dark={dark} data={data} tags={tags.data}
              open={id => id === 'new' ? setAddingCatalog(true) : pick(id)} canManage={canManage} />
            {tags.isError && <Failure error={tags.error} dark={dark} reload={() => void tags.refetch()} />}
            {tags.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
            {tagList && tags.data && <TagOptions dark={dark} csrfToken={props.csrfToken} data={tags.data} editable={canTransfer}
              onDirty={() => setDirty(true)} cancel={() => leave(closeCatalog)} saved={closeCatalog}
              reload={() => leave(() => { closeCatalog(); void tags.refetch() })} />}
            {catalog && !tagList && <SharedOptions key={catalog} dark={dark} csrfToken={props.csrfToken} data={data} editable={canManage}
              selected={catalog} onDirty={() => setDirty(true)} cancel={() => leave(closeCatalog)} saved={closeCatalog}
              reload={() => leave(() => { closeCatalog(); void result.refetch() })} />}
          </> :
          !current ? <Alert dark={dark} tone="error" title={t('denied')} /> :
            <Existing {...props} leave={leave} onDirty={setDirty} key={[selected, generation, admin, canManage].join(':')} data={data} item={current} localization={Boolean(languageObject)} reload={reload} />}
        {target && operation && data && <ObjectActionDialog key={data.revision} {...props} item={target} revision={data.revision}
          deleting={operation.deleting} close={() => setOperation(undefined)} reload={reload} />}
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

// The manager projection can omit authored properties. Even changing a single
// flag requires the complete definition and the separate export grant.
function useObjectSource(key: string, revision: string, csrfToken: string, enabled: boolean) {
  const subject = useSubject()
  return useQuery({
    ...editing, enabled, queryKey: ['crm', 'builder', 'source', subject, key, revision],
    queryFn: ({ signal }) => sourceFor(key, csrfToken, signal),
  })
}

function usePublication(key: string, csrfToken: string, onPublished: (object: string, revision: string) => void) {
  const preview = useMutation({
    ...quiet,
    mutationFn: async (body: Publication) => {
      const result = review.parse(await request(path + '/preview', { method: 'POST', csrfToken, body }))
      const proposed = result.objects.find(obj => obj.key === key)
      if (!proposed || result.revision !== body.revision) throw new RecordRequestError(409)
      if (body.objects[key].settings?.deleted === true &&
        (setting(proposed, 'deleted')?.value !== true || result.candidate === body.revision)) throw new RecordRequestError(409)
      return { body, proposed }
    },
  })
  const publish = useMutation({
    ...quiet,
    mutationFn: async (body: Publication) => receipt.parse(await request(path, { method: 'POST', csrfToken, body })),
    onSuccess: ({ revision }, body) => {
      const settings = body.objects[key].settings
      return onPublished(settings?.archived === true || settings?.deleted === true ? '' : key, revision)
    },
  })
  return { preview, publish }
}

function ObjectActionDialog({ item, revision, dark, csrfToken, close, reload, onPublished, deleting }: Props & {
  item: ObjectSummary; revision: string; close: () => void; reload: () => void; deleting: boolean
}) {
  const { action, primary, t, b } = useBuilderLabels(dark)
  const source = useObjectSource(item.key, revision, csrfToken, true)
  const { preview, publish } = usePublication(item.key, csrfToken, key => { close(); return onPublished(key) })
  const archived = setting(item, 'archived')?.value === true
  const title = b(deleting ? 'deleteObject' : archived ? 'restoreObject' : 'archiveObject') + ' · ' + caption(item)
  const mismatch = source.data && (source.data.settings?.deleted === true || (source.data.settings?.archived === true) !== archived)
  const error = source.error ?? preview.error ?? publish.error ?? (mismatch && new RecordRequestError(409))
  const busy = preview.isPending || publish.isPending
  function submit() {
    if (busy || !source.data || error) return
    if (preview.data) return publish.mutate(preview.data.body)
    const settings = { ...source.data.settings }
    if (deleting) {
      delete settings.archived
      settings.deleted = true
    } else settings.archived = !archived
    preview.mutate({ revision, objects: { [item.key]: { ...source.data, settings } } })
  }
  return <Modal open title={title} onClose={() => { if (!busy) close() }}>
    <section className="grid w-96 max-w-full gap-3 p-3">
      <h2 className="font-semibold">{title}</h2>
      <CrmValue fieldType="text" label={b('key')} value={item.key} />
      {(deleting || !archived) && <Alert dark={dark} tone="warning" title={b(deleting ? 'deleteObjectHint' : 'archiveHint')} />}
      {preview.data && <p>{b('review')}</p>}
      {error && <Failure dark={dark} error={error} deleting={deleting} reload={() => { close(); reload() }} />}
      <div className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={action} disabled={busy} onClick={close} />
        {!error && <ButtonControl key={preview.data ? 'publish' : 'preview'} label={b(!preview.data ? 'preview' : deleting ? 'deleteObject' : 'publish')}
          appearance={preview.data && deleting ? { ...primary, tone: buttonTone(dark, 'red') } : primary}
          disabled={busy || !source.data} onClick={submit} />}
      </div>
    </section>
  </Modal>
}

function Existing(props: EditorProps & { item: ObjectSummary; leave: (next: () => void) => void }) {
  const { dark, item, data, csrfToken, reload, admin, canManage } = props
  const { b, t } = useBuilderLabels(dark)
  const [selectedTab, select] = useWorkspaceState('settings.object.' + item.key, z.string(), 'settings')
  const access = admin && !props.localization && selectedTab === 'permissions'
  const subject = useSubject()
  const authored = admin && canManage && item.open && item.instance !== false
  const source = useObjectSource(item.key, data.revision, csrfToken, authored)
  const acl = useQuery({
    ...editing, enabled: access, queryKey: ['crm', 'builder', 'acl', subject, item.key, data.revision],
    queryFn: async ({ signal }) => policy.parse(await request('admin/acl/' + item.key, { method: 'GET' }, signal)),
  })
  const unavailable = !authored || source.error instanceof RecordRequestError && source.error.status === 403
  const sections = ['settings', 'fields', 'relations']
  for (const name of ['indexes', 'pipeline']) {
    const property = setting(item, name)
    if (unavailable ? property?.value != null : property?.editable) sections.push(name === 'pipeline' ? 'pipelineTab' : name)
  }
  if (admin) sections.push('permissions')
  const tab = props.localization ? 'translations' : sections.includes(selectedTab) ? selectedTab : 'settings'
  return <Tabs.Root value={tab} onValueChange={next => {
    // Permissions publish independently. Switching between object tabs
    // keeps the shared draft alive, crossing the boundary needs consent.
    if (access !== (next === 'permissions')) props.leave(() => select(next))
    else select(next)
  }} className="@container grid min-w-0 gap-4">
    {!props.localization && <ViewTabList label={t('builder')} dark={dark}>
      {sections.map(id => <ViewTab key={id} value={id} name={b(id)} active={tab === id} />)}
    </ViewTabList>}
    <Tabs.Panel value={access ? 'settings' : tab}>
      {unavailable ? <div className="grid gap-3">
        <Alert dark={dark} tone="info" title={b(!canManage ? 'readOnly' : admin ? 'unavailable' : 'delegate')} />
        <BuilderOverview dark={dark} item={item} tab={tab} catalogs={data.optionCatalogs} />
        {(tab === 'fields' || tab === 'relations') && <PublishedFields fieldTypes={data.fieldTypes} catalogs={data.optionCatalogs}
          dark={dark} csrfToken={csrfToken} item={item} objects={data.objects} draft={{}} relations={tab === 'relations'} />}
      </div> : source.isError ? <Failure error={source.error} dark={dark} reload={reload} /> :
        !source.data ? <ShellLoading>{t('loading')}</ShellLoading> :
          <Editor {...props} source={source.data} tab={tab} />}
    </Tabs.Panel>
    {admin && <Tabs.Panel value="permissions">
      {acl.isError ? <Failure error={acl.error} dark={dark} reload={reload} /> :
        acl.data ? <Permissions {...props} base={acl.data} /> :
          access && <ShellLoading>{t('loading')}</ShellLoading>}
    </Tabs.Panel>}
  </Tabs.Root>
}

function Editor({ data, source, item, dark, csrfToken, admin, canManage, onPublished, reload, onDirty, tab: existingTab }: EditorProps & {
  source: Definition; item?: ObjectSummary; tab?: string
}) {
  const { t, b, action, primary, problem, i18n: { locale } } = useBuilderLabels(dark)
  const [key, setKey] = useState(item?.key ?? '')
  const [draft, setDraft] = useState(source)
  const [editedName, setName] = useState<string>()
  const name = editedName ?? (item ? caption(item) : '')
  const [firstTitle, setTitle] = useState<NewTitle>({ key: 'name' })
  const settings = draft.settings ?? {}
  const [newTab, setNewTab] = useState('settings')
  const tab = existingTab ?? newTab
  const [changes, setChanges] = useState<CatalogEdits>({})
  const catalogs = { ...data.optionCatalogs }
  for (const [id, options] of Object.entries(changes)) catalogs[id] = { ...catalogs[id], options }
  function editCatalog(id: string, options: CatalogOption[]) {
    setChanges({ ...changes, [id]: serializeOptions(catalogs[id].options, options) })
  }
  const [editingField, edit] = useState<{ index: number; initial: DraftField }>()
  const [fields, setFields] = useState<DraftField[]>([])
  const [tables, setTables] = useState<TableChanges>(() => new Map())
  const [tableReview, reviewTables] = useState(false)
  const canEditLayouts = admin && canManage
  const placements = new Map(tables)
  for (const name of placements.keys()) {
    const options = draft.fields?.[name]?.settings
    if (options?.hidden || options?.archived || options?.deleted) placements.delete(name)
  }
  for (const field of fields) {
    if (multipleRelation(field.type) && !field.settings.hidden && (field.cardTables?.compact || field.cardTables?.detail)) {
      placements.set(field.key, field.cardTables)
    }
  }
  const pipeline = objectValue(settings.pipeline)
  const stageFields = new Set([pipeline.field, pipeline.selector])
  for (const bound of stageFields) {
    if (typeof bound !== 'string') continue
    const id = fields.find(f => f.key === bound)?.catalog ?? objectValue(draft.fields?.[bound]?.settings?.optionSource).catalogId
    if (typeof id === 'string' && catalogs[id]) catalogs[id] = { ...catalogs[id], pipelineBound: true }
  }
  const [checked, check] = useState(false)
  const definitionDirty = !!editingField || Object.keys(changes).length > 0 || fields.length > 0 || (item ? name !== caption(item) || draft !== source :
    Boolean(name || key || firstTitle.key !== 'name' || firstTitle.label !== undefined || Object.keys(draft).length))
  const dirty = definitionDirty || placements.size > 0
  const plan = useBuilderPlan(item?.key, csrfToken)
  useEffect(() => { onDirty(dirty && !plan.id) }, [dirty, onDirty, plan.id])
  const existing = new Set([...reserved, ...Object.keys(draft.fields ?? {}), ...item?.fields?.map(f => f.key) ?? []])
  if (!item) existing.add(firstTitle.key)
  const allowed = new Set(data.fieldTypes.filter(type => type.instanceOpen).map(type => type.key))
  const fieldTypes = creationTypes(data.fieldTypes, tab === 'relations')
  const targets = !item && objectKey.safeParse(key).success ? [...data.relationTargets, key] : data.relationTargets
  const conditions = conditionChoices(draft, fields, item, locale)
  const keyIssue = !objectKey.safeParse(key).success ? 'invalidObject' :
    !item && data.deletedKeys?.includes(key) ? 'deletedKey' :
    !item && data.objects.some(obj => obj.key === key) ? 'duplicate' : undefined
  const problems = fields.map(field => fieldProblem(field, fields, existing, conditions))
  const title = !item ? { ...newField(), key: firstTitle.key, label: titleName(firstTitle, locale), required: true } : undefined
  const titleIssue = title && fieldProblem(title, fields, new Set(reserved), conditions)
  const drafts = title && !titleIssue ? [title, ...fields] : fields
  const cards = useTablePublication(key, csrfToken, canEditLayouts, placements, locale, onPublished)
  const { preview, publish } = usePublication(key, csrfToken, (object, revision) =>
    placements.size ? cards.publish.mutate(revision) : onPublished(object))
  const candidate = preview.data
  const proposedFields = candidate && managerObjectCaptions(candidate.proposed, locale).fields
  const migration = publish.error instanceof RecordRequestError && publish.error.status === 400 &&
    publish.error.code === 'invalid_metadata_change' && retype.safeParse(publish.error.issues[0]).data
  const approved = publish.variables?.retypes ?? []
  const confirm = migration && migration.object === key && candidate?.body.objects[key].fields?.[migration.field] &&
    !approved.some(item => item.field === migration.field)
  const busy = publish.isPending || plan.start.isPending || cards.publish.isPending
  function revise() {
    reviewTables(false)
    preview.reset()
    publish.reset()
    plan.forget()
  }
  if (plan.id) return <BuilderPlan id={plan.id} dark={dark} csrfToken={csrfToken} back={revise}
    published={() => { plan.forget(); onPublished(key) }} />
  const planError = plan.start.error
  const code = planError instanceof RecordRequestError && planError.issues[0]?.code
  const background = candidate && item && !placements.size && !candidate.body.catalogOptions && !migration && preparationAvailable(source, candidate.body.objects[key])
  if (cards.publish.isError) {
    const { error, variables: revision } = cards.publish
    const retry = !(error instanceof RecordRequestError && error.status < 500)
    const description = [cards.size && b('presentation.' + cards.size), problem(error)].filter(Boolean).join(' · ')
    return <div className="grid gap-3">
      <Alert dark={dark} tone="error" title={b(tableReview ? 'cardTablesFailed' : 'metadataSavedTablesFailed')} description={description} />
      <TableReview dark={dark} changes={placements} />
      <div className="flex justify-end gap-2">
        <ButtonControl label={b('openPublished')} appearance={action} onClick={() => onPublished(key)} />
        {retry && <ButtonControl label={t('retry')} appearance={primary} onClick={() => cards.publish.mutate(revision)} />}
      </div>
    </div>
  }
  if (candidate || tableReview) return <div className="grid min-w-0 gap-4">
    <h2 className="font-semibold">{b('review')}</h2>
    <div className="grid gap-2 sm:grid-cols-2">
      <CrmValue fieldType="text" widthUnits="full" label={b('name')} value={name.trim()} />
      <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={key} />
    </div>
    {['description', 'pluralLabel', 'icon', 'color', 'showNavigation', 'tasksEnabled', 'calendarEnabled', 'historyEnabled', 'priorityEnabled', 'priorityField', 'bookingEnabled', ...scheduleFields,
      'titleField', 'translations', 'indexes', 'pipeline'].map(name =>
      settings[name] !== source.settings?.[name] && <div key={name}>
        {b(name === 'pipeline' ? 'pipelineTab' : name)} · {typeof settings[name] === 'string' ? settings[name] : b('modified')}
      </div>)}
    {placements.size > 0 && <TableReview dark={dark} changes={placements} />}
    {candidate?.body.catalogOptions && <section>
      <h3 className="font-semibold">{b('catalogChanges')}</h3>
      {Object.keys(candidate.body.catalogOptions).map(id => <p key={id}>{catalogs[id].displayName || catalogs[id].name} · {catalogs[id].options.length}</p>)}
    </section>}
    {!!proposedFields?.length && <RecordList readOnly label={b('fields')} emptyLabel={t('empty')}
      data={proposedFields} rowId={field => field.key}>
      {field => {
        const added = drafts.find(f => f.key === field.key)
        const changed = draft.fields?.[field.key] !== source.fields?.[field.key] ||
          draft.relations?.[field.key] !== source.relations?.[field.key]
        return <div className="flex min-w-0 flex-1 flex-wrap justify-between gap-2 whitespace-normal">
          <span className="wrap-anywhere">{added ? added.label.trim() + ' · ' + field.key : caption(field) === field.key ? field.key : caption(field) + ' · ' + field.key}</span>
          {changed && <span>{setting(field, 'deleted')?.value ? b('deleteField') : setting(field, 'archived')?.value ? b('archived') : b('modified')}</span>}
          {field.program && <span>{b('resultType')} · {field.program.result}</span>}
          {added && <span className="text-muted">{b(added.type)}</span>}
        </div>
      }}
    </RecordList>}
    {candidate && confirm && migration ? <MessageDialog open dark={dark} tone="warning" size="md" title={b('confirmType')}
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
        onClick={() => {
          plan.start.reset()
          if (candidate) publish.mutate(candidate.body)
          else cards.publish.mutate(data.revision)
        }} />
    </div>
  </div>

  const relations = tab === 'relations'
  const pendingFields = fields.map((field, index) => ({ field, index })).filter(({ field }) => relationType(field.type) === relations)
  function definitionWithPipeline() {
    const doc = compileFields(draft, name, drafts)
    if (drafts.some(field => field.pipeline)) {
      const assignee = defaultAssignee(doc)
      doc.settings.pipeline = { ...objectValue(doc.settings.pipeline), key: 'main', label: defaultPipelineLabel(locale),
        ...assignee && { assignee } }
    }
    return doc
  }
  function changePipeline(next: Definition) {
    // The graph works on a compiled projection. Return pending fields to
    // their editor so a later compile cannot overwrite stage or default edits.
    const pending = new Map(fields.map(field => [field.key, field]))
    const existing = { ...draft.fields }
    const selector = objectValue(next.settings?.pipeline).selector
    for (const [key, definition] of Object.entries(next.fields ?? {})) {
      if (Object.hasOwn(existing, key)) {
        const { catalogId } = objectValue(definition.settings?.optionSource)
        const options = definition.settings?.options
        // A published selector owns its labels in the catalog. Send edits
        // through the existing joint publication instead of an inline list.
        if (selector === key && typeof catalogId === 'string' && Array.isArray(options)) {
          setChanges(current => ({ ...current, [catalogId]: options }))
          existing[key] = { ...definition, settings: withSetting(definition.settings ?? {}, 'options', undefined) }
        } else existing[key] = definition
        continue
      }
      if (definition.type !== 'enum') continue
      const values = definition.settings ?? {}
      const field: DraftField = pending.get(key) ?? { ...newField(), key, type: 'enum', label: String(values.label ?? key),
        automaticName: selector === key ? 'pipeline' : 'stage' }
      const settings = withSetting(field.settings, 'defaultValue', values.defaultValue)
      if (field.catalog && Array.isArray(values.options)) settings.options = values.options
      pending.set(key, { ...field, settings, pipeline: false,
        options: !field.catalog && Array.isArray(values.options) ? catalogOptions(values.options) : field.options })
    }
    setFields([...pending.values()])
    const settings = withSetting(draft.settings ?? {}, 'pipeline', next.settings?.pipeline)
    setDraft({ ...draft, fields: existing, settings })
  }
  function replacePending(index: number, field?: DraftField) {
    const prior = fields[index]
    const next = fields.slice()
    if (field) next[index] = field
    else next.splice(index, 1)
    setFields(next)
    if (!prior || prior.key === field?.key) return
    const bindings = { ...settings }
    for (const binding of [...scheduleFields, 'priorityField', 'kanbanField', 'kanbanTotalField', 'titleField']) {
      if (bindings[binding] !== prior.key) continue
      if (field) bindings[binding] = field.key
      else {
        delete bindings[binding]
        if (binding === 'priorityField') bindings.priorityEnabled = false
        if (binding === 'kanbanField') delete bindings.kanbanCreateInOptions
        if (binding === 'kanbanTotalField') delete bindings.kanbanTotalOperation
        if (binding === 'scheduleStartField') {
          delete bindings.scheduleEndField
          delete bindings.scheduleAllDayField
          delete bindings.scheduleDurationField
        }
      }
    }
    setDraft({ ...draft, settings: bindings })
  }
  function submit() {
    check(true)
    if (preview.isPending || keyIssue || titleIssue || !name.trim() || problems.some(Boolean)) return
    if (!definitionDirty && placements.size) return reviewTables(true)
    const doc = definitionWithPipeline()
    if (!item) doc.settings.calendarEnabled ??= false
    if (!item || setting(item, 'translations')?.editable) applyFieldCaptions(doc, fields, locale, title)
    normalizeViewBindings(doc)
    if (item && (name === caption(item) || captionTarget(item, locale, 'label') === 'translation')) {
      if (settings.label === undefined) delete doc.settings.label
      else doc.settings.label = settings.label
      if (name !== caption(item)) doc.settings = withTranslation(doc.settings, locale, 'label', name.trim())
    }
    if (doc.settings?.tasksEnabled === false && doc.settings.bookingEnabled === true) doc.settings.bookingEnabled = false
    const used = new Set(Object.values(doc.fields ?? {}).map(field => objectValue(field.settings?.optionSource).catalogId))
    const catalogOptions = Object.fromEntries(Object.entries(changes).filter(([id]) => used.has(id)))
    preview.mutate({ revision: data.revision, objects: { [key]: doc },
      ...(Object.keys(catalogOptions).length > 0 && { catalogOptions }) })
  }
  const content = <fieldset disabled={preview.isPending} className="@container grid min-w-0 gap-4">
    {item && tab === 'translations' && <BuilderLocalization dark={dark} item={item} draft={draft} update={setDraft} />}
    {item && tab === 'indexes' && <BuilderIndexes dark={dark} item={item} draft={draft} update={setDraft} />}
    {tab === 'pipelineTab' && <PipelineSettings dark={dark} object={key} csrfToken={csrfToken}
      allowNewField={(!item || item.addFields) && allowed.has('enum')} catalogs={catalogs}
      definition={definitionWithPipeline()} onChange={changePipeline} />}
    {tab === 'settings' && <BuilderSettings dark={dark} item={item} draft={draft} fields={fields} catalogs={catalogs}
      firstTitle={firstTitle} titleIssue={titleIssue} setTitle={setTitle}
      allowed={allowed} object={key} name={name} checked={checked} keyIssue={keyIssue}
      setKey={setKey} setName={setName} update={setDraft} addFields={setFields} />}
    {(tab === 'fields' || relations) && <>
      {(!item || (relations ? item.addRelations : item.addFields)) && fieldTypes.length > 0 && <div className="flex justify-end">
        <ButtonControl appearance={primary} leading={<IconPlus />} label={b(relations ? 'addRelation' : 'add')}
          onClick={() => edit({ index: fields.length, initial: { ...newField(), type: fieldTypes[0] } })} />
      </div>}
      {item && <PublishedFields fieldTypes={data.fieldTypes} catalogs={catalogs} dark={dark} csrfToken={csrfToken} item={item}
        tables={canEditLayouts && relations ? { revision: data.revision, changes: tables, update: setTables } : undefined}
        objects={data.objects} draft={draft} drafts={fields} update={setDraft} relations={relations} editCatalog={editCatalog} />}
      {!item && !relations && <p className="text-sm text-muted">{b('defaultFields')}</p>}
      {!!pendingFields.length && <RecordList readOnly label={b(tab)} emptyLabel={t('empty')} data={pendingFields}
        rowId={row => String(row.index)}>
        {({ field, index }) => <div className="flex min-w-0 flex-1 items-center gap-2">
          {stageFields.has(field.key) ? <span>{field.label} · {field.key}</span> :
            <ButtonControl label={field.label + ' · ' + field.key} appearance={{ ...action, variant: 'ghost' }}
              onClick={() => edit({ index, initial: field })} />}
          <span className="text-muted">{b(field.type)}</span>
          {checked && problems[index] && <span className="text-danger">{b(problems[index])}</span>}
          {stageFields.has(field.key) ? <span className="ms-auto text-muted">{b('pipelineTab')}</span> :
            <ButtonControl label={b('remove') + ' · ' + field.label} leading={<IconTrash />} iconOnly className="ms-auto"
              appearance={{ ...action, variant: 'ghost' }} onClick={() => replacePending(index)} />}
        </div>}
      </RecordList>}
      {editingField && <FieldEditor dark={dark} csrfToken={csrfToken} initial={editingField.initial} types={fieldTypes}
        allowCardTables={canEditLayouts}
        title={b(editingField.index < fields.length ? 'editField' : relations ? 'addRelation' : 'add')}
        object={key} objects={data.objects} fieldTypes={data.fieldTypes} drafts={drafts}
        local={[...Object.keys(draft.fields ?? {}), ...drafts.map(f => f.key)]}
        catalogs={catalogs} targets={targets} problem={field => fieldProblem(field,
          fields.filter((_, index) => index !== editingField.index), existing, conditions)}
        conditions={new Map([...conditions].filter(([key]) => key !== editingField.initial.key))}
        allowPipeline={!item && !draft.settings?.pipeline && !fields.some(f => f !== editingField.initial && f.pipeline)}
        close={() => edit(undefined)} apply={(field, options) => {
          replacePending(editingField.index, field)
          if (field.catalog && options) editCatalog(field.catalog, options)
          edit(undefined)
        }} />}
    </>}
    {checked && (tab !== 'settings' && (!!keyIssue || !!titleIssue || !name.trim()) || problems.some(Boolean)) &&
      <Alert dark={dark} tone="error" title={b('checkFields')} />}
    {preview.isError && <Failure error={preview.error} dark={dark} reload={reload} />}
    <div className="flex justify-end">
      <ButtonControl appearance={primary} label={b('preview')} onClick={submit} disabled={preview.isPending} />
    </div>
  </fieldset>
  if (item) return content
  return <Tabs.Root value={newTab} onValueChange={setNewTab} className="@container grid min-w-0 gap-4">
    <ViewTabList label={t('builder')} dark={dark}>
      {['settings', 'fields', 'relations', ...(allowed.has('enum') ? ['pipelineTab'] : [])].map(id =>
        <ViewTab key={id} value={id} name={b(id)} active={tab === id} />)}
    </ViewTabList>
    <Tabs.Panel value={tab}>{content}</Tabs.Panel>
  </Tabs.Root>
}
