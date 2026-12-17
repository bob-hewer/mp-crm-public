import { Tabs } from '@base-ui/react/tabs'
import { DragDropProvider, PointerSensor, useDraggable } from '@dnd-kit/react'
import { IconArrowLeft, IconCheck, IconHistory, IconInbox, IconPlayerPlay, IconPlus, IconRefresh, IconRoute } from '@tabler/icons-react'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useCallback, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router'
import { useLinkedCard } from './card-navigation'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import { RecordRequestError, request } from '../records'
import { useDraftGuard } from '../unsaved'
import { ButtonControl } from '../ui/ActionControls'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { RecordTable, type RecordColumns } from '../ui/records/RecordTable'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { publishedActions, usePublishedActions, useWorkflowInbox, WorkflowDialog, workflowTaskTitle, type WorkflowSelection } from './Actions'
import { Choice } from './BuilderFields'
import { LaunchButton } from './WorkflowButton'
import { describeStep, Entry, Settings, useWorkflowCatalog, useWorkflowLabels } from './WorkflowFields'
import { WorkflowHistory } from './WorkflowHistory'
import { WorkflowBlockIcon } from './WorkflowBlock'
import { WorkflowNode } from './WorkflowNode'
import { quiet, schemaQuery, type Screen, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import {
  addNode, branching, canConnect, catalog, changeGraph, draftSchema, graphProblem, moveSteps, newDraft, nextStepKey,
  removeNode, saveDefinition, stepGroups, stepLocations, targets, triggerId, triggerKind, workflowKey,
  type Block, type Branch, type Definition, type Draft, type Point,
} from './workflow-model'

type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  admin: boolean; items: CatalogItem[]; workflowKey?: string; actionsOnly?: boolean
  canRead?: boolean; canCreate?: boolean; canUpdate?: boolean
  canReadGraph?: boolean; canPublish?: boolean; canWebhook?: boolean; canAddAction?: boolean; canEditAction?: boolean
}
// A published webhook remains active until replaced or deactivated, even
// after an edit removes the webhook from the draft.
function canPublishWorkflow(props: Props, webhook?: boolean) {
  return props.admin || !!(!props.actionsOnly && props.canRead && props.canUpdate && props.canPublish && (!webhook || props.canWebhook))
}

function readsGraph(props: Props) {
  return props.admin || !!(props.actionsOnly ? props.canReadGraph : props.canRead)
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
  const { i18n, t, w, problem, action } = useWorkflowLabels(dark)
  const [params] = useSearchParams()
  const readable = props.admin || !!props.canRead
  const creatable = props.admin || !!props.canCreate
  const create = creatable && !key && params.has('new')
  const pipeline = !actionsOnly && props.items.find(item => item.object === params.get('pipelineObject'))
  const names = useWorkflowCatalog(create && !actionsOnly && readable, readsGraph(props))
  const highest = Math.max(0, ...names.data?.pages.flatMap(page =>
    page.items.map(item => Number(/^Untitled-(\d{1,9})$/.exec(item.label)?.[1] ?? 0))) ?? [])
  const subject = useSubject()
  const draft = useQuery({
    ...quiet, queryKey: ['crm', 'workflow', subject, key, readsGraph(props)], enabled: readable && !!key, staleTime: Infinity,
    queryFn: async ({ signal }) => draftSchema.parse(await request(endpoint + '/' + workflowKey.parse(key), { method: 'GET' }, signal)),
  })
  return <FieldSet usage="admin" locale={i18n.locale}><DragDropProvider>
    <section className={'@container min-h-0 min-w-0 flex-1 overflow-auto ' + (actionsOnly || !create && !key ? 'p-3 sm:p-5' : 'p-2')} aria-label={w(actionsOnly ? 'actionSettings' : 'title')}>
      {!readable && (key || actionsOnly && !creatable) ? <Alert tone="error" dark={dark} title={t('denied')} /> :
        create && !actionsOnly && readable && names.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
        create ? <Editor key={pipeline ? pipeline.object : 'create'} {...props} source={newDraft(
          pipeline ? pipeline.object : props.items.find(item => item.navigation)?.object || props.items[0]?.object || '',
          !!pipeline, actionsOnly ? '' : 'Untitled-' + String(highest + 1).padStart(2, '0'),
          props.admin || !!actionsOnly || !!props.canAddAction,
        )} /> :
        !key ? actionsOnly ? <List {...props} /> : <Library {...props} /> :
        draft.isError ? <div className="flex flex-wrap items-center gap-2">
          <Link className="crm-link" to={root}>{w('title')}</Link>
          <Alert tone="error" dark={dark} title={problem(draft.error)} />
          <ButtonControl label={t('retry')} appearance={action} onClick={() => void draft.refetch()} />
        </div> : !draft.data ? <ShellLoading>{t('loading')}</ShellLoading> : <Editor key={'edit:' + key + ':' + readsGraph(props)} {...props} source={draft.data} />}
    </section>
  </DragDropProvider></FieldSet>
}

const tabs = { drafts: IconRoute, actions: IconPlayerPlay, inbox: IconInbox, history: IconHistory }

function Library(props: Props) {
  const { dark, admin } = props
  const { w } = useWorkflowLabels(dark)
  const drafts = admin || props.canRead || props.canCreate
  const [picked, select] = useWorkspaceState('settings.workflows', z.enum(['drafts', 'actions', 'inbox', 'history']).optional(), undefined)
  const tab = picked && (drafts || picked !== 'drafts') ? picked : drafts ? 'drafts' : 'actions'
  return <Tabs.Root value={tab} onValueChange={select} className="mx-auto grid max-w-6xl gap-3">
    <h1 className="text-xl font-semibold">{w('title')}</h1>
    <ViewTabList label={w('title')} variant="pill" dark={dark}>
      {Object.entries(tabs).map(([key, icon]) => (key !== 'drafts' || drafts) &&
        <ViewTab key={key} value={key} icon={icon} name={w(key)} active={tab === key} />)}
    </ViewTabList>
    {drafts && <Tabs.Panel value="drafts"><List {...props} /></Tabs.Panel>}
    <Tabs.Panel value="actions"><Available {...props} tasks={false} /></Tabs.Panel>
    <Tabs.Panel value="inbox"><Available {...props} tasks /></Tabs.Panel>
    <Tabs.Panel value="history"><WorkflowHistory dark={dark} csrfToken={props.csrfToken} /></Tabs.Panel>
  </Tabs.Root>
}

function Available({ dark, csrfToken, items, tasks }: Props & { tasks: boolean }) {
  const record = useLinkedCard('other')
  const { w, t, action, problem } = useWorkflowLabels(dark)
  const actions = usePublishedActions(!tasks)
  const inbox = useWorkflowInbox(tasks)
  const current = tasks ? inbox : actions
  const [picked, pick] = useState<WorkflowSelection>()
  const rows: WorkflowSelection[] = tasks ? (inbox.data ?? []).filter(task => task.status === 'waiting')
    .map(task => ({ title: workflowTaskTitle(task, w) || [task.process, task.node].join(' · '), task })) :
    (actions.data ?? []).map(action => ({ title: action.label || action.key, action }))
  return <div className="grid gap-2">
    <ButtonControl label={t('reload')} iconOnly leading={<IconRefresh />} appearance={action}
      disabled={current.isFetching} onClick={() => void current.refetch()} />
    {current.isError ? <Alert dark={dark} tone="error" title={problem(current.error)} /> :
      current.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : !rows.length ? <p>{w(tasks ? 'noTasks' : 'noActions')}</p> :
      rows.map(row => {
        const subject = 'task' in row ? row.task : row.action
        const object = items.find(item => item.object === subject.object)?.label || subject.object
        return <div key={'task' in row ? row.task.id : row.action.key}
          className="flex flex-wrap items-center gap-2 border-b border-divider py-2">
          <div className="me-auto min-w-0">
            <h2 className="font-semibold wrap-anywhere">{row.title}</h2>
            {'task' in row && row.task.task?.description &&
              <p className="line-clamp-3 text-sm whitespace-pre-wrap wrap-anywhere">{row.task.task.description}</p>}
            <p className="text-sm text-muted">{object}
              {'task' in row ? row.task.recordId && <Link state={record} className="ms-2 crm-link"
                to={'/crm/' + row.task.object + '/record/' + row.task.recordId}>{row.task.recordId}</Link>
                : ' · ' + w(row.action.scope) + ' · ' + w('version') + ' ' + row.action.version}</p>
          </div>
          {'task' in row ? <ButtonControl label={w('openTask')} appearance={action} onClick={() => pick(row)} /> :
            <LaunchButton dark={dark} label={w('launch')} button={row.action.button} onClick={() => pick(row)} />}
        </div>
      })}
    {picked && <WorkflowDialog dark={dark} csrfToken={csrfToken} picked={picked}
      close={() => { pick(undefined); void current.refetch() }} />}
  </div>
}

type Activity = 'publish' | 'resume' | 'deactivate'
type Publication = Pick<Draft, 'revision' | 'published' | 'previousVersion'>

function activity(row: Publication): Activity {
  return row.published ? 'deactivate' : row.previousVersion ? 'resume' : 'publish'
}

function publicationRequest(row: Publication, operation: Activity) {
  return { revision: row.revision, active: operation !== 'deactivate',
    ...(operation === 'resume' ? { resumeVersion: row.previousVersion } : {}) }
}

function List(props: Props) {
  const { dark, csrfToken, actionsOnly, items, admin, canRead, canCreate } = props
  const { w, t, action, problem, primary } = useWorkflowLabels(dark)
  const navigate = useNavigate()
  const client = useQueryClient()
  const [history, show] = useState<string>()
  const [pending, confirm] = useState<z.infer<typeof catalog>['items'][number]>()
  const readable = admin || canRead === true
  const list = useWorkflowCatalog(readable, readsGraph(props))
  const activate = useMutation({
    ...quiet,
    mutationFn: async (row: NonNullable<typeof pending>) =>
      draftSchema.parse(await request(endpoint + '/' + row.key + '/publish', {
        method: 'POST', csrfToken, body: publicationRequest(row, activity(row)),
      })),
    onSuccess: async () => {
      void client.invalidateQueries({ queryKey: ['crm', 'actions'] })
      void client.invalidateQueries({ queryKey: ['crm', 'schema'] })
      await list.refetch()
    },
  })
  const issue = activate.error instanceof RecordRequestError && activate.error.workflowIssue
  const rows = list.data?.pages.flatMap(page => page.items).filter(item => !actionsOnly || item.placements?.length && (admin || !item.combined)) ?? []
  type Row = typeof rows[number]
  const columns: RecordColumns<Row>[number][] = [
    { id: 'name', header: w(actionsOnly ? 'buttonLabel' : 'label'), cell: ({ row: { original: row } }) => <>
      <Link to={actionsOnly ? '?edit=' + row.key : workflows + '/' + row.key}
        className="crm-link">{actionsOnly && row.button?.label || row.label || row.key}</Link>
      <p className="text-xs text-muted">{row.key}</p>
    </> },
    { id: 'object', header: w('object'), cell: ({ row: { original: row } }) =>
      items.find(item => item.object === row.object)?.label || row.object },
  ]
  if (actionsOnly) columns.push(
    { id: 'scope', header: w('scope'), cell: ({ row }) => row.original.scope && w(row.original.scope) },
    { id: 'placements', header: w('placements'), cell: ({ row }) => row.original.placements?.map(w).join(' · ') },
    { id: 'position', header: w('position'), cell: ({ row }) => row.original.button?.position ?? 0 },
  )
  else columns.push({ id: 'revision', header: w('revision'), cell: ({ row }) => row.original.revision })
  columns.push({ id: 'active', header: w('active'), cell: ({ row }) => row.original.published || w('inactive') })
  if (canPublishWorkflow(props)) columns.push(
    { id: 'activity', header: w('activity'), cell: ({ row }) =>
      canPublishWorkflow(props, row.original.published ? row.original.publishedWebhook :
        row.original.previousVersion ? row.original.previousWebhook : row.original.webhook) &&
      <ButtonControl label={w(activity(row.original))} appearance={action}
        disabled={activate.isPending || list.isFetching} onClick={() => confirm(row.original)} /> },
  )
  if (!actionsOnly) columns.push({ id: 'history', header: w('history'), cell: ({ row }) =>
    <ButtonControl label={w('history')} appearance={action} leading={<IconHistory />} onClick={() => show(row.original.key)} /> })
  return <div className="mx-auto grid w-full max-w-6xl gap-3">
    <header className="flex flex-wrap items-center justify-end gap-2">
      {actionsOnly && <h1 className="me-auto text-xl font-semibold">{w('actionSettings')}</h1>}
      {readable && <ButtonControl appearance={action} label={t('reload')} iconOnly leading={<IconRefresh />}
        disabled={list.isFetching} onClick={() => { activate.reset(); void list.refetch() }} />}
      {(admin || canCreate) && <ButtonControl appearance={primary} label={w(actionsOnly ? 'newAction' : 'new')} leading={<IconPlus />}
        onClick={() => void navigate('?new=1')} />}
    </header>
    {list.isError && <Alert dark={dark} tone="error" title={problem(list.error)} />}
    {activate.error && <Alert dark={dark} tone="error" title={issue ? w('invalid') : problem(activate.error)}
      description={issue ? [activate.variables?.key, issue.node, issue.input].filter(Boolean).join(' · ') : undefined} />}
    {!readable ? actionsOnly && <p>{w('delegatedActionHelp')}</p> : list.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : rows.length ? <div className="overflow-auto rounded-lg border border-divider">
      <RecordTable label={w(actionsOnly ? 'actionSettings' : 'title')} emptyLabel={w('empty')} data={rows}
        rowId={row => row.key} columns={columns} lineCount={2} />
    </div> : list.isSuccess && <p className="py-8 text-center text-muted">{w(actionsOnly ? list.hasNextPage ? 'noActionsPage' : 'noActions' : 'empty')}</p>}
    {readable && list.hasNextPage && <ButtonControl label={w('more')} appearance={action} disabled={list.isFetching}
      onClick={() => void list.fetchNextPage()} />}
    {history && <WorkflowHistory process={history} dark={dark} csrfToken={csrfToken} close={() => show(undefined)} />}
    {pending && <MessageDialog open dark={dark} size="md" tone="warning" onClose={() => confirm(undefined)}
      title={w(pending.published ? 'confirmStop' : pending.previousVersion ? 'confirmResume' : 'confirmPublish')}
      description={(pending.label || pending.key) + ' · ' + w('revision') + ' ' + (pending.previousVersion ?? pending.revision)}
      cancelLabel={t('cancel')} confirm={{ label: t('confirm'), onClick: () => { activate.mutate(pending); confirm(undefined) } }} />}
  </div>
}

function Editor(props: Props & { source: Draft }) {
  const { dark, csrfToken, items, workflowKey: initial, source, actionsOnly, admin, canRead, canCreate, canUpdate } = props
  const writable = admin || !!(initial ? canUpdate : canCreate)
  const { w, t, problem, primary, action, i18n } = useWorkflowLabels(dark)
  const navigate = useNavigate()
  const location = useLocation()
  const root = actionsOnly ? location.pathname : workflows
  const client = useQueryClient()
  const subject = useSubject()
  const [key, setKey] = useState(initial || '')
  const [base, saved] = useState(source)
  const [definition, set] = useState(source.definition)
  const editAction = admin || !!actionsOnly || !!(base.revision && base.definition.placements?.length ? props.canEditAction : props.canAddAction)
  // An empty schedule, date or webhook has no wire representation yet.
  const [launchSource, selectSource] = useState(() => triggerKind(source.definition))
  const [dialog, show] = useState<'history' | 'run' | 'leave' | 'stop' | 'resume' | 'reload' | 'deleteLoop'>()
  const [selected, select] = useState(definition.start || triggerId)
  const [branch, choose] = useState<Branch>('next')
  const [name, rename] = useState('')
  const locations = stepLocations(definition)
  const objects = [...new Set([...locations.values()].flatMap(({ step }) =>
    step.kind === 'read' && step.object && step.fields?.length ? [step.object] : []))]
  const sources = useQueries({ queries: objects.map(object => schemaQuery(subject, object, i18n.locale)) })
  const schemas = new Map(objects.map((object, i) => [object, sources[i].data]))
  const nodeKeys = [...locations.keys()]
  const atTrigger = selected === triggerId
  const current = locations.get(selected)
  const node = current?.step
  const scope = current?.graph ?? definition
  const local = { ...definition, ...scope }
  const dirty = !base.revision || base.definition !== definition
  useDraftGuard(base.definition !== definition || !initial && !!key)
  const validKey = workflowKey.safeParse(key).success
  const ready = validKey && (!actionsOnly || admin || !!definition.placements?.length) &&
    (actionsOnly || launchSource === 'combined' || triggerKind(definition) === launchSource)
  const invalid = graphProblem(definition)
  const validName = !name || workflowKey.safeParse(name).success && !['loop', 'context', 'input', ...nodeKeys].includes(name)
  const canInsert = writable && validName && nodeKeys.length < 64
  const edge = branch === 'body' && node?.body ? 'body' : branch === 'else' && node && branching(node.kind) ? 'else' : 'next'
  const canFinish = edge === 'body' ? !node?.body?.start : node ? node.kind !== 'end' && !node[edge] : !definition.start
  const path = endpoint + '/' + key
  const execute = useMutation({
    ...quiet,
    mutationFn: async (operation: 'save' | Activity | 'reload') => {
      if (operation === 'reload') return draftSchema.parse(await request(path, { method: 'GET' }))
      const body = operation === 'save' ? { revision: base.revision, definition: saveDefinition(definition) }
        : publicationRequest(base, operation)
      return draftSchema.parse(await request(operation === 'save' ? path : path + '/publish', {
        method: operation === 'save' ? 'PUT' : 'POST', body, csrfToken,
      }))
    },
    onSuccess: (next, operation) => {
      client.setQueryData(['crm', 'workflow', subject, key, readsGraph(props)], next)
      void client.invalidateQueries({ queryKey: ['crm', 'workflows'] })
      if (operation !== 'save') {
        void client.invalidateQueries({ queryKey: ['crm', 'actions'] })
        void client.invalidateQueries({ queryKey: ['crm', 'schema'] })
      }
      if (!initial) {
        const nextPath = actionsOnly ? '?edit=' + key : root + '/' + key
        return navigate(admin || canRead ? nextPath : root, { replace: true })
      }
      saved(next)
      set(next.definition)
      selectSource(triggerKind(next.definition))
      if (!atTrigger && !stepLocations(next.definition).has(selected)) focusStep(next.definition.start)
    },
    onError: error => {
      const name = error instanceof RecordRequestError && error.workflowIssue?.node
      if (name && locations.has(name)) focusStep(name)
    },
  })
  const published = usePublishedActions(admin && !!base.published)
  const launchable = !published.isError && published.data?.some(row => row.key === key && row.version === base.published)
  const launch = useMutation({
    ...quiet, mutationFn: async () => {
      const current = (await publishedActions()).find(row => row.key === key)
      if (!current) throw new RecordRequestError(403)
      if (current.version !== base.published) throw new RecordRequestError(409)
      return current
    }, onSuccess: () => show('run'),
  })
  function edit(value: Definition) {
    if (!writable) return
    execute.reset()
    launch.reset()
    set(value)
  }
  const focusStep = useCallback((name: string, branch: Branch = 'next') => {
    select(name || triggerId)
    choose(branch)
  }, [])
  function connect(source: string, branch: Branch, target?: string) {
    if (target && !canConnect(definition, locations, source, branch, target)) return
    const location = locations.get(source)
    const graph = branch === 'body' ? location?.step.body : location?.graph ?? definition
    if (!graph) return
    edit(changeGraph(definition, graph, local => branch === 'body' || source === triggerId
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
    const id = name || nextStepKey(kind, nodeKeys)
    const origin = locations.get(source)
    const graph = branch === 'body' ? origin?.step.body : origin?.graph ?? definition
    if (!graph) return
    const next = changeGraph(definition, graph, local => {
      const updated = addNode(local, branch === 'body' ? '' : source, branch === 'else' ? 'else' : 'next', id, kind)
      const owner = branch === 'body' ? origin?.step : origin?.owner && locations.get(origin.owner)?.step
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
    focusStep(id)
    rename('')
    return id
  }
  const busy = execute.isPending || launch.isPending || !initial && execute.isSuccess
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
  useDraggable({ id: 'workflow-step', sensors, disabled: !canInsert || busy || actionsOnly })
  const error = execute.error ?? launch.error
  const issue = error instanceof RecordRequestError && error.workflowIssue
  const message = error instanceof z.ZodError ? error.issues[0]?.path.join('.') :
    issue ? [issue.node, issue.input].filter(Boolean).join(' · ') : undefined
  const close = () => show(undefined)
  const leave = () => void navigate(root)
  const stepLabel = (key: string) => describeStep({ ...definition, ...locations.get(key)?.graph }, key, w)
  const feedback = <>
    {error && <Alert tone="error" dark={dark} title={message ? w('invalid') : problem(error)} description={message} />}
    {invalid && !!base.revision && !dirty && <Alert tone="warning" dark={dark} title={w(invalid)} />}
    {execute.isSuccess && <p className="text-sm text-muted" role="status">{w(execute.variables + 'Done')}</p>}
  </>
  const processKey = <Entry dark={dark} label={w('key')} required value={key} change={setKey} disabled={!!base.revision}
    issue={!validKey && key ? w('keyRules') : undefined} />
  const settings = <Settings dark={dark} csrfToken={csrfToken} value={definition} source={launchSource} selectSource={selectSource}
    actionsOnly={actionsOnly} editAction={editAction} items={items} change={edit} />
  return <div className={actionsOnly ? 'grid min-w-0 gap-3' : 'flex h-full min-h-[26rem] min-w-0 flex-col gap-2'}>
    <header className="flex flex-wrap items-center gap-2">
      <ButtonControl label={t('back')} leading={<IconArrowLeft />} iconOnly appearance={action} disabled={busy}
        onClick={() => dirty ? show('leave') : leave()} />
      <h1 className="me-auto truncate text-lg font-semibold">{definition.label || key || w('new')}</h1>
      {!!base.revision && <>
        <span className="text-sm text-muted">{w('revision')} {base.revision} · {base.published ? w('active') + ' ' + base.published : w('inactive')}</span>
        <ButtonControl label={t('reload')} leading={<IconRefresh />} iconOnly appearance={action} disabled={busy}
          onClick={() => dirty ? show('reload') : execute.mutate('reload')} />
        {admin && <ButtonControl label={w('history')} leading={<IconHistory />} appearance={action} disabled={busy} onClick={() => show('history')} />}
      </>}
      {!!base.published && canPublishWorkflow(props, base.publishedWebhook) &&
        <ButtonControl label={w('deactivate')} appearance={action} disabled={busy || dirty} onClick={() => show('stop')} />}
      {!!base.previousVersion && !base.published && canPublishWorkflow(props, base.previousWebhook) &&
        <ButtonControl label={w('resume')} appearance={action} disabled={busy || dirty} onClick={() => show('resume')} />}
      {admin && launchable && <ButtonControl label={w('launch')} leading={<IconPlayerPlay />} appearance={action} disabled={busy}
        onClick={() => launch.mutate()} />}
      {writable && <ButtonControl label={t('draft')} disabled={busy || !ready || !dirty} appearance={action} onClick={() => execute.mutate('save')} />}
      {canPublishWorkflow(props, base.publishedWebhook || !!definition.trigger?.webhookKey) &&
        <ButtonControl label={w('publish')} disabled={busy || dirty || !!invalid || base.revision === base.published}
        appearance={primary} leading={<IconCheck />} onClick={() => execute.mutate('publish')} />}
    </header>
    {actionsOnly && <p className="text-sm text-muted">{w(admin ? 'actionHelp' : 'delegatedActionHelp')} {readsGraph(props) && initial && !dirty &&
      <Link to={workflows + '/' + initial} className="crm-link">{w('editSteps')}</Link>}</p>}
    {actionsOnly ? <fieldset disabled={busy || !writable} className="mx-auto grid w-full max-w-xl gap-2 rounded-lg border border-divider bg-surface p-3">
      {feedback}
      {processKey}
      {settings}
    </fieldset> : <div inert={busy} className="grid min-h-0 min-w-0 flex-1 grid-cols-1 gap-2 @min-[500px]:grid-cols-[208px_minmax(0,1fr)]
      @min-[1100px]:grid-cols-[208px_minmax(0,1fr)_640px] @min-[1100px]:grid-rows-[minmax(0,1fr)]">
      <section inert={!writable} ref={palette} aria-label={w('addStep')} className="min-w-0 overflow-y-auto rounded-lg bg-surface p-2
        @max-[500px]:max-h-56 @min-[500px]:@max-[1100px]:h-[65dvh]">
        <h2 className="mb-1 font-semibold">{w('addStep')}</h2>
        <Entry dark={dark} label={w('stepKey')} value={name} change={rename}
          description={w('stepKeyHelp')} issue={!validName ? w('keyRules') : undefined} />
        {node && branching(node.kind) && <Choice dark={dark} label={w('branch')} items={targets} value={branch}
          display={key => w(key === 'next' ? 'yes' : 'no')} change={key => choose(key === 'next' ? 'next' : 'else')} />}
        {node?.body && <Choice dark={dark} label={w('branch')} items={['next', 'body']} value={edge}
          display={key => w(key === 'body' ? 'loopBody' : 'loopExit')} change={key => choose(key === 'body' ? 'body' : 'next')} />}
        {current?.owner && <ButtonControl label={w('exitLoop') + ' · ' + stepLabel(current.owner)} appearance={action}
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
          <Canvas dark={dark} graph={definition} triggerType={launchSource} selected={selected} select={focusStep} connect={writable ? connect : undefined}
            insert={canInsert ? insert : undefined} locations={locations}
            move={writable ? positions => edit(moveSteps(definition, positions)) : undefined} />
        </Suspense>
      </div>
      <Tabs.Root value="settings"
        className="@container/inspector flex min-h-0 w-full max-w-[640px] flex-col justify-self-end rounded-lg bg-surface @max-[1100px]:col-span-full">
        <ViewTabList label={w('settings')} dark={dark}>
          <ViewTab name={w(node ? 'stepSettings' : 'triggerSettings')} value="settings" active />
        </ViewTabList>
        <div className="shrink-0 px-[5px] empty:hidden">{feedback}</div>
        <Tabs.Panel key={selected} value="settings" className="min-h-0 overflow-y-auto">
          <div className="p-[5px]">
            {node ? <Choice dark={dark} label={w('selected')} items={nodeKeys} display={stepLabel}
              value={selected} change={focusStep} /> : processKey}
          </div>
          <fieldset disabled={!writable} className="contents">
          {node ? <WorkflowNode dark={dark} csrfToken={csrfToken} name={selected} current={key}
            definition={local} items={items} locations={locations} schemas={schemas} inherited={current?.inherited} canCreate={admin || canCreate}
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
            remove={() => node.body && Object.keys(node.body.nodes).length ? show('deleteLoop') : removeSelected()} /> : <>
            {settings}
            {nodeKeys.length > 0 && <div className="p-[5px]">
              <Choice dark={dark} label={w('start')} items={Object.keys(definition.nodes)} display={stepLabel} value={definition.start}
                change={start => edit({ ...definition, start })} />
            </div>}
          </>}
          </fieldset>
        </Tabs.Panel>
      </Tabs.Root>
    </div>}
    {dialog === 'history' && <WorkflowHistory dark={dark} csrfToken={csrfToken} process={key} close={close} />}
    {dialog === 'run' && launch.data && <WorkflowDialog allowExpressions dark={dark} csrfToken={csrfToken}
      picked={{ action: launch.data, title: launch.data.label }} close={close} />}
    {(dialog === 'leave' || dialog === 'stop' || dialog === 'resume' || dialog === 'reload' || dialog === 'deleteLoop') &&
      <MessageDialog open dark={dark} size="md" tone="warning" onClose={close}
        title={dialog === 'deleteLoop' ? w('clearLoop') : dialog === 'stop' ? w('confirmStop') :
          dialog === 'resume' ? w('confirmResume') : t('unsaved')}
        description={dialog === 'resume' ? w('revision') + ' ' + base.previousVersion : undefined} cancelLabel={t('cancel')}
        confirm={{ label: t('confirm'), onClick: () => {
          close()
          if (dialog === 'deleteLoop') removeSelected()
          else if (dialog === 'leave') leave()
          else execute.mutate(dialog === 'stop' ? 'deactivate' : dialog)
        } }} />}
  </div>
}
