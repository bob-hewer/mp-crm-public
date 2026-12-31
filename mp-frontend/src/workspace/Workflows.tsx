import { withdrawPublication } from './withdraw-publication'
import { PublicationTabs } from './PublicationTabs'
import { Tabs } from '@base-ui/react/tabs'
import { DragDropProvider, PointerSensor, useDraggable } from '@dnd-kit/react'
import { IconArrowLeft, IconCopy, IconHistory, IconPlayerPlay, IconPlus, IconRefresh, IconTrash } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient, type UseInfiniteQueryResult } from '@tanstack/react-query'
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router'
import { z } from 'zod'
import { SettingsTabs } from './SettingsTabs'
import { workflowTab, type SettingsItem } from './settings-navigation'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { SwitchControl } from '../ui/ValueControls'
import { Alert, MessageDialog, SaveFeedback } from '../ui/feedback/Feedback'
import { Hint } from '../ui/Hint'
import { FieldSet } from '../ui/field-presentation'
import { WorkflowActionEditor } from './WorkflowActionEditor'
import { RecordTable, type RecordColumns } from '../ui/records/RecordTable'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { LocalSearch } from '../ui/shell/ShellSearch'
import { searchLabels } from '../ui/shell/search-data'
import { useLocalSearch } from './local-search'
import { useAfterAutosave, useSettingsDraft } from './AutosaveNavigation'
import { runSchema, useDirectAction, usePublishedActions, WorkflowDialog, workflowNodeTitle, type PublishedAction } from './Actions'
import { Choice } from './BuilderFields'
import { WorkflowTriggerSettings } from './WorkflowTriggerSettings'
import { describeStep, Entry, useWorkflowCatalog, useWorkflowLabels, workflowObjectLabel } from './WorkflowFields'
import { WorkflowIntegrations } from './WorkflowIntegration'
import { WorkflowHistory } from './WorkflowHistory'
import { WorkflowBlockIcon } from './WorkflowBlock'
import { WorkflowNode } from './WorkflowNode'
import { spliceStep } from './workflow-splice'
import { workflowInputs, workflowIssueLabel } from './workflow-labels'
import { draftFromTemplate, missingIntegrations } from './workflow-template'
import { serviceFieldsQuery, stepSchema } from './WorkflowServiceFields'
import { quiet, schemaQuery, type Screen, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import {
  addNode, branching, branchPort, innerGraph, isInner, canConnect, catalog, changeGraph, draftSchema, graphProblem, moveSteps, newDraft, newProcessKey, nextStepKey,
  removeNode, saveDefinition, stepGroups, stepLocations, targets, triggerId, triggerKind, workflowKey,
  type Block, type Branch, type Definition, type Draft, type Point,
} from './workflow-model'

type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  navigation: SettingsItem
  admin: boolean; items: CatalogItem[]; workflowKey?: string; actionsOnly?: boolean
  canRead?: boolean; canCreate?: boolean; canUpdate?: boolean
  canEditOutgoing?: boolean; canReadGraph?: boolean; canPublish?: boolean; canWebhook?: boolean; canAddAction?: boolean; canEditAction?: boolean
}
// Publication can disconnect the live trigger even if it has already been removed from the draft.
function canPublishWorkflow(props: Props, webhook?: boolean, subscribed?: boolean) {
  return props.admin || !!(!props.actionsOnly && props.canRead && props.canUpdate && props.canPublish &&
    (!webhook || props.canWebhook) && (!subscribed || props.canEditAction))
}

function readsGraph(props: Props) {
  return props.admin || !!(props.actionsOnly ? props.canReadGraph : props.canRead)
}

function canCopyWorkflow(props: Props, source: Pick<Definition, 'placements' | 'object' | 'actionKey'>) {
  return props.admin || !!(props.canRead && props.canCreate && (!source.actionKey || props.canEditAction) &&
    (!source.placements?.length ||
      props.canAddAction && props.items.some(item => item.object === source.object && item.actions.includes('read'))))
}

const Canvas = lazy(async () => ({ default: (await import('./WorkflowCanvas')).WorkflowCanvas }))
const workflows = '/crm/workflows'
const endpoint = 'admin/workflows'

export function WorkflowActions(props: Omit<Props, 'workflowKey' | 'actionsOnly'>) {
  const [params] = useSearchParams()
  return <Workflows {...props} actionsOnly workflowKey={params.get('edit') || undefined} />
}

export function Workflows(props: Props) {
  const { dark, actionsOnly, workflowKey: key } = props
  const location = useLocation()
  const root = actionsOnly ? location.pathname : workflows
  const navigate = useNavigate()
  const [actionSaved, notify] = useState(false)
  // SettingsDialog has already obtained consent to discard, or the server
  // accepted the action. Only a pending account write can still delay closing.
  const afterSave = useAfterAutosave(proceed => proceed())
  function closeAction(result = false) {
    function finish() {
      notify(result)
      void navigate(root, { replace: true })
    }
    if (afterSave) afterSave(finish)
    else finish()
  }
  const { i18n, t, w, problem, action } = useWorkflowLabels(dark)
  const [params] = useSearchParams()
  const readable = props.admin || !!props.canRead
  const creatable = props.admin || !!props.canCreate
  const create = creatable && !key && params.has('new')
  const template = create && !actionsOnly ? params.get('template') : null
  const sourceKey = template ?? key
  const pipeline = !actionsOnly && props.items.find(item => item.object === params.get('pipelineObject'))
  const names = useWorkflowCatalog(create && !template && !actionsOnly && readable, readsGraph(props))
  const highest = Math.max(0, ...names.data?.pages.flatMap(page =>
    page.items.map(item => Number(/^Untitled-(\d{1,9})$/.exec(item.label)?.[1] ?? 0))) ?? [])
  const subject = useSubject()
  const draft = useQuery({
    ...quiet, queryKey: ['crm', template ? 'workflowTemplate' : 'workflow', subject, sourceKey, readsGraph(props)],
    enabled: !actionsOnly && readable && !!sourceKey, staleTime: Infinity,
    queryFn: async ({ signal }) => {
      const draft = draftSchema.parse(await request(endpoint + '/' + workflowKey.parse(sourceKey), { method: 'GET' }, signal))
      if (!template) return draft
      const label = i18n._('workflows.templateName', { name: draft.definition.label || w('noLabel') })
      return draftFromTemplate(draft.definition, label)
    },
  })
  const showList = actionsOnly ? readable || creatable : !create && !key
  useEffect(() => {
    if (create || key) notify(false)
  }, [create, key])
  function editor() {
    if (!readable && (sourceKey || actionsOnly && !creatable)) return <Alert tone="error" dark={dark} title={t('denied')} />
    if (!key && !create) return actionSaved && <SaveFeedback dark={dark} tone="success" title={w('actionSaved')} />
    if (actionsOnly) return <WorkflowActionEditor key={key || 'new-action'} dark={dark} csrfToken={props.csrfToken} items={props.items}
      initial={key}
      canEditOutgoing={props.admin || !!props.canEditOutgoing} writable={props.admin || !!(key ? props.canUpdate : props.canCreate)} canReadGraph={readsGraph(props)}
      close={() => closeAction()} saved={() => closeAction(true)} />
    if (create && !template && readable && names.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
    if (sourceKey && (draft.isError || !draft.data)) {
      const status = draft.isError ? <Alert tone="error" dark={dark} title={problem(draft.error)} />
        : <ShellLoading>{t('loading')}</ShellLoading>
      const retry = draft.isError && <ButtonControl label={t('retry')} appearance={action} onClick={() => void draft.refetch()} />
      return <div className="flex flex-wrap items-center gap-2">
        {draft.isError && <Link className="crm-link" to={root}>{w('title')}</Link>}
        {status}
        {retry}
      </div>
    }
    const source = sourceKey && draft.data ? draft.data : newDraft(
      pipeline ? pipeline.object : props.items.find(item => item.navigation)?.object || props.items[0]?.object || '',
      !!pipeline, 'Untitled-' + String(highest + 1).padStart(2, '0'),
      props.admin || !!props.canEditAction,
    )
    if (template && !canCopyWorkflow(props, source.definition)) return <Alert tone="error" dark={dark} title={t('denied')} />
    return <Editor key={template ? 'template:' + template : key ? 'edit:' + key + ':' + readsGraph(props) : pipeline ? pipeline.object : 'create'}
      {...props} source={source} template={template} />
  }
  return <FieldSet usage="admin" locale={i18n.locale}><DragDropProvider>
    <section className={showList ? '@container flex min-h-0 min-w-0 flex-1 flex-col overflow-auto' : '@container shell-page'}
      aria-label={w(actionsOnly ? 'actionSettings' : 'title')}>
      {showList && <Library {...props} />}
      {editor()}
    </section>
  </DragDropProvider></FieldSet>
}

function WorkflowTabs({ dark, navigation, current, controls, children }: Pick<Props, 'dark' | 'navigation'> & {
  current: string; controls?: ReactNode; children: ReactNode
}) {
  const navigate = useNavigate()
  return <SettingsTabs current={current} section={navigation} dark={dark} go={path => void navigate('/crm' + path)}
    endActions={controls}>
    <div className="min-h-0 flex-1 overflow-auto shell-inset shell-inset-top">
      <div className="grid min-w-0 gap-3">{children}</div>
    </div>
  </SettingsTabs>
}

function Library(props: Props) {
  const { dark, actionsOnly, navigation } = props
  const [params] = useSearchParams()
  const requested = workflowTab.safeParse(params.get('tab')).data
  const first = navigation.tabs[0]
  if (!actionsOnly && first && (requested ? !navigation.tabs.some(tab => tab.id === requested) : first.id === 'workflow-actions')) {
    return <Navigate replace to={'/crm' + first.path} />
  }
  const tab = actionsOnly ? 'workflow-actions' : requested ?? (first?.id === 'workflows' ? 'workflows' : 'history')
  if (tab === 'pending') return <PendingSteps dark={dark} navigation={navigation} />
  if (tab === 'history') return <WorkflowTabs dark={dark} navigation={navigation} current={tab}>
    <WorkflowHistory dark={dark} csrfToken={props.csrfToken} canReadCatalog={readsGraph(props)} />
  </WorkflowTabs>
  return <List {...props} tab={tab} />
}

// Local searches include pages that have not yet been opened, also after a return to this tab.
function useSearchPages(enabled: boolean, list: Pick<UseInfiniteQueryResult, 'hasNextPage' | 'isFetching' | 'isError' | 'fetchNextPage'>) {
  const { hasNextPage, isFetching, isError, fetchNextPage } = list
  useEffect(() => {
    if (enabled && hasNextPage && !isFetching && !isError) void fetchNextPage()
  }, [enabled, hasNextPage, isFetching, isError, fetchNextPage])
}

const pendingPage = z.object({
  items: runSchema.pick({ id: true, process: true, node: true, nodeLabel: true }).extend({
    version: z.int().positive(), processLabel: z.string(), nodeKind: z.string(), assigneeLabel: z.string().optional(),
  }).array(),
  nextCursor: z.string().min(1).optional(),
})

function PendingSteps({ dark, navigation }: Pick<Props, 'dark' | 'navigation'>) {
  const { w, action, problem, t, i18n } = useWorkflowLabels(dark)
  const subject = useSubject()
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const [query, search] = useLocalSearch('workflow-pending')
  const term = query.trim().toLocaleLowerCase(locale)
  const list = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'workflowMonitor', subject],
    initialPageParam: '',
    queryFn: async ({ pageParam, signal }) => {
      const path = 'admin/workflow-assignments' + (pageParam ? '?cursor=' + encodeURIComponent(pageParam) : '')
      return pendingPage.parse(await request(path, { method: 'GET' }, signal))
    },
    getNextPageParam: page => page.nextCursor,
    refetchInterval: query => query.state.error ? false : 5_000,
    refetchIntervalInBackground: false,
  })
  useSearchPages(!!term, list)
  const rows = list.data?.pages.flatMap(page => page.items).map(item => ({
    id: item.id, process: item.processLabel + ' · ' + w('version') + ' ' + item.version,
    step: workflowNodeTitle(item, w), assignee: item.assigneeLabel || w('unavailableAssignee'),
  })).filter(row => !term || Object.values(row).some(value => value.toLocaleLowerCase(locale).includes(term))) ?? []
  const columns: RecordColumns<typeof rows[number]> = [
    { id: 'process', header: w('historyProcess'), cell: ({ row }) => row.original.process },
    { id: 'step', header: w('historyStep'), cell: ({ row }) => row.original.step },
    { id: 'assignee', header: w('assignee'), cell: ({ row }) => row.original.assignee },
    { id: 'run', header: w('historyRunId'), cell: ({ row }) => <span className="text-muted break-all">{row.original.id}</span> },
  ]
  const controls = <>
    <LocalSearch dark={dark} locale={locale} value={query} onSearch={search} />
    <ButtonControl appearance={action} label={t('reload')} iconOnly leading={<IconRefresh />}
      disabled={list.isFetching} onClick={() => void list.refetch()} />
  </>
  const empty = term ? list.hasNextPage ? t('loading') : searchLabels(locale)('empty') : w('noPending')
  return <WorkflowTabs dark={dark} navigation={navigation} current="pending" controls={controls}>
    {list.isError ? <Alert dark={dark} tone="error" title={problem(list.error)} /> :
      list.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
        <div className="overflow-auto rounded-lg border border-divider">
          <RecordTable label={w('pending')} emptyLabel={empty} data={rows}
            rowId={row => row.id} columns={columns} lineCount={2} />
        </div>}
    {list.hasNextPage && !term && !list.isError && <ButtonControl label={w('more')} appearance={action} disabled={list.isFetching}
      onClick={() => void list.fetchNextPage()} />}
  </WorkflowTabs>
}

function withdrawWorkflow(base: Pick<Draft, 'revision' | 'published' | 'workingVersion'>, path: string, write: () => Promise<Draft>) {
  return withdrawPublication(base, write,
    async () => draftSchema.parse(await request(path, { method: 'GET' })),
    next => !next.published && (!next.previousVersion || next.previousVersion === base.published))
}

type Activity = 'publish' | 'resume' | 'deactivate'
type Publication = Pick<Draft, 'revision' | 'published' | 'previousVersion'>
const publicationColors = {
  validationFailed: 'bg-red-500', publicationCurrent: 'bg-green-500', publicationPending: 'bg-yellow-400',
}

function activity(row: Publication): Activity {
  return row.published ? 'deactivate' : row.previousVersion ? 'resume' : 'publish'
}

function publicationRequest(row: Publication, operation: Activity) {
  return { revision: row.revision, published: row.published, active: operation !== 'deactivate',
    ...(operation === 'resume' ? { resumeVersion: row.previousVersion } : {}) }
}

function List(props: Props & { tab: string }) {
  const { dark, csrfToken, actionsOnly, items, admin, canRead, canCreate } = props
  const { w, t, action, problem, primary, i18n } = useWorkflowLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const [query, search] = useLocalSearch(props.tab)
  const term = query.trim().toLocaleLowerCase(locale)
  const navigate = useNavigate()
  const client = useQueryClient()
  const [history, show] = useState<string>()
  const subject = useSubject()
  type Row = z.infer<typeof catalog>['items'][number]
  type Change = { row: Row; operation: Activity | 'delete' }
  const [pending, confirm] = useState<Change>()
  const readable = admin || canRead === true
  const list = useWorkflowCatalog(readable, readsGraph(props), actionsOnly)
  useSearchPages(readable && !!term, list)
  const { hasNextPage, isError, fetchNextPage } = list
  const change = useMutation({
    ...quiet,
    mutationFn: async ({ row, operation }: Change) => {
      if (operation === 'delete') {
        await request(endpoint + '/' + row.key, {
          method: 'DELETE', csrfToken, body: { revision: row.revision, published: row.published },
        })
        return
      }
      const path = endpoint + '/' + row.key
      const write = async () => draftSchema.parse(await request(path + '/publish', {
        method: 'POST', csrfToken, body: publicationRequest(row, operation),
      }))
      if (operation === 'deactivate') await withdrawWorkflow(row, path, write)
      else await write()
    },
    onSuccess: async (_, { row }) => {
      void client.invalidateQueries({ queryKey: ['crm', 'actions'] })
      void client.invalidateQueries({ queryKey: ['crm', 'schema'] })
      client.removeQueries({ queryKey: ['crm', 'workflow', subject, row.key], type: 'inactive' })
      await client.invalidateQueries({ queryKey: ['crm', 'workflows', subject] })
    },
  })
  const issue = change.error instanceof RecordRequestError && change.error.workflowIssue
  const inUse = change.error instanceof RecordRequestError && change.error.code === 'record_in_use'
  const busy = change.isPending || list.isFetching
  const title = (row: Row) => row.label || w('noLabel')
  const object = (row: Row) => row.scope === 'global' ? '' : workflowObjectLabel(items, row.object, w)
  const status = (row: Row) => {
    if (actionsOnly) return w(row.published ? 'published' : 'inactive')
    return row.published ? w('published') + ' · ' + (row.activeVersion ?? row.published) : w(row.previousVersion ? 'inactive' : 'draft')
  }
  const path = (row: Row) => actionsOnly ? '?edit=' + row.key : workflows + '/' + row.key
  // A failed refetch can retain the previous page after a grant was revoked.
  const denied = list.error instanceof RecordRequestError && [401, 403].includes(list.error.status)
  const rows = denied ? [] : list.data?.pages.flatMap(page => page.items).filter(row => !term ||
    [title(row), row.key, row.process ?? row.outgoingLabel ?? '', row.button?.label ?? '', object(row), actionsOnly && row.scope ? w(row.scope) : '', status(row)]
      .some(value => value.toLocaleLowerCase(locale).includes(term))) ?? []
  const columns: RecordColumns<Row>[number][] = [
    { id: 'name', header: w(actionsOnly ? 'actionName' : 'label'), cell: ({ row }) => title(row.original) },
    { id: 'object', header: w('object'), cell: ({ row }) => object(row.original) },
  ]
  if (actionsOnly) columns.push(
    { id: 'key', header: w('actionKey'), cell: ({ row }) => row.original.key },
    { id: 'scope', header: w('scope'), cell: ({ row }) => row.original.scope && w(row.original.scope) },
    { id: 'placements', header: w('actionPlacement'), cell: ({ row }) => row.original.placements?.map(w).join(' · ') },
    { id: 'buttonPlacement', header: w('buttonPlacement'), cell: ({ row }) => row.original.placements?.includes('button')
      ? w(row.original.button?.placement === 'menu' ? 'menuPlacement' : 'toolbarPlacement') : null },
    { id: 'position', header: w('position'), cell: ({ row }) => row.original.placements?.includes('button') ? row.original.button?.position ?? 0 : null },
  )
  else columns.push({ id: 'revision', header: w('revision'), cell: ({ row }) => row.original.revision })
  columns.push({ id: 'status', header: w('status'), cell: ({ row }) => status(row.original) })
  if (!actionsOnly && canPublishWorkflow(props)) columns.push(
    { id: 'activity', header: w('activity'), cell: ({ row: { original: row } }) => {
      const webhook = row.published ? row.publishedWebhook : row.previousVersion ? row.previousWebhook : row.webhook
      const subscribed = row.published ? row.publishedAction : row.previousVersion ? row.previousAction : !!row.actionKey
      if (!canPublishWorkflow(props, webhook, subscribed)) return null
      const operation = activity(row)
      return <SwitchControl hideLabel label={w(operation)} appearance={{ ...action, variant: 'none' }}
        checked={!!row.published} disabled={busy} onCheckedChange={() => operation === 'publish'
          ? confirm({ row, operation }) : change.mutate({ row, operation })} />
    } },
  )
  if (!actionsOnly) columns.push({ id: 'history', header: w('history'), cell: ({ row }) =>
    <div className="flex items-center justify-between gap-1">
      <ButtonControl label={w('history')} appearance={action} leading={<IconHistory />} onClick={() => show(row.original.key)} />
      {admin && <ButtonControl iconOnly label={w('deleteWorkflow') + ' · ' + (row.original.label || w('noLabel'))}
        appearance={{ ...action, tone: 'danger' }} leading={<IconTrash />} disabled={busy}
        onClick={() => confirm({ row: row.original, operation: 'delete' })} />}
    </div> })
  function templateMenu(row: Row) {
    if (!canCopyWorkflow(props, row)) return null
    const label = w('actions') + ' · ' + title(row)
    return <ActionMenu label={label} appearance={action} placement={{ side: 'right', align: 'start' }}
      trigger={<MoreButton aria-label={label} disabled={busy} />}
      items={[{ id: 'template', label: w('fromTemplate'), icon: <IconCopy />,
        onClick: () => void navigate('?new=1&template=' + row.key) }]} />
  }
  const controls = <>
    {readable && <LocalSearch dark={dark} locale={locale} value={query} onSearch={search} />}
    {readable && <ButtonControl appearance={action} label={t('reload')} iconOnly leading={<IconRefresh />}
      disabled={busy} onClick={() => { change.reset(); void list.refetch() }} />}
    {(admin || canCreate) && <ButtonControl appearance={primary} label={w(actionsOnly ? 'newAction' : 'new')} leading={<IconPlus />}
      onClick={() => void navigate('?new=1')} />}
  </>
  return <WorkflowTabs dark={dark} navigation={props.navigation} current={props.tab} controls={controls}>
    {list.isError && <Alert dark={dark} tone="error" title={problem(list.error)} />}
    {change.error && <Alert dark={dark} tone="error" title={inUse ? w('workflowInUse') : issue ? w('invalid') : problem(change.error)}
      description={issue ? change.variables?.row.label : undefined} />}
    {!readable ? actionsOnly && <p>{w('delegatedActionHelp')}</p> : list.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : rows.length ? <div className="overflow-auto rounded-lg border border-divider">
      <RecordTable label={w(actionsOnly ? 'actionSettings' : 'title')} emptyLabel={w('empty')} data={rows}
        rowActions={!actionsOnly && (admin || canCreate) ? { label: w('actions'), render: templateMenu } : undefined}
        rowId={row => row.key} columns={columns} lineCount={2} onRowOpen={row => void navigate(path(row))}
        renderCell={(row, column, value) => column === 'name' ? <Link to={path(row)} className="crm-link">{value}</Link> : value} />
    </div> : list.isSuccess && <p className="py-8 text-center text-muted">{term ? hasNextPage ? t('loading') : searchLabels(locale)('empty') :
      w(actionsOnly ? 'noActions' : 'empty')}</p>}
    {readable && !denied && hasNextPage && (!term || isError) && <ButtonControl label={w('more')} appearance={action} disabled={list.isFetching}
      onClick={() => void fetchNextPage()} />}
    {history && <WorkflowHistory process={history} processLabel={rows.find(item => item.key === history)?.label} dark={dark} csrfToken={csrfToken} close={() => show(undefined)} />}
    {pending && <MessageDialog open dark={dark} size="md" tone={pending.operation === 'delete' ? 'error' : 'warning'} onClose={() => confirm(undefined)}
      title={w(pending.operation === 'delete' ? 'confirmDeleteWorkflow' : pending.row.published ? 'confirmStop' :
        pending.row.previousVersion ? 'confirmResume' : 'confirmPublish')}
      description={(pending.row.label || w('noLabel')) + ' · ' + (pending.operation === 'delete' ? w('deletionEffect') :
        w('revision') + ' ' + (pending.row.previousVersion ?? pending.row.revision))}
      cancelLabel={t('cancel')} confirm={{ label: pending.operation === 'delete' ? w('deleteWorkflow') : t('confirm'),
        onClick: () => { change.mutate(pending); confirm(undefined) } }} />}
  </WorkflowTabs>
}

function editorTrigger(definition: Definition) {
  const source = triggerKind(definition)
  // A template can keep other launch methods while its incoming key is unset.
  if (definition.draftTrigger === 'webhook' && source !== 'subworkflow') return 'combined'
  return definition.draftTrigger ?? source
}

function unfinishedTrigger(definition: Definition, source: string) {
  if (source === 'combined') return definition.draftTrigger === 'webhook' && !definition.trigger?.webhookKey ? 'webhook' : undefined
  return triggerKind(definition) === source ? undefined : source
}

type EditorProps = Props & { source: Draft; template: string | null }
type Snapshot = { source: Draft; version: number }

function Editor(props: EditorProps) {
  const [copy, open] = useState<Snapshot>()
  return <GraphEditor key={copy?.version ?? 0} {...props} source={copy?.source ?? props.source} version={copy?.version} open={open} />
}

function GraphEditor(props: EditorProps & { version?: number; open: (copy?: Snapshot) => void }) {
  const { dark, csrfToken, items, workflowKey: initial, source, admin, canRead, canCreate, canUpdate } = props
  const writable = admin || !!(initial ? canUpdate : canCreate)
  const { w, t, problem, primary, action, i18n } = useWorkflowLabels(dark)
  const navigate = useNavigate()
  const client = useQueryClient()
  const subject = useSubject()
  const [generatedKey] = useState(() => initial || newProcessKey())
  const [customKey, setKey] = useState(initial || (props.template ? generatedKey : ''))
  const key = customKey || generatedKey
  const [base, saved] = useState(source)
  const [definition, set] = useState(source.definition)
  const editAction = admin || !!(base.revision && base.definition.placements?.length ? props.canEditAction : props.canAddAction)
  // An empty schedule, date or webhook has no wire representation yet.
  const [launchSource, selectSource] = useState(() => editorTrigger(source.definition))
  const [dialog, show] = useState<'history' | 'run' | 'stop' | 'reload' | 'deleteGroup'>()
  const [selected, select] = useState(props.template ? triggerId : definition.start || triggerId)
  const [branch, choose] = useState<Branch>('next')
  const [invalid, report] = useState<ReturnType<typeof graphProblem>>()
  const locations = stepLocations(definition)
  const objects = [...new Set([
    ...definition.trigger?.pipeline && definition.object ? [definition.object] : [],
    ...[...locations.values()].flatMap(({ step }) =>
      step.kind === 'read' && step.object && step.fields?.length ? [step.object] : []),
  ])]
  const sources = useQueries({ queries: objects.map(object => schemaQuery(subject, object, i18n.locale)) })
  const service = useQueries({ queries: objects.map(object => serviceFieldsQuery(subject, object)) })
  const schemas = new Map(objects.map((object, i) => [object, stepSchema(sources[i].data, service[i].data)]))
  const nodeKeys = [...locations.keys()]
  const atTrigger = selected === triggerId
  const current = locations.get(selected)
  const node = current?.step
  const scope = current?.graph ?? definition
  const local = { ...definition, ...scope }
  const dirty = !base.revision || base.definition !== definition
  const changed = base.definition !== definition || !base.revision && key !== generatedKey
  const validKey = key !== props.template && workflowKey.safeParse(key).success
  const incompleteTrigger = unfinishedTrigger(definition, launchSource)
  const missing = missingIntegrations(locations, incompleteTrigger === 'webhook')
  const canInsert = writable && nodeKeys.length < 64
  const edge = innerGraph(node, branch) ? branch : branch === 'else' && node && branching(node.kind) ? 'else' : 'next'
  const canFinish = isInner(edge) ? !innerGraph(node, edge)?.start : node ? node.kind !== 'end' && !node[edge] : !definition.start
  const path = endpoint + '/' + key
  const active = !!base.published
  const mayUnpublish = canPublishWorkflow(props, base.publishedWebhook, base.publishedAction)
  function remember(next: Draft, updateActions: boolean) {
    // Mutation responses omit the archive. Keep the known numbers when
    // replacing the cached draft, including a publication made in this editor.
    const versions = next.versions ?? base.versions
    if (!next.versions && (versions || next.activeVersion)) {
      next = { ...next, versions: next.activeVersion && !versions?.includes(next.activeVersion)
        ? [next.activeVersion, ...versions ?? []] : versions }
    }
    client.setQueryData(['crm', 'workflow', subject, key, readsGraph(props)], next)
    void client.invalidateQueries({ queryKey: ['crm', 'workflows'] })
    if (updateActions) {
      void client.invalidateQueries({ queryKey: ['crm', 'actions'] })
      void client.invalidateQueries({ queryKey: ['crm', 'schema'] })
    }
    saved(next)
  }
  async function publishRevision(draft: Draft, operation: 'deactivate' | 'publish') {
    return draftSchema.parse(await request(path + '/publish', {
      method: 'POST', body: { ...publicationRequest(draft, operation),
        ...props.version && { fromVersion: props.version, definition: saveDefinition(definition, incompleteTrigger) },
      }, csrfToken,
    }))
  }
  // Withdrawing is a separate revision. Editing can continue during this
  // request, so only advance the saved base and never replace the local graph.
  const withdrawing = useRef(false)
  const withdraw = useMutation({
    ...quiet,
    mutationFn: () => withdrawWorkflow(base, path, () => publishRevision(base, 'deactivate')),
    onSuccess: next => remember(next, true),
    onSettled: () => { withdrawing.current = false },
  })
  const execute = useMutation({
    ...quiet,
    mutationFn: async (operation: 'save' | 'publish' | 'deactivate' | 'reload') => {
      if (operation === 'reload') return draftSchema.parse(await request(path, { method: 'GET' }))
      if (operation === 'deactivate') return withdrawWorkflow(base, path, () => publishRevision(base, operation))
      let revision = base
      if (dirty && !props.version) {
        revision = draftSchema.parse(await request(path, {
          method: 'PUT', csrfToken, body: {
            revision: base.revision, published: base.revision ? base.published : undefined,
            definition: saveDefinition(definition, incompleteTrigger),
          },
        }))
        if (operation === 'save') return revision
        // If publication is refused, retry against this exact saved revision.
        remember(revision, false)
        set(revision.definition)
      }
      // Even a broken graph must be recoverable when the author returns.
      const issue = graphProblem(props.version ? definition : revision.definition)
      if (issue) {
        report(issue)
        focusStep(issue.node, issue.branch)
        return
      }
      return publishRevision(revision, 'publish')
    },
    onSuccess: (next, operation) => {
      if (!next) return
      withdraw.reset()
      remember(next, operation !== 'save')
      if (props.version) props.open()
      set(next.definition)
      if (!initial) {
        void navigate(admin || canRead ? workflows + '/' + key : workflows, { replace: true })
        return
      }
      report(undefined)
      selectSource(editorTrigger(next.definition))
      if (!atTrigger && !stepLocations(next.definition).has(selected)) focusStep(next.definition.start)
    },
    onError: error => {
      if (error instanceof RecordRequestError && error.workflowIssue) {
        const name = error.workflowIssue.node
        focusStep(name && locations.has(name) ? name : triggerId)
      }
    },
  })
  const published = usePublishedActions(admin && !!base.published)
  const launchable = !published.isError && published.data?.find(row => row.key === key && !row.disabled)
  const launch = useDirectAction(dark, csrfToken, true)
  const [picked, pick] = useState<PublishedAction>()
  function withdrawOnce() {
    if (withdrawing.current) return
    withdrawing.current = true
    withdraw.mutate()
  }
  function edit(value: Definition) {
    if (!writable) return
    if (!props.version && active && mayUnpublish && !withdraw.isError) withdrawOnce()
    execute.reset()
    report(undefined)
    set(value)
  }
  const focusStep = useCallback((name: string, branch: Branch = 'next') => {
    select(name || triggerId)
    choose(branch)
  }, [])
  function connect(source: string, branch: Branch, target?: string) {
    if (target && !canConnect(definition, locations, source, branch, target)) return
    const location = locations.get(source)
    const graph = isInner(branch) ? innerGraph(location?.step, branch) : location?.graph ?? definition
    if (!graph) return
    edit(changeGraph(definition, graph, local => isInner(branch) || source === triggerId
      ? { ...local, start: target ?? '' }
      : { ...local, nodes: { ...local.nodes, [source]: { ...local.nodes[source], [branch]: target } } }))
    focusStep(source, branch)
  }
  function removeSelected() {
    const next = removeNode(local, selected)
    edit(changeGraph(definition, scope, () => next))
    focusStep(next.start || current?.owner || triggerId)
  }
  function insert(kind: Block, source = selected, branch: Branch = edge, positions?: Map<string, Point>, point?: Point) {
    if (!canInsert || busy) return
    const id = nextStepKey(kind, nodeKeys)
    const origin = locations.get(source)
    const graph = isInner(branch) ? innerGraph(origin?.step, branch) : origin?.graph ?? definition
    if (!graph) return
    const next = changeGraph(definition, graph, local => {
      const updated = addNode(local, isInner(branch) ? '' : source, branch === 'else' ? 'else' : 'next', id, kind)
      const owner = isInner(branch) ? origin?.step : origin?.owner && locations.get(origin.owner)?.step
      if (owner && owner.items && 'ref' in owner.items) {
        const [key, list] = owner.items.ref.split('.')
        const query = locations.get(key)?.step
        const ids = owner.items.ref === 'context.ids' || list === 'ids' && query?.query
        const rows = list === 'items' && query?.query
        const added = updated.nodes[id]
        const command = added.commands?.[0]
        if ((ids || rows) && (query?.object ?? definition.object) === (added.object ?? command?.object)) {
          const ref = { ref: rows ? 'loop.item.id' : 'loop.item' }
          if (added.kind === 'read' && !added.query) added.id = ref
          if (command && !['create', 'restore'].includes(command.op)) {
            command.id = ref
            if (rows) command.version = { ref: 'loop.item.version' }
          }
        }
      }
      return updated
    })
    if (positions && point) positions.set(id, point)
    edit(positions ? moveSteps(next, positions) : next)
    focusStep(id, kind === 'parallel' ? branchPort(0) : 'next')
    return id
  }
  const busy = execute.isPending || launch.busy || !initial && !!execute.data
  // Back/Forward also change the dialog URL. An explicit form needs user
  // input before leaving, even when no request is currently in flight.
  useSettingsDraft(changed, execute.isPending || withdraw.isPending)
  // Delegate pointer activation to the palette without turning the whole
  // region into a drag handle. Each button keeps its keyboard click behavior.
  const palette = useRef<HTMLElement>(null)
  const [sensors] = useState(() => [PointerSensor.configure({
    activatorElements: () => palette.current ? [palette.current] : [],
    preventActivation(event, source) {
      const button = event.target instanceof Element && event.target.closest('button[data-workflow-kind]:enabled')
      if (!button) return true
      source.element = button
      return false
    },
  })])
  useDraggable({ id: 'workflow-step', sensors, disabled: !canInsert || busy })
  const error = execute.error ?? withdraw.error
  const issues = workflowInputs(error)
  const steps = { ...definition, nodes: Object.fromEntries([...locations].map(([id, entry]) => [id, entry.step])) }
  const stepLabel = (key: string) => describeStep(steps, key, w)
  const message = error instanceof z.ZodError ? w('invalidSetting') :
    issues.length ? issues.map(issue => [
      issue.node && locations.has(issue.node) && stepLabel(issue.node), workflowIssueLabel(issue.input, w),
    ].filter(Boolean).join(' · ')).join(' ') : undefined
  const close = () => show(undefined)
  const leave = () => void navigate(workflows)
  const publicationId = useId()
  const validationId = useId()
  const invalidPublication = !!invalid || execute.variables === 'publish' &&
    (error instanceof z.ZodError || error instanceof RecordRequestError && error.status === 400)
  // Resuming a previous version can leave an active workflow with a newer draft.
  const currentPublication = !props.version && active && (base.activeVersion ?? base.published) === (base.workingVersion ?? base.revision) && !withdraw.isPending && !withdraw.isError
  const publicationState = invalidPublication ? 'validationFailed' : currentPublication ? 'publicationCurrent' : 'publicationPending'
  const mayPublish = !props.template &&
    canPublishWorkflow(props, !!definition.trigger?.webhookKey || base.publishedWebhook, !!definition.actionKey || base.publishedAction)
  const feedback = <>
    {missing.size > 0 && <Alert inline tone="warning" dark={dark} title={w('missingIntegrations')}
      description={<span className="grid max-h-32 gap-1 overflow-auto">
        {[...missing].map(([id, fields]) => {
          const label = [id === triggerId ? w('trigger') : stepLabel(id), ...fields.map(w)].join(' · ')
          return <ButtonControl key={id} appearance={{ ...action, variant: 'ghost' }}
            className="h-auto! min-h-control-sm justify-start! text-start whitespace-normal!"
            label={label} onClick={() => focusStep(id)} />
        })}
      </span>} />}
    {(error || invalid) && <div id={validationId}>
      {error && <Alert inline tone="error" dark={dark} title={message ? w('invalid') : problem(error)} description={message} />}
      {invalid && <Alert inline tone="error" dark={dark} title={[
        locations.has(invalid.node) && stepLabel(invalid.node), w(invalid.kind),
      ].filter(Boolean).join(' · ')} />}
    </div>}
    {execute.data && <p className="text-sm text-muted" role="status">{w(execute.variables + 'Done')}</p>}
  </>
  const processKey = <details className="p-[5px]">
    <summary className="cursor-pointer text-sm text-muted">{w('technical')}</summary>
    <Entry dark={dark} label={w('key')} placeholder={w('automatic')} value={customKey} change={setKey} disabled={!!base.revision}
    issue={!validKey && key ? w('keyRules') : undefined} />
  </details>
  const settings = <WorkflowTriggerSettings dark={dark} csrfToken={csrfToken} current={key} canRead={!!(admin || props.canRead)} value={definition} source={launchSource} selectSource={selectSource}
    editAction={editAction} subscribe={admin || props.canEditAction} createAction={admin || props.canAddAction} items={items} change={edit} />
  const commands = <>
    {writable && (dirty || !currentPublication) && <span className="text-sm text-muted">{w(dirty ? 'unsaved' : 'notPublished')}</span>}
    {!props.version && !!base.revision && <>
      <ButtonControl label={t('reload')} leading={<IconRefresh />} iconOnly appearance={action} disabled={busy || withdraw.isPending}
        onClick={() => dirty ? show('reload') : execute.mutate('reload')} />
      {admin && <ButtonControl label={w('history')} leading={<IconHistory />} appearance={action} disabled={busy || withdraw.isPending} onClick={() => show('history')} />}
    </>}
    {!props.version && admin && launchable && <ButtonControl label={w('launch')} leading={<IconPlayerPlay />} appearance={action} disabled={busy || withdraw.isPending || withdraw.isError}
      onClick={() => launch.launch(launchable, [], () => { pick(launchable); show('run') })} />}
    {!props.version && writable && <ButtonControl label={w('save')} disabled={busy || !validKey || !dirty || withdraw.isPending || withdraw.isError}
      appearance={action} onClick={() => execute.mutate('save')} />}
    {!props.version && active && mayUnpublish && <ButtonControl label={w('deactivate')} appearance={action} disabled={busy || withdraw.isPending}
      onClick={() => dirty ? withdrawOnce() : show('stop')} />}
    {mayPublish && <Hint content={w(publicationState)} trigger={
      <span className="inline-flex">
        <ButtonControl label={w('publish')} appearance={primary} onClick={() => execute.mutate('publish')}
          loading={withdraw.isPending ? 'left' : undefined}
          aria-describedby={invalidPublication ? publicationId + ' ' + validationId : publicationId}
          leading={<span className={'size-2.5 rounded-full ring ring-current ' + publicationColors[publicationState]} />}
          disabled={busy || currentPublication || withdraw.isPending || withdraw.isError || !validKey ||
            !!incompleteTrigger || missing.size > 0 || dirty && !writable} />
      </span>
    } />}
  </>
  const dialogs = <>
    {dialog === 'history' && <WorkflowHistory dark={dark} csrfToken={csrfToken} process={key} processLabel={definition.label} close={close} />}
    {launch.feedback}
    {dialog === 'run' && picked && <WorkflowDialog allowExpressions dark={dark} csrfToken={csrfToken}
      picked={{ action: picked, title: picked.label }} close={close} />}
    {(dialog === 'stop' || dialog === 'reload' || dialog === 'deleteGroup') &&
      <MessageDialog open dark={dark} size="md" tone={dialog === 'deleteGroup' ? 'error' : 'warning'} onClose={close}
        title={dialog === 'deleteGroup' ? w(node?.branches ? 'clearBranches' : 'clearLoop') : dialog === 'stop' ? w('confirmStop') : t('unsaved')}
        cancelLabel={t('cancel')}
        confirm={{ label: t('confirm'), onClick: () => {
          close()
          if (dialog === 'deleteGroup') removeSelected()
          else execute.mutate(dialog === 'stop' ? 'deactivate' : dialog)
        } }} />}
  </>
  return <WorkflowIntegrations items={items} labels={source.integrationLabels}><div className="flex h-full min-h-[26rem] min-w-0 flex-col gap-2">
    <header className="flex flex-wrap items-center gap-2">
      <ButtonControl label={t('back')} leading={<IconArrowLeft />} iconOnly appearance={action} disabled={busy || withdraw.isPending}
        onClick={leave} />
      <h1 className="me-auto truncate text-lg font-semibold">{definition.label || w('new')}</h1>
      {commands}
    </header>
    {initial && !props.template && <PublicationTabs dark={dark} versions={base.versions ?? source.versions} path={path}
      parse={raw => draftSchema.parse(raw)} open={props.open} disabled={busy || dirty || withdraw.isPending} version={props.version} />}
    {mayPublish && <span id={publicationId} role="status" className="sr-only">{w(publicationState)}</span>}
    <div inert={busy} className="grid min-h-0 min-w-0 flex-1 grid-cols-1 gap-2 @min-[500px]:grid-cols-[208px_minmax(0,1fr)]
      @min-[1100px]:grid-cols-[208px_minmax(0,1fr)_640px] @min-[1100px]:grid-rows-[minmax(0,1fr)]">
      <section inert={!writable} ref={palette} aria-label={w('addStep')} className="min-w-0 overflow-y-auto rounded-lg bg-surface p-2
        @max-[500px]:max-h-56 @min-[500px]:@max-[1100px]:h-[65dvh]">
        <h2 className="mb-1 font-semibold">{w('addStep')}</h2>
        {node?.branches && <Choice dark={dark} label={w('branch')} value={edge}
          items={[...node.branches.map((_, i) => branchPort(i)), 'next']}
          display={key => key === 'next' ? w('join') : w('parallelBranch') + ' ' + (Number(key.slice(6)) + 1)}
          change={key => choose(key === 'next' ? key : branchPort(Number(key.slice(6))))} />}
        {node && branching(node.kind) && <Choice dark={dark} label={w('branch')} items={targets} value={branch}
          display={key => w(key === 'next' ? 'yes' : 'no')} change={key => choose(key === 'next' ? 'next' : 'else')} />}
        {node?.body && <Choice dark={dark} label={w('branch')} items={['next', 'body']} value={edge}
          display={key => w(key === 'body' ? 'loopBody' : 'loopExit')} change={key => choose(key === 'body' ? 'body' : 'next')} />}
        {current?.owner && <ButtonControl label={w(locations.get(current.owner)?.step.branches ? 'exitBranch' : 'exitLoop')} appearance={action}
          className="w-full" onClick={() => focusStep(current.owner!)} />}
        {nodeKeys.length >= 64 && <p role="status">{w('stepLimit')}</p>}
        {Object.entries(stepGroups).map(([group, types]) => <section key={group}>
          <h3 className="mt-3 mb-1 text-sm font-semibold text-muted">{w('group.' + group)}</h3>
          <ul className="grid gap-1">{types.map(kind => <li key={kind}>
            <ButtonControl label={w(kind)} appearance={{ ...action, variant: 'outline' }} leading={<WorkflowBlockIcon block={kind} />}
              className="h-auto! min-h-control-md w-full cursor-grab! justify-start! py-2 text-start whitespace-normal! active:cursor-grabbing!"
              data-workflow-kind={kind} disabled={!canInsert || busy || (kind === 'end' && !canFinish)} onClick={() => insert(kind)} />
          </li>)}</ul>
        </section>)}
        <p className="mt-3 text-xs text-muted">{w('canvas')}</p>
      </section>
      <div className="min-w-0 overflow-hidden rounded-lg border border-divider @max-[1100px]:h-[65dvh]">
        <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <Canvas dark={dark} objectLabels={Object.fromEntries(items.map(item => [item.object, item.label]))} graph={definition} triggerType={launchSource} selected={selected} select={focusStep} connect={writable ? connect : undefined}
            insert={canInsert ? insert : undefined} locations={locations}
            splice={writable ? (id, source, branch, positions) => {
              const next = spliceStep(definition, locations, id, source, branch)
              if (!next) return
              edit(positions ? moveSteps(next, positions) : next)
              focusStep(id)
            } : undefined}
            move={writable ? positions => set(moveSteps(definition, positions)) : undefined} />
        </Suspense>
      </div>
      <Tabs.Root value="settings"
        className="@container/inspector flex min-h-0 w-full max-w-[640px] flex-col justify-self-end rounded-lg bg-surface @max-[1100px]:col-span-full">
        <ViewTabList label={w('settings')} dark={dark}>
          <ViewTab name={w(node ? 'stepSettings' : 'triggerSettings')} value="settings" active />
        </ViewTabList>
        <div className="shrink-0 px-[5px] empty:hidden">{feedback}</div>
        <Tabs.Panel key={selected} value="settings" className="min-h-0 overflow-y-auto">
          {node && <div className="p-[5px]">
            <Choice dark={dark} label={w('selected')} items={nodeKeys} display={stepLabel} value={selected} change={focusStep} />
          </div>}
          <fieldset disabled={!writable} className="contents">
          {node ? <WorkflowNode dark={dark} csrfToken={csrfToken} name={selected} current={key}
            definition={local} items={items} locations={locations} schemas={schemas} inherited={current?.inherited} canCreate={admin || canCreate}
            chooseBranch={index => { choose(branchPort(index)); palette.current?.scrollTo({ top: 0 }) }}
            onAddToLoop={node.body ? () => { choose('body'); palette.current?.scrollTo({ top: 0 }) } : undefined}
            change={step => edit(changeGraph(definition, scope, graph =>
              ({ ...graph, nodes: { ...graph.nodes, [selected]: step } })))}
            convertLoop={node.kind === 'foreach' && !node.body && !!node.process && nodeKeys.length < 64 ? () => {
              const id = nextStepKey('call', nodeKeys)
              const body = { start: id, nodes: { [id]: { kind: 'call', process: node.process, with: node.with } as const } }
              edit(changeGraph(definition, scope, local => ({ ...local, nodes: {
                ...local.nodes, [selected]: { ...node, body, process: undefined, with: undefined },
              } })))
              focusStep(id)
            } : undefined}
            remove={() => (node.body && Object.keys(node.body.nodes).length || node.branches?.some(lane => Object.keys(lane.nodes).length))
              ? show('deleteGroup') : removeSelected()} /> : <>
            {settings}
            {processKey}
            {nodeKeys.length > 0 && <div className="p-[5px]">
              <Choice dark={dark} label={w('start')} items={Object.keys(definition.nodes)} display={stepLabel} value={definition.start}
                change={start => edit({ ...definition, start })} />
            </div>}
          </>}
          </fieldset>
        </Tabs.Panel>
      </Tabs.Root>
    </div>
    {dialogs}
  </div></WorkflowIntegrations>
}
