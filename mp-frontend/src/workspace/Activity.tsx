import { useInfiniteQuery } from '@tanstack/react-query'
import { useContext, useState } from 'react'
import { z } from 'zod'
import { queryAttachmentTree, queryCardTasks, recordRow, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { calendarFormats } from '../ui/calendar-values'
import { CardFiles, type RenderFile } from '../ui/card/CardFiles'
import { CardTasks } from '../ui/card/CardTasks'
import { frameLabels } from '../ui/card/card-frame-labels'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import type { RelationRecord } from '../ui/RelationControl'
import { Choice } from './BuilderFields'
import { Discussion } from './Discussion'
import { People } from './People'
import { usePersonalLabels } from './Personal'
import { Actor } from './Presence'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useLabels } from './runtime'
import { display, label } from './schema'
import { localDateTime, useFieldDisplay } from './field-display'

type Props = Screen & { id: string; focusComments?: string; onOpen?: (object: string, id: string) => void }
type Widget = 'comments' | 'tasks' | 'history' | 'files'

const actions = ['create', 'update', 'delete', 'restore'] as const
const eventLabels: Record<string, string> = { create: 'created', update: 'changed', delete: 'deleted', restore: 'restored' }
const history = z.object({
  items: z.array(z.object({
    eventId: z.int(), action: z.enum(actions), actorId: z.guid().optional(),
    before: recordRow.shape.values, after: recordRow.shape.values, at: z.string(),
  })), nextBefore: z.int().positive().optional(),
})

export function Activity(props: Props & { widget: Widget }) {
  // Administrative inputs in an embedded action must not stage a record edit.
  return <FieldSet usage="admin" layout="tile">
    {props.widget === 'files' ? <Files {...props} /> : props.widget === 'tasks' ? <Tasks {...props} /> :
      props.widget === 'history' ? <History {...props} /> : <Discussion key={props.schema.object + props.id} {...props} />}
  </FieldSet>
}

function History({ schema, id, dark, csrfToken }: Props) {
  const { t, i18n, action, problem } = useLabels(dark)
  const { t: p } = usePersonalLabels(dark)
  const formatValue = useFieldDisplay()
  const { timeZone } = useContext(PreferencesContext)
  const [actor, setActor] = useState<RelationRecord | null>(null)
  const [field, setField] = useState('$all')
  const [event, setEvent] = useState('$all')
  const path = 'records/' + schema.object + '/' + id + '/history'
  const list = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'activity', path, field, actor?.id, event], initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => {
      const params = new URLSearchParams()
      if (field !== '$all') params.set('field', field)
      if (actor) params.set('actorId', actor.id)
      if (event !== '$all') params.set('action', event)
      if (pageParam) params.set('before', String(pageParam))
      return history.parse(await request(path + (params.size ? '?' + params : ''), { method: 'GET' }, signal))
    },
    getNextPageParam: page => page.nextBefore,
  })
  const button = { ...action, size: 'md' } as const
  return <div className="grid gap-2 p-2 text-sm">
    <details>
      <summary className="cursor-pointer">{t('filter')}</summary>
      <Choice dark={dark} label={p('filterField')} value={field} change={setField} items={['$all', ...Object.keys(schema.fields)]}
        display={name => name === '$all' ? p('allFields') : label(name, schema.fields[name])} />
      <Choice dark={dark} label={p('filterAction')} value={event} change={setEvent} items={['$all', ...actions]}
        display={key => key === '$all' ? p('allActions') : t(eventLabels[key])} />
      <People dark={dark} csrfToken={csrfToken} label={p('author')} value={actor} change={setActor} />
      <ButtonControl label={t('clear')} appearance={button}
        onClick={() => { setActor(null); setField('$all'); setEvent('$all') }} />
    </details>
    {list.isError && <>
      <Alert dark={dark} tone="error" title={problem(list.error)} />
      <ButtonControl label={t('retry')} appearance={button} disabled={list.isFetching} onClick={() => void list.refetch()} />
    </>}
    {list.data?.pages.map((page, index) => <div key={index} className="divide-y divide-divider">
      {page.items.map(item => <article key={item.eventId} className="py-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong>{t(eventLabels[item.action])}</strong>
          {item.actorId && <Actor id={item.actorId} fallback={p('person')} />}
          <time className="text-xs text-muted" dateTime={item.at}>{new Date(item.at).toLocaleString(i18n.locale, { timeZone })}</time>
        </div>
        {Object.entries(schema.fields).map(([name, field]) => {
          if (display(field, item.before, name) === display(field, item.after, name)) return null
          const old = formatValue(field, item.before, name)
          const next = formatValue(field, item.after, name)
          return <p key={name} className="wrap-anywhere">{label(name, field)} · {old} → {next}</p>
        })}
      </article>)}
      {!page.items.length && index === 0 && <p>{t('empty')}</p>}
    </div>)}
    {list.hasNextPage && <ButtonControl label={t('more')} appearance={button} disabled={list.isFetching} onClick={() => void list.fetchNextPage()} />}
  </div>
}

function Tasks({ schema, id, csrfToken, dark, onOpen }: Props) {
  const { t, i18n, action, problem } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const { timeZone } = useContext(PreferencesContext)
  const tasks = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'tasks', schema.object, id], initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => queryCardTasks({ object: schema.object, id, csrfToken }, { offset: pageParam }, signal),
    getNextPageParam: page => page.nextOffset,
  })
  if (tasks.isError) return <>
    <Alert dark={dark} tone="error" title={problem(tasks.error)} />
    <ButtonControl label={t('retry')} appearance={action} disabled={tasks.isFetching} onClick={() => void tasks.refetch()} />
  </>
  if (!tasks.data) return null
  const rows = new Map(tasks.data.pages.flatMap(page => page.items.map(task => [task.id, task] as const)))
  return <div className="grid gap-1">
    <CardTasks dark={dark} t={frameLabels[locale]} tasks={[...rows.values()].map(({ id, values, ruleStates }) => {
      const visible = (field: string) => ruleStates?.[field]?.visible !== false
      const status = visible('status') && values.status
      const assignee = visible('assignee') && values.assigneeName
      const deadline = visible('deadline') && values.deadline
      const due = typeof deadline === 'string' ? Date.parse(deadline) : NaN
      return {
        id, title: visible('name') && typeof values.name === 'string' ? values.name :
          visible('title') && typeof values.title === 'string' ? values.title : id,
        complete: status === 'completed',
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
  const files = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'files', schema.object, id, path, field], initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => queryAttachmentTree({ object: schema.object, id, csrfToken },
      { field, path: path.length ? path : undefined, offset: pageParam }, signal),
    getNextPageParam: page => page.nextOffset,
  })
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
        const name = record ? item.name || item.object : item.kind === 'comments' ? t('comments') : item.label || item.field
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
