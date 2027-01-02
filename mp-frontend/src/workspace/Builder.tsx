import { Tabs } from '@base-ui/react/tabs'
import { IconArrowLeft, IconArrowsExchange, IconCheck, IconPlus, IconTrash } from '@tabler/icons-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { useSettingRequest } from './setting-target'
import { useWorkspaceState, useWorkspaceStorage } from './workspace-state'
import { RecordRequestError } from '../records'
import { componentI18n } from '../i18n'
import { describeIssue, feedbackLabels, messages } from '../ui/feedback/messages'
import { useDraftGuard } from '../unsaved'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { FieldHelp } from '../ui/FieldActions'
import { ModalActivity } from '../ui/Modal'
import { ChangesDialog, SettingsDialog } from '../ui/SettingsDialog'
import { Alert, MessageDialog, NotificationProvider, SaveFeedback, useNotification } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { RecordList } from '../ui/records/RecordList'
import { SwitchControl } from '../ui/ValueControls'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { Permissions, type AccessSave } from './BuilderAccess'
import { BuilderCatalog, canArchive, canDelete, useBuilderSearch } from './BuilderCatalog'
import { BuilderLocalization } from './BuilderLocalization'
import { BuilderConflict, BuilderReview } from './BuilderConflict'
import { mergeSettings, type SettingConflict } from './merge-settings'
import { BuilderSettings } from './BuilderSettings'
import { BuilderOverview } from './BuilderOverview'
import { BuilderIndexes } from './BuilderIndexes'
import { calculationChanged, preparationAvailable, useBuilderPlan } from './BuilderPlan'
import { CatalogDirectory, SharedOptions, TagOptions, catalogOptions, serializeOptions } from './BuilderOptions'
import { PublishedFields } from './BuilderPublished'
import { BuilderRelationDialog } from './BuilderRelationDialog'
import { peerChanged, relationDocuments, updateSide, type RelationEdit, type RelationEdits } from './builder-relations'
import { TableReview, useTablePublication, type TableChanges } from './BuilderRelationTables'
import { TransferHistory } from './TransferHistory'
import { BuilderTransfer } from './BuilderTransfer'
import { PipelineToolbar } from './BuilderPipelines'
import { PipelineSettings } from './PipelineSettings'
import { defaultPipelineLabel } from './pipeline'
import { defaultAssignee, pipelineIssue, readGraph } from './pipeline-editor'
import { FieldEditor, Toggle, useBuilderLabels } from './BuilderFields'
import {
  caption, compileFields, conditionChoices, creationTypes, existingFieldKeys, fieldProblem, normalizeViewBindings, objectValue, withSetting,
  applyFieldCaptions, multipleRelation, newField, relationType, reservedFieldKey, setting,
  captionTarget, primaryCardFields, titleName, withTranslation, type NewTitle,
  ImpreciseSource, retype, type Definition, type DraftField, type Manager, type ObjectSummary,
  type CatalogEdits, type Publication, type Settings,
} from './builder-model'
import type { CatalogOption } from '../ui/catalog-model'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { objectKey } from './schema'
import { useTagCatalog } from './tag-catalog'
import { useAfterAutosave, usePageAutosave, useSettingsDraft } from './AutosaveNavigation'
import { useAutosave } from './useAutosave'
import { useBuilderCatalog, useObjectSource, usePublication } from './builder-publication'

type Props = {
  dark: boolean
  csrfToken: string
  object?: string
  admin?: boolean
  canManage?: boolean
  systemLocale?: string
  canLocalize?: boolean
  onSelect?: (key?: string) => void
  onPublished: (object: string) => void | Promise<void>
  onCreated?: (object: string) => void
  onRestored?: () => void
}

function Failure({ dark, error, reload, deleting, autosave, retry, persistent }: {
  dark: boolean; error: unknown; reload: () => void; deleting?: boolean; autosave?: boolean; retry?: () => void; persistent?: boolean
}) {
  const { action, b, t, problem, i18n } = useBuilderLabels(dark)
  const items = error instanceof RecordRequestError ? error.issues : []
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  function dependency(issue: RecordRequestError['issues'][number]) {
    const { location, kind } = issue.params ?? {}
    if (issue.code !== 'archive_dependency' || typeof location !== 'string' ||
      typeof kind !== 'string' || !['filter', 'sort', 'layout', 'total', 'relation', 'formula', 'workflow', 'rule'].includes(kind)) return
    return [issue.object, issue.field, b('dependency.' + kind), location].filter(Boolean).join(' · ')
  }
  const special = (issue: RecordRequestError['issues'][number]) =>
    dependency(issue) ?? (issue.code === 'migration_required' ? b('migrationRequired') :
      issue.code === 'reserved_name' && issue.field && reservedFieldKey(issue.field) ? b('reservedField') :
      issue.code === 'reserved_name' && !issue.field ? b('deletedKey') :
      deleting && issue.code === 'archive_dependency' ? b('deleteBlocked') : undefined)
  const message = items.length === 1 ? special(items[0]) :
    !items.length && deleting && error instanceof RecordRequestError && error.code === 'invalid_metadata_change' ? b('deleteBlocked') : undefined
  const title = message ?? (error instanceof ImpreciseSource ? b('precisionRisk') : items.length ? b('invalidChange') : problem(error))
  const description = !message && items.length ? items.map(item => dependency(item) ?? [
    item.object, item.path || item.field, special(item) ?? (Object.hasOwn(messages.en, item.code)
      ? describeIssue(item, labels) : labels('invalid_metadata_change')),
  ].filter(Boolean).join(' · ')).join(' ') : undefined
  if (autosave) return <SaveFeedback dark={dark} tone="error" title={title} description={description}>
    {retry && <ButtonControl appearance={action} label={t('retry')} onClick={retry} />}
    <ButtonControl appearance={action} label={t('reload')} onClick={reload} />
  </SaveFeedback>
  return <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={title} description={description} dismiss={persistent ? false : undefined} />
    <div className="flex gap-2">
      <ButtonControl appearance={action} label={t('reload')} onClick={reload} />
    </div>
  </div>
}

export function Builder(props: Props) {
  const { t } = useBuilderLabels(props.dark)
  return <NotificationProvider label={t('builder')} closeLabel={t('close')} dark={props.dark}>
    <BuilderPage key={props.object} {...props} />
  </NotificationProvider>
}

function BuilderPage({ admin = true, canManage = true, ...props }: Props) {
  const { t } = useBuilderLabels(props.dark)
  const [selected, setSelected] = useState(props.object)
  if (selected === 'transfer' || selected === 'export' || selected === 'transfer-history') {
    if (!admin || !canManage) return <Alert dark={props.dark} tone="error" title={t('denied')} />
    if (selected === 'transfer-history') return <div className="shell-page"><TransferHistory dark={props.dark} /></div>
    return <BuilderTransfer {...props} admin={admin} canManage={canManage} importing={selected === 'transfer'} />
  }
  return <ObjectManager {...props} admin={admin} canManage={canManage} object={selected} onSelect={props.onSelect ?? setSelected} />
}

function ObjectManager(props: Props & Required<Pick<Props, 'admin' | 'canManage' | 'onSelect'>>) {
  const { admin, canManage, dark, object: selected, onSelect: select } = props
  const canTransfer = admin && canManage
  const { t, i18n, b, action } = useBuilderLabels(dark)
  const [operation, setOperation] = useState<{ key: string; deleting: boolean }>()
  const [picked, pick] = useWorkspaceState('settings.catalog', z.union([z.literal('tags'), z.guid()]).optional(), undefined)
  const [addingCatalog, setAddingCatalog] = useState(false)
  const [generation, reset] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [permissionsDirty, setPermissionsDirty] = useState(false)
  const [accessCommand, setAccessCommand] = useState<AccessSave>()
  const [permissionsSaving, setPermissionsSaving] = useState(false)
  const notify = useNotification()
  async function saved(key: string, notifySuccess = true) {
    setDirty(false)
    setPermissionsDirty(false)
    if (notifySuccess) notify({ tone: 'success', title: b('saved') })
    await props.onPublished(key)
    if (creating && key) props.onCreated?.(key)
  }
  const [pending, prompt] = useState<() => void>()
  function leave(next: () => void) {
    if (dirty || permissionsDirty) prompt(() => next)
    else next()
  }
  useDraftGuard(dirty)
  const leaveEditor = useAfterAutosave(permissionsSaving ? undefined : leave) ?? leave
  const reload = () => leave(() => reset(value => value + 1))
  const result = useBuilderCatalog({
    section: !admin && (selected === 'catalogs' || selected === 'localization') ? selected : undefined,
    locale: i18n.locale, admin, canManage, generation, enabled: !dirty || !!selected && selected !== 'new',
  })
  const data = result.data
  const directory = selected === 'catalogs'
  const request = useSettingRequest()
  useLayoutEffect(() => {
    if (directory && request?.[0] === 'tags') pick('tags')
  }, [directory, request, pick])
  const existing = picked && (picked === 'tags' || Object.hasOwn(data?.optionCatalogs ?? {}, picked)) ? picked : undefined
  const catalog = addingCatalog && canManage ? 'new' : existing
  const tagList = catalog === 'tags'
  const tags = useTagCatalog(!!data && directory)
  const current = data?.objects.find(item => item.key === selected)
  const target = canTransfer && !selected && operation && data?.objects.find(item =>
    item.key === operation.key && (operation.deleting ? canDelete(item) : canArchive(item)))
  function closeCatalog() {
    setDirty(false)
    setAddingCatalog(false)
    pick(undefined)
  }
  const creating = canManage && (selected === 'new' || !selected && !data?.objects.length)
  useSettingsDraft((creating || selected === 'localization') && dirty || permissionsDirty, permissionsSaving)
  const denied = selected === 'new' && !canManage
  const listing = !creating && !selected || directory || selected === 'localization'
  const transfer = data && !selected && canTransfer && <ButtonControl label={b('transfer')} appearance={action}
    leading={<IconArrowsExchange />} onClick={() => leave(() => select('transfer'))} />
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className={listing ? 'flex min-h-0 flex-1 flex-col' : 'shell-inset shell-inset-top min-h-0 flex-1 overflow-auto'}>
      <div className={listing ? 'contents' : 'grid max-w-[960px] grid-cols-1 gap-4'}>
        {!listing && <header className="flex flex-wrap items-center gap-3">
          {selected && <ButtonControl label={b('catalog')} appearance={action} leading={<IconArrowLeft />}
            onClick={() => {
              // The router waits for this write and already owns the discard
              // decision. A deferred local action would ask a second time.
              if (permissionsSaving) select(undefined)
              else leaveEditor(() => select(undefined))
            }} />}
          <h1 className="text-xl font-semibold">{current ? caption(current) : data && creating ? b('newObject') : t('builder')}</h1>
          {transfer}
        </header>}
        {result.isError && !data ? <Failure error={result.error} dark={dark} reload={reload} /> :
          !data ? <ShellLoading>{t('loading')}</ShellLoading> :
          denied ? <Alert dark={dark} tone="error" title={t('denied')} /> :
          creating ? <Editor {...props} onPublished={saved} key={generation} data={data} source={{}} reload={reload} onDirty={setDirty} /> :
          !selected ? <BuilderCatalog canManage={canManage} dark={dark} objects={data.objects} select={select}
            transfer={transfer}
            archive={canTransfer ? key => setOperation({ key, deleting: false }) : undefined}
            remove={canTransfer ? key => setOperation({ key, deleting: true }) : undefined} /> :
          selected === 'localization' ? <BuilderLocalization dark={dark} data={data} editable={canManage} locale={props.systemLocale ?? i18n.locale}
            csrfToken={props.csrfToken} onDirty={setDirty} onPublished={() => saved('localization')} /> :
          directory ? <>
            <CatalogDirectory dark={dark} data={data} tags={tags.data}
              open={id => id === 'new' ? setAddingCatalog(true) : pick(id)} canManage={canManage} />
            {tags.isError && <Failure error={tags.error} dark={dark} reload={() => void tags.refetch()} />}
            {tags.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
            {tagList && tags.data && <TagOptions dark={dark} csrfToken={props.csrfToken} data={tags.data} editable={canTransfer}
              onDirty={() => setDirty(true)} cancel={closeCatalog} saved={closeCatalog}
              reload={() => leave(() => { closeCatalog(); void tags.refetch() })} />}
            {catalog && !tagList && <SharedOptions key={catalog} dark={dark} csrfToken={props.csrfToken} data={data} editable={canManage}
              selected={catalog} onDirty={() => setDirty(true)} cancel={closeCatalog} saved={closeCatalog}
              reload={() => leave(() => { closeCatalog(); void result.refetch() })} />}
          </> :
          !current ? <Alert dark={dark} tone="error" title={t('denied')} /> :
            <Existing {...props} onPermissionsDirty={setPermissionsDirty} onPermissionsSaving={setPermissionsSaving}
              onCommand={setAccessCommand} paused={!!pending} onPublished={saved} onAutosaved={key => saved(key, false)}
              onReopen={async key => { await saved(key); reset(value => value + 1) }} leave={leaveEditor} onDirty={setDirty}
              key={[selected, generation, admin, canManage].join(':')} data={data} item={current}
              reload={reload} />}
        {target && operation && data && <ObjectActionDialog key={data.revision} {...props} item={target} revision={data.revision}
          deleting={operation.deleting} close={() => setOperation(undefined)} reload={reload} />}
        {pending && <ChangesDialog dark={dark} onClose={() => prompt(undefined)} busy={permissionsSaving}
          onSave={accessCommand && (() => accessCommand.save(pending))}
          onDiscard={() => {
            setDirty(false)
            setPermissionsDirty(false)
            pending()
          }} />}
      </div>
    </section>
  </FieldSet>
}

type EditorProps = Props & {
  onReopen?: Props['onPublished']
  onAutosaved?: Props['onPublished']
  paused?: boolean
  admin: boolean
  canManage: boolean
  data: Manager
  reload: () => void
  onDirty: (dirty: boolean) => void
}

function ObjectActionDialog({ item, revision, dark, csrfToken, close, reload, onPublished, deleting }: Props & {
  item: ObjectSummary; revision: string; close: () => void; reload: () => void; deleting: boolean
}) {
  const { primary, t, b } = useBuilderLabels(dark)
  const source = useObjectSource(item.key, revision, csrfToken, item.instance !== false)
  const document = item.instance === false ? item.overrideSource : source.data
  const publish = usePublication(item.key, csrfToken, key => { close(); return onPublished(key) })
  const archived = setting(item, 'archived')?.value === true
  const command = b(deleting ? 'deleteObject' : archived ? 'restoreObject' : 'archiveObject')
  const title = command + ' · ' + caption(item)
  const mismatch = document && item.instance !== false && (document.settings?.deleted === true || (document.settings?.archived === true) !== archived)
  const error = source.error ?? publish.error ?? (mismatch && new RecordRequestError(409))
  const busy = publish.isPending
  function submit() {
    if (busy || !document || error) return
    const settings = { ...document.settings }
    if (deleting) {
      delete settings.archived
      settings.deleted = true
    } else settings.archived = !archived
    publish.mutate({ revision, objects: { [item.key]: { ...document, settings } } })
  }
  return <SettingsDialog dark={dark} title={title} busy={busy} explicit onClose={close} cancelLabel={t('cancel')}
    actions={!error && <ButtonControl label={command} appearance={deleting ? { ...primary, tone: 'danger' } : primary}
      disabled={!document} onClick={submit} />}>
    <CrmValue fieldType="text" label={b('key')} value={item.key} />
    {(deleting || !archived) && <Alert dark={dark} tone="warning" title={b(deleting ? 'deleteObjectHint' : 'archiveHint')} />}
    {error && <Failure dark={dark} error={error} deleting={deleting} reload={() => { close(); reload() }} />}
  </SettingsDialog>
}

function Existing(props: EditorProps & {
  item: ObjectSummary; leave: (next: () => void) => void
  onPermissionsDirty: (dirty: boolean) => void; onPermissionsSaving: (saving: boolean) => void
  onCommand: (command?: AccessSave) => void
}) {
  const { dark, item, data, csrfToken, reload, admin, canManage } = props
  const { b, t, i18n, action } = useBuilderLabels(dark)
  const [selectedTab, select] = useWorkspaceState('settings.object.' + item.key, z.string(), 'settings')
  const access = admin && selectedTab === 'permissions'
  // A factory definition is not exportable. Only its explicit overrides from
  // the authorized manager response can serve as a complete editing source.
  const overrides = item.instance === false ? item.overrideSource : undefined
  const authored = admin && canManage && item.open && (item.instance !== false || !!overrides)
  const source = useObjectSource(item.key, data.revision, csrfToken, authored && !overrides)
  const definition = overrides ?? source.data
  const unavailable = !authored || source.error instanceof RecordRequestError && source.error.status === 403
  const sections = ['settings', 'fields', 'relations']
  for (const name of ['indexes', 'pipeline']) {
    const property = setting(item, name)
    if (unavailable ? property?.value != null : property?.editable) sections.push(name === 'pipeline' ? 'pipelineTab' : name)
  }
  if (admin) sections.push('permissions')
  const tab = sections.includes(selectedTab) ? selectedTab : 'settings'
  const [pipelineToolbar, setPipelineToolbar] = useState<HTMLDivElement | null>(null)
  const fieldTab = tab === 'fields' || tab === 'relations'
  const scope = 'object.' + item.key + '.' + tab
  const [archived, showArchived] = useWorkspaceState('settings.' + scope + '.archived', z.boolean(), false)
  const { query, control } = useBuilderSearch(dark, scope + (archived ? '.archived' : ''))
  // A manager refresh and its authorized export complete independently.
  // Keep the editor mounted with a complete pair during either read.
  const [loaded, setLoaded] = useState<{ source: Definition; item: ObjectSummary; data: Manager }>()
  useLayoutEffect(() => {
    if (definition) setLoaded({ source: definition, item, data })
  }, [definition, item, data])
  return <Tabs.Root value={tab} onValueChange={(next, { event }) => {
    // Returning focus from a confirmation must not reopen the prompt.
    if (access !== (next === 'permissions') && event instanceof FocusEvent) return
    // Permissions publish independently. Switching between object tabs
    // keeps the shared draft alive, crossing the boundary needs consent.
    if (access !== (next === 'permissions')) props.leave(() => {
      if (access) props.onPermissionsDirty(false)
      select(next)
    })
    else select(next)
  }} className="@container grid min-w-0 grid-cols-1 gap-4">
    <ViewTabList label={t('builder')} dark={dark} variant="subtle-pill" reveal={tab}
      endActions={tab === 'pipelineTab' ? <div ref={setPipelineToolbar} className="contents" /> :
        fieldTab && <>
          {control}
          <SwitchControl appearance={{ ...action, size: 'sm', variant: 'none' }}
            label={b('archivedFields')} checked={archived} onCheckedChange={showArchived} />
        </>}>
      {sections.map(id => <ViewTab key={id} value={id} name={b(id)} active={tab === id} />)}
    </ViewTabList>
    <PipelineToolbar value={pipelineToolbar}><Tabs.Panel value={access ? 'settings' : tab}>
      {unavailable ? <div className="grid gap-3">
        <Alert dark={dark} tone="info" title={b(!canManage ? 'readOnly' : admin ? 'unavailable' : 'delegate')} />
        <BuilderOverview query={query} dark={dark} item={item} tab={tab} catalogs={data.optionCatalogs} />
        {fieldTab && <PublishedFields query={query} archived={archived} maxHops={data.maxHops} fieldTypes={data.fieldTypes} catalogs={data.optionCatalogs}
          access={admin ? { item, revision: data.revision, onPublished: props.onPublished } : undefined}
          dark={dark} csrfToken={csrfToken} item={item} objects={data.objects} draft={{}} renderRelation={tab === 'relations' ? (field, close) =>
            <BuilderRelationDialog dark={dark} csrfToken={csrfToken} data={data} object={item.key} name={caption(item)}
              draft={{}} drafts={[]} targets={data.relationTargets} published={field} close={close} /> : undefined} />}
      </div> : loaded ? <Editor {...props} {...loaded} tab={tab} query={query} archived={archived} /> :
        source.isError ? <Failure error={source.error} dark={dark} reload={reload} /> :
          <ShellLoading>{t('loading')}</ShellLoading>}
    </Tabs.Panel></PipelineToolbar>
    {access && <Tabs.Panel value="permissions">
      <Permissions {...props} revision={data.revision} onDirty={props.onPermissionsDirty} onSaving={props.onPermissionsSaving} />
    </Tabs.Panel>}
  </Tabs.Root>
}

function Editor({ data: incoming, source: definition, item: current, paused, onReopen, onAutosaved, dark, csrfToken,
  admin, canManage, canLocalize = admin, onPublished, reload, onDirty, tab: existingTab, query = '', archived = false }: EditorProps & {
  source: Definition; item?: ObjectSummary; tab?: string; query?: string; archived?: boolean
}) {
  const { t, b, action, primary, problem, i18n: { locale } } = useBuilderLabels(dark)
  const [{ data, source, item }, setBase] = useState({ data: incoming, source: definition, item: current })
  const [key, setKey] = useState(item?.key ?? '')
  const lastDistinctKey = useRef(key)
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
  const [relationEdits, setRelationEdits] = useState<RelationEdits>(() => new Map())
  const canEditLayouts = admin && canManage
  const localTables = new Map(tables)
  for (const name of localTables.keys()) {
    const options = draft.fields?.[name]?.settings
    if (options?.hidden || options?.archived || options?.deleted) localTables.delete(name)
  }
  for (const field of fields) {
    if (multipleRelation(field.type) && !field.settings.hidden && field.cardTable) {
      localTables.set(field.key, field.cardTable)
    }
  }
  const placements = new Map<string, TableChanges>()
  if (localTables.size) placements.set(key, localTables)
  const paired = new Set<string>()
  const existingPeers = new Set<string>()
  let peerDirty = false
  for (const [name, { peer }] of relationEdits) {
    if (!peer) continue
    paired.add(name)
    if (peer.object === key) {
      paired.add(peer.value.key)
      if (!peer.published) existingPeers.add(peer.value.key)
    }
    const target = data.objects.find(obj => obj.key === peer.object)
    if (peer.object === key && peer.published) continue
    if (peerChanged(peer, target, locale)) peerDirty = true
    if (!peer.value.settings.hidden && peer.value.cardTable) {
      const changes = placements.get(peer.object) ?? new Map()
      changes.set(peer.value.key, peer.value.cardTable)
      placements.set(peer.object, changes)
    }
  }
  const pipeline = objectValue(settings.pipeline)
  const graphProblem = useMemo(() => pipelineIssue(readGraph(draft)), [draft])
  const stageFields = new Set([pipeline.field, pipeline.selector])
  for (const bound of stageFields) {
    if (typeof bound !== 'string') continue
    const id = fields.find(f => f.key === bound)?.catalog ?? objectValue(draft.fields?.[bound]?.settings?.optionSource).catalogId
    if (typeof id === 'string' && catalogs[id]) catalogs[id] = { ...catalogs[id], pipelineBound: true }
  }
  const [checked, check] = useState(false)
  const definitionDirty = peerDirty || !!editingField || Object.keys(changes).length > 0 || fields.length > 0 || (item ? name !== caption(item) || draft !== source :
    Boolean(name || key || firstTitle.key !== 'name' || firstTitle.label !== undefined || Object.keys(draft).length))
  // Object tabs share one publication. Only changes to the draft create a
  // new attempt. A re-render, a failed request or a dismissed confirmation
  // must never resubmit the same change.
  const snapshot = useMemo(() => ({ draft, name, changes, fields, tables, relationEdits }),
    [draft, name, changes, fields, tables, relationEdits])
  const revision = useRef(data.revision)
  const [accepted, accept] = useState<typeof snapshot>()
  const [published, remember] = useState<{ draft: Publication; body: Publication }>()
  const lastWrite = useRef<{ draft: Publication; body: Publication; snapshot: typeof snapshot }>(undefined)
  const [rebase, setRebase] = useState<{ snapshot: typeof snapshot; base: Publication; proposal: Publication }>()
  const [review, setReview] = useState(false)
  const [queuedReview, setQueuedReview] = useState<{ snapshot: typeof snapshot; conflicts: SettingConflict[] }>()
  const [dialogs, setDialogs] = useState(0)
  const register = useCallback(() => {
    setDialogs(count => count + 1)
    return () => setDialogs(count => count - 1)
  }, [])
  const dirty = !!editingField || (accepted ? accepted !== snapshot : definitionDirty || placements.size > 0)
  const plan = useBuilderPlan(item?.key, csrfToken)
  const [planFailure, setPlanFailure] = useState<{ state?: 'failed' | 'canceled'; detail?: string; error?: unknown }>()
  const [failedPlanSnapshot, setFailedPlanSnapshot] = useState<typeof snapshot>()
  const handledPlan = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (failedPlanSnapshot && failedPlanSnapshot !== snapshot) {
      setFailedPlanSnapshot(undefined)
      setPlanFailure(undefined)
    }
  }, [failedPlanSnapshot, snapshot])
  useEffect(() => {
    if (!plan.id || handledPlan.current === plan.id) return
    const job = plan.status.data
    if (job?.id === plan.id && job.state === 'succeeded') {
      handledPlan.current = job.id
      accept(snapshot)
      setPlanFailure(undefined)
      setFailedPlanSnapshot(undefined)
      plan.forget()
      void Promise.resolve(onReopen?.(key)).catch(error => setPlanFailure({ error }))
      return
    }
    if (job?.id === plan.id && (job.state === 'failed' || job.state === 'canceled')) {
      handledPlan.current = job.id
      setPlanFailure({ state: job.state, detail: job.lastError })
      setFailedPlanSnapshot(snapshot)
      plan.forget()
      return
    }
    if (plan.status.error instanceof RecordRequestError && [403, 404].includes(plan.status.error.status)) {
      handledPlan.current = plan.id
      setPlanFailure({ error: plan.status.error })
      setFailedPlanSnapshot(snapshot)
      plan.forget()
    }
  }, [key, onReopen, plan.forget, plan.id, plan.status.data, plan.status.error, snapshot])
  useEffect(() => { onDirty(dirty && !plan.id) }, [dirty, onDirty, plan.id])
  const existing = existingFieldKeys(draft, item)
  if (!item) existing.add(firstTitle.key)
  for (const name of existingPeers) existing.add(name)
  const allowed = new Set(data.fieldTypes.filter(type => type.instanceOpen).map(type => type.key))
  const fieldTypes = creationTypes(data.fieldTypes, tab === 'relations')
  const targets = !item && objectKey.safeParse(key).success ? [...data.relationTargets, key] : data.relationTargets
  const conditions = conditionChoices(draft, fields, item, locale)
  const keyIssue = !objectKey.safeParse(key).success ? 'invalidObject' :
    !item && data.deletedKeys?.includes(key) ? 'deletedKey' :
    !item && data.objects.some(obj => obj.key === key) ? 'duplicate' : undefined
  const problems = fields.map(field => fieldProblem(field, fields, existing, conditions))
  const title = !item ? { ...newField(), key: firstTitle.key, label: titleName(firstTitle, locale), required: true } : undefined
  const titleIssue = title && fieldProblem(title, fields, existingFieldKeys({ settings }), conditions)
  const drafts = title && !titleIssue ? [title, ...fields] : fields
  const storage = useWorkspaceStorage()
  const [confirmed, setConfirmed] = useState(false)
  useEffect(() => { if (dirty) setConfirmed(false) }, [dirty])
  async function saved(object: string) {
    if (!item) storage.write('settings.object.' + object, tab)
    await (onAutosaved ?? onPublished)(object)
    if (item && isCurrent()) setConfirmed(true)
  }
  const tablesPublication = useTablePublication(key, csrfToken, canEditLayouts, placements, locale, object => {
    accept(attempted.current)
    return saved(object)
  })
  const publish = usePublication(key, csrfToken, (object, nextRevision) => {
    revision.current = nextRevision
    remember(lastWrite.current)
    if (placements.size && isCurrent()) return tablesPublication.mutate(nextRevision)
    accept(attempted.current)
    if (isCurrent()) return saved(object)
  })
  const submitted = publish.variables
  const migration = publish.error instanceof RecordRequestError && publish.error.status === 400 &&
    publish.error.code === 'invalid_metadata_change' && retype.safeParse(publish.error.issues[0]).data
  const approved = submitted?.retypes ?? []
  const [dismissed, dismiss] = useState<unknown>()
  const confirm = dismissed !== publish.error && migration && migration.object === key && submitted?.objects[key]?.fields?.[migration.field] &&
    !approved.some(item => item.field === migration.field)
  const busy = publish.isPending || plan.start.isPending || tablesPublication.isPending || !!plan.id
  const conflict = publish.error instanceof RecordRequestError && publish.error.status === 409
  const canRetry = publish.isError && (dismissed === publish.error || !(publish.error instanceof RecordRequestError) || publish.error.status >= 500)
  const [prepare, setPrepare] = useState(false)
  // Enabling a contact link and choosing its targets form a single publication.
  const selectedContactTargets = settings.contactTargets ?? setting(item, 'contactTargets')?.value
  const missingTargets = (settings.contactEnabled === true || settings.contactsEnabled === true) &&
    (!Array.isArray(selectedContactTargets) || !selectedContactTargets.length)
  const waiting = !missingTargets && !!item && dirty && !busy && !editingField && !dialogs && !paused && !plan.id && !graphProblem &&
    !(planFailure && failedPlanSnapshot === snapshot) &&
    !tablesPublication.isError && !conflict && !confirm
  const { attempted, isCurrent, sending } = useAutosave(snapshot, waiting, () => submit(!!background))
  const invalid = missingTargets || !!keyIssue || !!titleIssue || !name.trim() || problems.some(Boolean) || !!graphProblem
  const needsInput = !!queuedReview || invalid || !!editingField || dialogs > 0 || paused ||
    !!planFailure && failedPlanSnapshot === snapshot ||
    publish.isError && (!conflict || review) || tablesPublication.isError || plan.start.isError
  useSettingsDraft(false, !item && busy)
  usePageAutosave(!!item && !plan.id && (dirty || sending || busy), needsInput)
  useLayoutEffect(() => {
    if (!item || busy || sending || dialogs || dirty || incoming.revision === data.revision) return
    revision.current = incoming.revision
    setBase({ data: incoming, source: definition, item: current })
    setDraft(definition)
    setName(undefined)
    setFields([])
    setTables(new Map())
    setRelationEdits(new Map())
    setChanges({})
    accept(undefined)
    remember(undefined)
  }, [item, busy, sending, dialogs, dirty, incoming, data, definition, current])
  const planError = plan.start.error
  const code = planError instanceof RecordRequestError && planError.issues[0]?.code

  if (tablesPublication.isError) {
    const { error, variables: revision } = tablesPublication
    const retry = !(error instanceof RecordRequestError && error.status < 500)
    return <div className="grid gap-3">
      <Alert dark={dark} tone="error" title={b(definitionDirty ? 'metadataSavedTablesFailed' : 'cardTablesFailed')} description={problem(error)} />
      <TableReview dark={dark} changes={placements} />
      <div className="flex justify-end gap-2">
        <ButtonControl label={b('openPublished')} appearance={action} onClick={() => onReopen?.(key)} />
        {retry && <ButtonControl label={t('retry')} appearance={primary} onClick={() => tablesPublication.mutate(revision)} />}
      </div>
    </div>
  }
  const relations = tab === 'relations'
  const pattern = query.trim().toLocaleLowerCase(locale)
  const pendingFields = fields.map((field, index) => ({ field, index }))
    .filter(({ field }) => !archived && !primaryCardFields.some(({ key }) => field.automaticName === key) &&
      relationType(field.type) === relations && [field.key, field.label].some(value => value.toLocaleLowerCase(locale).includes(pattern)))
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
  function renameObject(next: string) {
    setKey(next)
    // While typing, the key can temporarily equal a real target. Keep that target
    // separate from references to the new object until the keys differ again.
    if (data.objects.some(item => item.key === next)) return
    const previous = lastDistinctKey.current
    lastDistinctKey.current = next
    if (!relationEdits.size) return
    setFields(fields.map(field => {
      if (!relationType(field.type)) return field
      if (field.type.startsWith('parent')) return { ...field, targets: field.targets.map(target => target === previous ? next : target) }
      return field.target === previous ? { ...field, target: next } : field
    }))
    const edits = new Map(relationEdits)
    for (const [name, edit] of edits) {
      const peer = edit.peer
      if (peer) edits.set(name, { ...edit, peer: { ...peer, object: peer.object === previous ? next : peer.object,
        value: { ...peer.value, target: next } } })
    }
    setRelationEdits(edits)
  }
  function replacePending(index: number, field?: DraftField, relation?: RelationEdit) {
    const prior = fields[index]
    const next = fields.slice()
    if (field) next[index] = field
    else next.splice(index, 1)
    setFields(next)
    if (relation || prior && relationEdits.has(prior.key)) {
      const edits = new Map(relationEdits)
      if (prior) edits.delete(prior.key)
      if (field && relation) edits.set(field.key, relation)
      setRelationEdits(edits)
    }
    const peer = relation?.peer
    let updated = draft
    if (item && peer?.object === key && peer.published) {
      updated = updateSide(draft, item, peer.published, peer.value, locale)
      const changes = new Map(tables)
      if (peer.value.cardTable) changes.set(peer.value.key, peer.value.cardTable)
      else changes.delete(peer.value.key)
      setTables(changes)
      setDraft(updated)
    }
    if (!prior || prior.key === field?.key) return
    const bindings = { ...updated.settings }
    for (const binding of ['priorityField', 'kanbanField', 'kanbanTotalField', 'titleField']) {
      if (bindings[binding] !== prior.key) continue
      if (field) bindings[binding] = field.key
      else {
        delete bindings[binding]
        if (binding === 'priorityField') bindings.priorityEnabled = false
        if (binding === 'kanbanField') delete bindings.kanbanCreateInOptions
        if (binding === 'kanbanTotalField') delete bindings.kanbanTotalOperation
      }
    }
    setDraft({ ...updated, settings: bindings })
  }
  function applyRelation(value: DraftField, edit: RelationEdit) {
    if (!item) return
    const field = item.fields?.find(f => f.key === value.key)
    if (!field) return
    let next = updateSide(draft, item, field, value, locale)
    const changes = new Map(tables)
    function place(field: DraftField) {
      if (field.cardTable) changes.set(field.key, field.cardTable)
      else changes.delete(field.key)
    }
    place(value)
    const edits = new Map(relationEdits)
    const peer = edit.peer
    if (peer && peer.object === key && peer.published) {
      // Both rows of a published self relation edit this same draft.
      next = updateSide(next, item, peer.published, peer.value, locale)
      place(peer.value)
    } else if (peer) edits.set(value.key, edit)
    else edits.delete(value.key)
    setRelationEdits(edits)
    setTables(changes)
    setDraft(next)
  }
  const background = prepare && item && definitionDirty && !peerDirty && !placements.size && !Object.keys(changes).length &&
    !problems.some(Boolean)
  function publication(): Publication {
    const doc = definitionWithPipeline()
    if (!item) doc.settings.calendarEnabled ??= false
    if (!item || setting(item, 'translations')?.editable) applyFieldCaptions(doc, fields, locale, title, canLocalize)
    normalizeViewBindings(doc)
    if (item && (name === caption(item) || captionTarget(item, locale, 'label') === 'translation')) {
      if (settings.label === undefined) delete doc.settings.label
      else doc.settings.label = settings.label
      if (name !== caption(item)) doc.settings = withTranslation(doc.settings, locale, 'label', name.trim())
    }
    if (doc.settings?.tasksEnabled === false && doc.settings.bookingEnabled === true) doc.settings.bookingEnabled = false
    const used = new Set(Object.values(doc.fields ?? {}).map(field => objectValue(field.settings?.optionSource).catalogId))
    const catalogOptions = Object.fromEntries(Object.entries(changes).filter(([id]) => used.has(id)))
    return { revision: revision.current, objects: relationDocuments(key, doc, relationEdits, data, locale),
      ...(Object.keys(catalogOptions).length > 0 && { catalogOptions }) }
  }
  function baseline(proposal: Publication): Publication {
    const objects = { [key]: source }
    for (const { peer } of relationEdits.values()) {
      if (peer && peer.object !== key && proposal.objects[peer.object]) objects[peer.object] = peer.source
    }
    const options = Object.keys(proposal.catalogOptions ?? {}).map(id => [id, data.optionCatalogs[id].options])
    // The user still sees the draft that preceded the last rebase. Compare
    // it directly with the newest server document, including on another 409.
    return { revision: proposal.revision, objects: { ...objects, ...published?.draft.objects },
      ...options.length && { catalogOptions: { ...Object.fromEntries(options), ...published?.draft.catalogOptions } } }
  }
  function pending(local: Publication) {
    // While a refresh is in flight the form may still show the pre-merge
    // draft. Carry forward independent changes from the accepted write.
    if (!published || published.draft === published.body) return { value: local, conflicts: [] }
    // Only the user-editable values participate in the comparison. The
    // accepted revision already supersedes both versions of the last write.
    const { revision } = local
    return mergeSettings({ ...published.draft, revision }, local, { ...published.body, revision })
  }
  function compare() {
    const local = publication()
    const previous = rebase?.snapshot === snapshot ? rebase : undefined
    return <BuilderConflict dark={dark} csrfToken={csrfToken} base={previous?.base ?? baseline(local)} proposal={previous?.proposal ?? local}
      onReview={setReview} reload={reload} retry={(body, base) => {
        attempted.current = snapshot
        lastWrite.current = { draft: local, body, snapshot }
        setRebase({ snapshot, base, proposal: body })
        publish.mutate(body)
      }} />
  }
  function submit(inBackground = false, reviewed?: Publication) {
    check(true)
    if (busy || invalid) return
    attempted.current = snapshot
    if (!definitionDirty && placements.size) return tablesPublication.mutateAsync(revision.current)
    const local = publication()
    const { value, conflicts } = pending(local)
    const body = reviewed ?? value
    if (conflicts.length && !reviewed) {
      setQueuedReview({ snapshot, conflicts })
      return
    }
    setQueuedReview(undefined)
    lastWrite.current = { draft: local, body, snapshot }
    setRebase(undefined)
    if (inBackground && preparationAvailable(source, body.objects[key])) {
      setPlanFailure(undefined)
      setFailedPlanSnapshot(undefined)
      setPrepare(false)
      publish.reset()
      return plan.start.mutateAsync(body)
    } else {
      plan.start.reset()
      return item ? publish.mutateAsync(body) : publish.mutate(body)
    }
  }
  function prepareInBackground() {
    setPlanFailure(undefined)
    setFailedPlanSnapshot(undefined)
    setPrepare(true)
  }
  const relationProps = { dark, csrfToken, admin, object: key, name, draft, drafts, data: { ...data, optionCatalogs: catalogs },
    targets, edits: relationEdits, tables: canEditLayouts ? tables : undefined }
  // Choose background preparation before applying an index.
  // It belongs to this editor session and never enters the object definition.
  const indexBackgroundControl = item && <div className="flex w-fit max-w-full items-center gap-1">
    <Toggle dark={dark} label={b('planStart')} checked={prepare} change={value => {
      if (value) prepareInBackground()
      else setPrepare(false)
    }} />
    {prepare && <FieldHelp description={b('planHint')} focusable />}
  </div>
  // The synchronous receipt includes the rebuild. Keep the object locked
  // through the catalog refresh, including retries and approved migrations.
  const recalculating = publish.isPending && !!submitted && calculationChanged(source, submitted.objects[key])
  const typing = item && publish.isPending && !approved.length && !recalculating
  const content = <fieldset disabled={busy && !typing} inert={recalculating} aria-busy={recalculating || undefined}
    className="@container grid min-w-0 gap-4">
    {confirmed && !dirty && !busy && !sending && <SaveFeedback dark={dark} tone="success" title={b('saved')} />}
    {graphProblem && tab !== 'pipelineTab' && <Alert dark={dark} tone="warning"
      title={b('pipelineTab') + ' · ' + graphProblem.key} description={componentI18n(locale, 'pipelines')._(graphProblem.issue)} />}
    {item && tab === 'indexes' && <>
      {indexBackgroundControl}
      <BuilderIndexes dark={dark} item={item} draft={draft} update={setDraft} />
    </>}
    {tab === 'pipelineTab' && <PipelineSettings dark={dark} object={key} csrfToken={csrfToken}
      allowNewField={(!item || item.addFields) && allowed.has('enum')} catalogs={catalogs}
      definition={definitionWithPipeline()} onChange={changePipeline} />}
    {tab === 'settings' && <BuilderSettings dark={dark} csrfToken={csrfToken} admin={admin} item={item} draft={draft} fields={fields} catalogs={catalogs}
      contactObjects={data.objects.filter(target => data.relationTargets.includes(target.key) && setting(target, 'objectType')?.value === 'contact')}
      submittedFields={publish.isPending ? fields.filter(field => submitted?.objects[key]?.fields?.[field.key]) : accepted?.fields}
      firstTitle={firstTitle} titleIssue={titleIssue} setTitle={setTitle}
      allowed={allowed} object={key} name={name} checked={checked} keyIssue={keyIssue}
      setKey={renameObject} setName={setName} update={setDraft} addFields={setFields} />}
    {(tab === 'fields' || relations) && <>
      {!archived && (!item || (relations ? item.addRelations : item.addFields)) && fieldTypes.length > 0 && <div className="flex justify-end">
        <ButtonControl appearance={primary} leading={<IconPlus />} label={b(relations ? 'addRelation' : 'add')}
          onClick={() => edit({ index: fields.length, initial: { ...newField(), type: fieldTypes[0] } })} />
      </div>}
      {item && <PublishedFields query={query} archived={archived}
        maxHops={data.maxHops} fieldTypes={data.fieldTypes} catalogs={catalogs} dark={dark} csrfToken={csrfToken} item={item}
        access={admin && current ? { item: current, revision: incoming.revision, onPublished } : undefined}
        paired={paired} renderRelation={relations ? (published, close) => <BuilderRelationDialog {...relationProps}
          published={published} close={close} apply={applyRelation} /> : undefined}
        objects={data.objects} draft={draft} drafts={fields} update={setDraft} editCatalog={editCatalog} />}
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
              appearance={{ ...action, variant: 'ghost', tone: 'danger' }} onClick={() => replacePending(index)} />}
        </div>}
      </RecordList>}
      {editingField && relations && <BuilderRelationDialog {...relationProps} initial={fields[editingField.index]}
        apply={(field, relation) => replacePending(editingField.index, field, relation)} close={() => edit(undefined)} />}
      {editingField && !relations && <FieldEditor dark={dark} csrfToken={csrfToken} initial={editingField.initial} types={fieldTypes}
        title={b(editingField.index < fields.length ? 'editField' : 'add')}
        object={key} objects={data.objects} maxHops={data.maxHops} fieldTypes={data.fieldTypes} drafts={drafts}
        local={[...Object.keys(draft.fields ?? {}), ...drafts.map(f => f.key)]}
        catalogs={catalogs} problem={field => fieldProblem(field,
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
    {queuedReview?.snapshot === snapshot ? <BuilderReview dark={dark} conflicts={queuedReview.conflicts} value={pending(publication()).value}
      reload={reload} retry={body => submit(!!background, body)?.catch(() => {})} /> :
      confirm && migration && submitted ? <MessageDialog open dark={dark} tone="warning" size="md" title={b('confirmType')}
      description={key + '.' + migration.field + ' · ' + migration.params.from + ' → ' + migration.params.to + '. ' + b('typeWarning')}
      cancelLabel={t('cancel')} onClose={() => dismiss(publish.error)}
      confirm={{ label: b('confirmPublish'), onClick: () => {
        // A failure pauses all queued input. This approval resends only the
        // rejected publication, so newer edits still need their own write.
        attempted.current = lastWrite.current?.snapshot
        publish.mutate({ ...submitted, retypes: [...approved, { object: key, field: migration.field, ...migration.params }] })
      } }} /> :
      conflict && item && !editingField && !dialogs && name.trim() && !problems.some(Boolean) ? compare() :
      publish.isError && <Failure error={publish.error} dark={dark} reload={reload} autosave={!!item}
        retry={item && canRetry ? () => submit()?.catch(() => {}) : undefined} />}
    {planError && (code === 'schema_plan_limit' || code === 'schema_plan_unsupported' ?
      <Alert dark={dark} tone="error" title={b(code)} /> : <Failure error={planError} dark={dark} reload={reload} />)}
    {planError && <div className="flex justify-end">
      <ButtonControl label={b('planForeground')} appearance={action} disabled={busy} onClick={() => submit()?.catch(() => {})} />
    </div>}
    {!item && <div className="flex justify-end">
      <ButtonControl label={b('save')} leading={<IconCheck />} appearance={primary} onClick={() => submit()} disabled={busy || !!graphProblem} />
    </div>}
  </fieldset>
  if (item) return <ModalActivity.Provider value={register}>
    <div className="grid gap-3">
      {recalculating && <ShellLoading foreground>{t('loading')}</ShellLoading>}
      {plan.id && <Alert dark={dark} tone="info" title={b('planPending')} />}
      {plan.id && plan.status.error && <Failure error={plan.status.error} dark={dark} persistent
        reload={() => { void plan.status.refetch() }} />}
      {planFailure?.error ? <Failure error={planFailure.error} dark={dark} persistent reload={reload} /> :
        planFailure && <Alert dark={dark} tone={planFailure.state === 'canceled' ? 'warning' : 'error'}
          title={planFailure.state === 'canceled' ? b('planCanceled') : b('planFailure')}
          description={planFailure.detail} dismiss={false} />}
      {content}
    </div>
  </ModalActivity.Provider>
  return <Tabs.Root value={newTab} onValueChange={setNewTab} className="@container grid min-w-0 grid-cols-1 gap-4">
    <ViewTabList label={t('builder')} dark={dark} variant="subtle-pill" reveal={tab}>
      {['settings', 'fields', 'relations', ...(allowed.has('enum') ? ['pipelineTab'] : [])].map(id =>
        <ViewTab key={id} value={id} name={b(id)} active={tab === id} />)}
    </ViewTabList>
    <Tabs.Panel value={tab}>{content}</Tabs.Panel>
  </Tabs.Root>
}
