import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useContext, useState } from 'react'
import { z } from 'zod'
import { queryAttachmentTree, queryCardTasks, RecordRequestError, recordRow, request, type RecordProjection } from '../records'
import { ActionMenu } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { ButtonControl } from '../ui/ActionControls'
import { calendarFormats } from '../ui/calendar-values'
import { Activity as CardActivity } from '../ui/card/CardBody'
import { CardFiles, type RenderFile } from '../ui/card/CardFiles'
import { CardSection } from '../ui/card/CardSection'
import { CardTasks } from '../ui/card/CardTasks'
import { frameLabels } from '../ui/card/card-frame-labels'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import type { RelationRecord } from '../ui/RelationControl'
import { RecordTitleLink } from '../ui/records/RecordTable'
import { Choice } from './BuilderFields'
import { Discussion } from './Discussion'
import { People } from './People'
import { usePersonalLabels } from './Personal'
import { Actor } from './Presence'
import { PreferencesContext } from './preferences'
import { catalogQuery, quiet, schemaQuery, type Screen, useLabels, useSubject } from './runtime'
import { display, label } from './schema'
import { localDateTime, useFieldDisplay } from './field-display'
import { canPlanTaskField, subtaskInitial } from './task-model'
import { taskCompletion, useTaskToggle } from './task-completion'
import { usePageRights } from './page-rights'
import { taskIssueText } from './TaskPlanReview'
import { TaskTransitionAlert } from './TaskTransitionAlert'
import { TaskQuickEntry, useTaskEditor } from './TaskEditor'


type Props = Screen & {
  id: string; focusComments?: string; onOpen?: (object: string, id: string) => void
  row?: RecordProjection; canRelate?: boolean; disabled?: boolean
  onDiscussionDenied?: (denied: boolean) => void
}
type Widget = 'comments' | 'tasks' | 'history' | 'files'

const actions = ['create', 'update', 'delete', 'restore'] as const
const eventLabels: Record<string, string> = { create: 'created', update: 'changed', delete: 'deleted', restore: 'restored' }
const historyTarget = z.object({ object: z.string(), id: z.guid(), name: z.string().optional() })
const relationChange = z.object({
  removed: z.array(historyTarget), added: z.array(historyTarget),
  hiddenBefore: z.boolean().optional(), hiddenAfter: z.boolean().optional(),
})
const history = z.object({
  items: z.array(z.object({
    eventId: z.int(), action: z.enum(actions), actorId: z.guid().optional(),
    relationChanges: z.record(z.string(), relationChange).optional(),
    before: recordRow.shape.values, after: recordRow.shape.values, at: z.iso.datetime({ offset: true }),
  })), nextBefore: z.int().positive().optional(),
})

function useHistory(object: string, id: string, enabled: boolean, field = '$all', actorId?: string, event = '$all') {
  const path = 'records/' + object + '/' + id + '/history'
  return useInfiniteQuery({
    ...quiet, enabled, refetchOnMount: false, queryKey: ['crm', 'activity', path, field, actorId, event], initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => {
      const params = new URLSearchParams()
      if (field !== '$all') params.set('field', field)
      if (actorId) params.set('actorId', actorId)
      if (event !== '$all') params.set('action', event)
      if (pageParam) params.set('before', String(pageParam))
      return history.parse(await request(path + (params.size ? '?' + params : ''), { method: 'GET' }, signal))
    },
    getNextPageParam: page => page.nextBefore,
  })
}

function useTasks(object: string, id: string, csrfToken: string, enabled: boolean) {
  return useInfiniteQuery({
    ...quiet, enabled, refetchOnMount: false, queryKey: ['crm', 'tasks', object, id], initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => queryCardTasks({ object, id, csrfToken },
      { offset: pageParam, includeTotal: pageParam === 0 || undefined }, signal),
    getNextPageParam: page => page.nextOffset,
  })
}

function useFiles(object: string, id: string, csrfToken: string, enabled: boolean, path: Folder[] = [], field?: string) {
  return useInfiniteQuery({
    ...quiet, enabled, refetchOnMount: false, queryKey: ['crm', 'files', object, id, path, field], initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => queryAttachmentTree({ object, id, csrfToken },
      !path.length && !field && !pageParam ? { offset: 0, includeTotal: true } :
        { field, path: path.length ? path : undefined, offset: pageParam }, signal),
    getNextPageParam: page => page.nextOffset,
  })
}

// Share the first page with the panel, including across card size changes.
// Only the unfiltered feed contributes to History. Its cursor signals that
// more visible entries exist, without requiring an unbounded page walk.
export function useActivityCounts({ schema: { object }, row: { id }, csrfToken, version, tasksEnabled, historyEnabled }: {
  schema: { object: string }; row: { id: string }; csrfToken: string; version?: number
  tasksEnabled?: boolean; historyEnabled?: boolean
}) {
  const tasks = useTasks(object, id, csrfToken, !!version && !!tasksEnabled)
  const files = useFiles(object, id, csrfToken, !!version)
  const feed = useHistory(object, id, !!version && historyEnabled !== false)
  const entries = feed.data?.pages.reduce((n, page) => n + page.items.length, 0) ?? 0
  return {
    tasks: tasks.isPending ? null : tasks.isSuccess ? tasks.data.pages[0].total : undefined,
    files: files.isPending ? null : files.isSuccess ? files.data.pages[0].total : undefined,
    history: feed.isPending ? null : feed.isSuccess ? (feed.hasNextPage ? String(entries) + '+' : entries) : undefined,
    // A linked folder can be denied independently of the root.
    filesDenied: files.error instanceof RecordRequestError && files.error.status === 403,
  }
}

export function Activity(props: Props & { widget: Widget }) {
  // Administrative inputs in an embedded action must not stage a record edit.
  return <FieldSet usage="admin" layout="tile">
    {props.widget === 'files' ? <Files {...props} /> : props.widget === 'tasks' ? <Tasks {...props} /> :
      props.widget === 'history' ? <History {...props} /> : <Discussion key={props.schema.object + props.id} {...props} />}
  </FieldSet>
}

function RelationDetails({ change, multiple, onOpen, dark }: Pick<Props, 'dark' | 'onOpen'> & { multiple: boolean; change: z.infer<typeof relationChange> }) {
  const { t } = usePersonalLabels(dark)
  const counts = new Map<string, number>()
  for (const { name } of [...change.removed, ...change.added]) {
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const link = (target?: z.infer<typeof historyTarget>, hidden?: boolean) => {
    if (!target) return t(hidden ? 'historyHidden' : 'historyEmpty')
    const { object, id, name } = target
    const identity = object + ' · ' + id
    const title = !name ? identity : counts.get(name) === 1 ? name : name + ' · ' + identity
    return onOpen ? <RecordTitleLink href={'/crm/' + object + '/record/' + id} onOpen={() => onOpen(object, id)}>{title}</RecordTitleLink> : title
  }
  if (multiple) return <>
    {(['added', 'removed'] as const).map(group => change[group].length > 0 && <div key={group}>
      <strong>{t(group === 'added' ? 'historyAdded' : 'historyRemoved')}</strong>
      {change[group].map(target => <div key={target.object + target.id}>{link(target)}</div>)}
    </div>)}
  </>
  return <>{link(change.removed[0], change.hiddenBefore)} → {link(change.added[0], change.hiddenAfter)}</>
}

function History({ schema, id, dark, csrfToken, onOpen }: Props) {
  const { t, action, problem } = useLabels(dark)
  const { t: p, locale } = usePersonalLabels(dark)
  const formatValue = useFieldDisplay()
  const { timeZone } = useContext(PreferencesContext)
  const [actor, setActor] = useState<RelationRecord | null>(null)
  const [field, setField] = useState('$all')
  const [event, setEvent] = useState('$all')
  const list = useHistory(schema.object, id, true, field, actor?.id, event)
  const button = { ...action, size: 'md' } as const
  const items = list.isSuccess ? list.data.pages.flatMap(page => page.items) : []
  return <div className="grid gap-2 text-sm">
    <CardSection title={t('filter')} dark={dark}>
      <Choice dark={dark} label={p('filterField')} value={field} change={setField} items={['$all', ...Object.keys(schema.fields).filter(key => !schema.fields[key].schedule)]}
        display={name => name === '$all' ? p('allFields') : label(name, schema.fields[name])} />
      <Choice dark={dark} label={p('filterAction')} value={event} change={setEvent} items={['$all', ...actions]}
        display={key => key === '$all' ? p('allActions') : t(eventLabels[key])} />
      <People dark={dark} csrfToken={csrfToken} label={p('author')} value={actor} change={setActor} />
      <ButtonControl label={t('clear')} appearance={button}
        onClick={() => { setActor(null); setField('$all'); setEvent('$all') }} />
    </CardSection>
    {list.isError && <>
      <Alert dark={dark} tone="error" title={problem(list.error)} />
      <ButtonControl label={t('retry')} appearance={button} disabled={list.isFetching} onClick={() => void list.refetch()} />
    </>}
    {list.isSuccess && (!items.length ? <p>{t('empty')}</p> : <CardActivity
      dark={dark}
      date={at => calendarFormats[locale].display(localDateTime(new Date(at).toISOString(), timeZone))}
      items={items.map(item => {
        const changes = []
        for (const [name, field] of Object.entries(schema.fields)) {
          const change = item.relationChanges?.[name]
          if (change) {
            changes.push({ name, label: label(name, field),
              details: <RelationDetails change={change} multiple={field.multiple} dark={dark} onOpen={onOpen} /> })
            continue
          }
          if (display(field, item.before, name) === display(field, item.after, name)) continue
          changes.push({ name, label: label(name, field),
            details: <>{formatValue(field, item.before, name)} → {formatValue(field, item.after, name)}</> })
        }
        return {
          eventId: item.eventId, at: Date.parse(item.at), text: t(eventLabels[item.action]), changes,
          author: item.actorId && <Actor dark={dark} id={item.actorId} fallback={p('person')} />,
        }
      })} />)}
    {list.isSuccess && list.hasNextPage && <ButtonControl label={t('more')} appearance={button} disabled={list.isFetching} onClick={() => void list.fetchNextPage()} />}
  </div>
}

function Tasks({ schema, id, row, canRelate, disabled, csrfToken, dark, onOpen }: Props) {
  const { t, i18n, action, problem } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const { timeZone } = useContext(PreferencesContext)
  const tasks = useTasks(schema.object, id, csrfToken, true)
  const subject = useSubject()
  const pages = tasks.data?.pages ?? []
  const hasState = pages.some(page => page.items.some(task => typeof task.values.status === 'string'))
  const catalog = useQuery({ ...catalogQuery(subject, i18n.locale), enabled: !!canRelate || hasState, refetchOnMount: false })
  const actions = catalog.data?.items.find(entry => entry.object === 'Task')?.actions
  const child = schema.object === 'Task'
  const editable = hasState && !!actions?.includes('update')
  const taskSchema = useQuery({ ...schemaQuery(subject, 'Task', i18n.locale), enabled: editable && !child, refetchOnMount: false })
  const model = child ? schema : taskSchema.data
  const { rights, grants } = usePageRights(editable ? model : undefined, pages, csrfToken)
  const editor = useTaskEditor({ dark, csrfToken })
  const rows = new Map(pages.flatMap(page => page.items.map(task => [task.id, task] as const)))
  if (child) rows.delete(id)
  const toggle = useTaskToggle({ schema: model, csrfToken, show: editor.show,
    current: id => ({ row: rows.get(id), grant: grants.get(id) }) })
  const failure = rights.find(result => result.error)?.error ?? taskSchema.error ?? catalog.error
  const allowCreate = canRelate && actions?.includes('create') && actions.includes('relate') &&
    (child || actions.includes('update'))
  if (tasks.isError) return <>
    <Alert dark={dark} tone="error" title={problem(tasks.error)} />
    <ButtonControl label={t('retry')} appearance={action} disabled={tasks.isFetching} onClick={() => void tasks.refetch()} />
  </>
  if (!tasks.data) return null
  return <div className="grid gap-1">
    {editor.content}
    {toggle.failure && <TaskTransitionAlert {...toggle.failure} dark={dark} csrfToken={csrfToken}
      open={onOpen && (key => onOpen('Task', key))} />}
    {failure && <Alert dark={dark} tone="error" title={failure instanceof RecordRequestError && failure.issues.length ?
      taskIssueText(failure.issues, i18n) : problem(failure)} />}
    {allowCreate && row?.id === id && <div inert={disabled}>
      <TaskQuickEntry key={schema.object + id} dark={dark} csrfToken={csrfToken}
        initial={child ? subtaskInitial(row) : {}} taskContext={child ? undefined : { object: schema.object, id }} />
    </div>}
    <CardTasks key={schema.object + id} dark={dark} t={frameLabels[locale]} label={child ? i18n._('tasks.field.subtasks') : undefined}
      hierarchy={{
        completed: task => task.complete,
        toggleLabel: (task, expanded) => i18n._(expanded ? 'tasks.collapse' : 'tasks.expand') + ' ' + task.title,
      }}
      tasks={[...rows.values()].map(source => {
        const task = toggle.project(source)
        const { id, values, ruleStates, relationAccess } = task
        const visible = (field: string) => ruleStates?.[field]?.visible !== false
        const parent = visible('parentTask') && relationAccess?.parentTask?.canOpen !== false && values.parentTaskId
        const status = visible('status') && values.status
        const assignee = visible('assignee') && values.assigneeName
        const deadline = visible('deadline') && values.deadline
        const due = typeof deadline === 'string' ? Date.parse(deadline) : NaN
        const title = visible('name') && typeof values.name === 'string' ? values.name :
          visible('title') && typeof values.title === 'string' ? values.title : i18n._('tasks.untitled')
        const completion = status && model ? taskCompletion(model, task) : undefined
        const writable = editable && model && canPlanTaskField(model, source, grants.get(id), 'status')
        const menu = i18n._('tasks.actions') + ' · ' + title
        return {
          id, parentId: typeof parent === 'string' ? parent : undefined, title,
          completionLabel: completion && i18n._('tasks.' + completion.mode) + ' · ' + title,
          completionDisabled: disabled, completionPending: toggle.pending.has(id),
          onComplete: completion && (task.workflowTask ? !!task.workflowTask.runId : writable && completion.available) ? () => toggle.toggle({ id, version: task.version, status: completion.target }) : undefined,
          actions: !task.workflowTask && writable && completion?.canCancel && <ActionMenu label={menu} appearance={action}
            ellipsis trigger={<MoreButton ghost aria-label={menu} disabled={disabled || toggle.pending.has(id)} />}
            items={[{ id: 'cancelTask', label: i18n._('tasks.cancelTask'),
              onClick: () => toggle.toggle({ id, version: task.version, status: 'cancelled' }) }]} />,
          complete: status === 'completed', cancelled: status === 'cancelled', hasState: !!status,
          stage: typeof status === 'string' && ['open', 'in_progress', 'cancelled'].includes(status)
            ? i18n._('tasks.' + status) : undefined,
          assignee: typeof assignee === 'string' ? assignee : undefined,
          date: Number.isFinite(due) ? calendarFormats[locale].display(localDateTime(new Date(due).toISOString(), timeZone)) : undefined,
          onOpen: () => onOpen?.('Task', id),
        }
      })} />
    {tasks.hasNextPage && <ButtonControl appearance={action} label={t('more')} disabled={tasks.isFetching} onClick={() => void tasks.fetchNextPage()} />}
  </div>
}

type Folder = { object: string; id: string; field: string }
type FileBranch = { path: Folder[]; field?: string; prefix: string; render: RenderFile }
function Files({ schema, id, csrfToken, dark, branch }: Props & { branch?: FileBranch }) {
  const { t, action, problem, i18n } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = frameLabels[locale]
  const { path = [], field, prefix = id } = branch ?? {}
  const subject = useSubject()
  const object = path.at(-1)?.object ?? schema.object
  const nested = useQuery({ ...schemaQuery(subject, object, locale), enabled: object !== schema.object && !field,
    refetchOnMount: false })
  const source = object === schema.object ? schema : nested.data
  const catalog = useQuery({ ...catalogQuery(subject, locale), enabled: false })
  function folderName(key: string, fallback?: string) {
    const info = source?.fields[key]
    const caption = info && label(key, info)
    if (caption && caption !== key) return caption
    if (fallback && fallback !== key) return fallback
    const target = info?.targets?.length === 1 && info.targets[0]
    const related = target && catalog.data?.items.find(entry => entry.object === target)
    return related && (related.pluralLabel || related.label) || key
  }
  const files = useFiles(schema.object, id, csrfToken, true, path, field)
  function entries(render: RenderFile) {
    const feedback = (name: string, content: React.ReactNode) =>
      render({ kind: 'feedback', id: prefix + '/$feedback', name, content })
    if (files.isError) return feedback(problem(files.error), <>
      <Alert dark={dark} tone="error" title={problem(files.error)} />
      <ButtonControl label={t('retry')} appearance={action} disabled={files.isFetching} onClick={() => void files.refetch()} />
    </>)
    if (!files.data) return null
    if (branch && !files.data.pages[0].items.length) return feedback(labels('emptyFolder'),
      <p className="p-2 text-muted">{labels('emptyFolder')}</p>)
    return <>
      {files.data.pages.flatMap(page => page.items.map(item => {
        if (item.kind === 'file') return render({ ...item, id: prefix + '/' + item.id, href: '/api/web/attachments/' + item.id })
        const record = item.kind === 'record'
        const key = prefix + '/' + (record ? item.object + '/' + item.id : item.field)
        const name = record ? item.name || item.object : item.kind === 'comments' ? t('comments') : folderName(item.field, item.label)
        return render({ kind: item.kind, id: key, name,
          branch: <Files schema={schema} id={id} csrfToken={csrfToken} dark={dark} branch={{ render, prefix: key,
            path: record && field ? [...path, { object: item.object, id: item.id, field }] : path,
            field: record ? undefined : item.field }} /> })
      }))}
      {files.hasNextPage && feedback(t('more'), <ButtonControl appearance={action} label={t('more')}
        disabled={files.isFetching} onClick={() => void files.fetchNextPage()} />)}
    </>
  }
  if (branch) return entries(branch.render)
  if (files.isPending) return null
  return <CardFiles key={id} dark={dark} locale={locale} entries={entries}
    t={key => key === 'attachments' ? t('files') : labels(key)} />
}
