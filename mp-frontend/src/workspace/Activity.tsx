import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { z } from 'zod'
import { queryAttachmentTree, queryCardTasks, recordRow, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { CrmField } from '../ui/CrmField'
import { TextareaControl } from '../ui/ValueControls'
import { FieldSet } from '../ui/field-presentation'
import { quiet, type Screen, useLabels } from './runtime'
import { display, label } from './schema'

type Props = Screen & { id: string; onOpen?: (object: string, id: string) => void }
type Widget = 'comments' | 'tasks' | 'history' | 'files'

const comments = z.object({
  items: z.array(z.object({ id: z.guid(), text: z.string(), createdAt: z.string(), attachments: z.guid().array().optional() })),
  nextCursor: z.string().optional(),
})
const history = z.object({
  items: z.array(z.object({
    eventId: z.int(), action: z.enum(['create', 'update', 'delete', 'restore', 'purge']),
    before: recordRow.shape.values, after: recordRow.shape.values, at: z.string(),
  })), nextBefore: z.int().optional(),
})

export function Activity(props: Props & { widget: Widget }) {
  // Administrative inputs in an embedded action must not stage a record edit.
  return <FieldSet usage="admin" layout="tile">
    {props.widget === 'files' ? <Files {...props} /> : props.widget === 'tasks' ? <Tasks {...props} /> : <Feed {...props} />}
  </FieldSet>
}

function Feed({ schema, id, dark, csrfToken, widget }: Props & { widget: Widget }) {
  const { t, i18n, action, problem, primary } = useLabels(dark)
  const client = useQueryClient()
  const path = 'records/' + schema.object + '/' + id + '/' + widget
  const key = ['crm', 'activity', path]
  const [text, write] = useState('')
  const pending = useRef<{ id: string; text: string }>(undefined)
  const list = useInfiniteQuery({
    ...quiet, queryKey: key, initialPageParam: '',
    queryFn: async ({ signal, pageParam }) => {
      const data = await request(path + (pageParam ? '?before=' + encodeURIComponent(pageParam) : ''), { method: 'GET' }, signal)
      return widget === 'comments' ? { comments: comments.parse(data) } : { history: history.parse(data) }
    },
    getNextPageParam: page => page.comments?.nextCursor ?? page.history?.nextBefore?.toString(),
  })
  const post = useMutation({
    mutationFn: async () => {
      if (pending.current?.text !== text) pending.current = { id: crypto.randomUUID(), text }
      return request(path, { method: 'POST', csrfToken, body: pending.current })
    },
    onSuccess() {
      pending.current = undefined
      write('')
      void client.invalidateQueries({ queryKey: key })
    },
  })
  const eventLabels = { create: 'created', update: 'changed', delete: 'deleted', restore: 'restored', purge: 'purged' }
  const time = (stamp: string) => <time className="text-xs text-muted" dateTime={stamp}>{new Date(stamp).toLocaleString(i18n.locale)}</time>
  return <div className="grid gap-2 p-2 text-sm">
    {(list.isError || post.isError) && <Alert dark={dark} tone="error" title={problem(list.error ?? post.error)} />}
    {widget === 'comments' && list.data && <>
      <CrmField standalone dark={dark} fieldType="long_text" widthUnits="full" label={t('write')} disabled={post.isPending}>
        {control => <TextareaControl {...control} placeholder={t('write')} autoRows={3} value={text} onValueChange={write} />}
      </CrmField>
      <ButtonControl label={t('post')} appearance={{ ...primary, size: 'md' }} disabled={post.isPending || !text.trim()} onClick={() => post.mutate()} />
    </>}
    {list.data?.pages.map((page, index) => <div key={index} className="divide-y divide-divider">
      {page.comments?.items.map(item => <article key={item.id} className="py-2">
        {time(item.createdAt)}<p className="whitespace-pre-wrap wrap-anywhere">{item.text}</p>
        {item.attachments?.map(key => <a className="block underline" key={key} href={'/api/web/attachments/' + key}>{t('download')}</a>)}
      </article>)}
      {page.history?.items.map(item => <article key={item.eventId} className="py-2">
        <strong>{t(eventLabels[item.action])}</strong> {time(item.at)}
        {Object.entries(schema.fields).map(([name, field]) => {
          const old = display(field, item.before, name)
          const next = display(field, item.after, name)
          return old !== next && <p key={name} className="wrap-anywhere">{label(name, field)} · {old} → {next}</p>
        })}
      </article>)}
      {!page.comments?.items.length && !page.history?.items.length && <p>{t('empty')}</p>}
    </div>)}
    {list.hasNextPage && <ButtonControl label={t('more')} appearance={action} disabled={list.isFetching} onClick={() => void list.fetchNextPage()} />}
  </div>
}

function Tasks({ schema, id, csrfToken, dark, onOpen }: Props) {
  const { t, action, problem } = useLabels(dark)
  const tasks = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'tasks', schema.object, id], initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => queryCardTasks({ object: schema.object, id, csrfToken }, { offset: pageParam }, signal),
    getNextPageParam: page => page.nextOffset,
  })
  if (tasks.isError) return <Alert dark={dark} tone="error" title={problem(tasks.error)} />
  return <div className="grid gap-1">
    {tasks.data?.pages.flatMap(page => page.items.map(task =>
      <ButtonControl key={task.id} label={String(task.values.name ?? task.values.title ?? task.id)} appearance={action}
        onClick={() => onOpen?.('Task', task.id)} />))}
    {tasks.data?.pages[0]?.items.length === 0 && <p className="p-2 text-muted">{t('empty')}</p>}
    {tasks.hasNextPage && <ButtonControl appearance={action} label={t('more')} onClick={() => void tasks.fetchNextPage()} />}
  </div>
}

type Folder = { object: string; id: string; field: string }
function Files({ schema, id, csrfToken, dark, path = [], field }: Props & { path?: Folder[]; field?: string }) {
  const { t, action, problem } = useLabels(dark)
  const [open, expand] = useState<string>()
  const files = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'files', schema.object, id, path, field], initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => queryAttachmentTree({ object: schema.object, id, csrfToken },
      { field, path: path.length ? path : undefined, offset: pageParam }, signal),
    getNextPageParam: page => page.nextOffset,
  })
  if (files.isError) return <Alert tone="error" dark={dark} title={problem(files.error)} />
  return <div className="grid gap-1 ps-2 text-sm">
    {files.data?.pages.flatMap(page => page.items.map(item => {
      if (item.kind === 'file') return <a className="truncate p-1 underline" key={item.id} href={'/api/web/attachments/' + item.id}>{item.name}</a>
      const record = item.kind === 'record'
      const key = record ? item.object + item.id : item.field
      const title = record ? item.name || item.object : item.kind === 'comments' ? t('comments') : item.label || key
      return <div key={key}>
        <ButtonControl appearance={action} label={title} aria-expanded={open === key} onClick={() => expand(open === key ? undefined : key)} />
        {open === key && <Files schema={schema} id={id} csrfToken={csrfToken} dark={dark}
          path={record && field ? [...path, { object: item.object, id: item.id, field }] : path} field={record ? undefined : item.field} />}
      </div>
    }))}
    {files.data?.pages[0]?.items.length === 0 && <p className="p-2 text-muted">{t('empty')}</p>}
    {files.hasNextPage && <ButtonControl appearance={action} label={t('more')} onClick={() => void files.fetchNextPage()} />}
  </div>
}
