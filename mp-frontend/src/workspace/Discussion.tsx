import { IconAt, IconCornerUpLeft, IconX } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { useDraftGuard } from '../unsaved'
import { ButtonControl } from '../ui/ActionControls'
import { AttachmentControl } from '../ui/AttachmentControl'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import type { RelationRecord } from '../ui/RelationControl'
import { TextareaControl } from '../ui/ValueControls'
import { People } from './People'
import { usePersonalLabels } from './Personal'
import { Actor } from './Presence'
import { Download } from './RecordFile'
import { quiet, type Screen, useLabels } from './runtime'

const comment = z.object({
  id: z.guid(), text: z.string(), authorId: z.guid().optional(), createdAt: z.string(),
  replyTo: z.guid().optional(), mentions: z.guid().array().optional(), attachments: z.guid().array().optional(),
})
const comments = z.object({ items: comment.array(), nextCursor: z.string().min(1).optional() })
const receipt = z.object({ id: z.guid() })

export function Discussion({ dark, schema, id, csrfToken, focusComments }: Screen & { id: string; focusComments?: string }) {
  const { t, i18n, action, problem, primary } = useLabels(dark)
  const { t: p } = usePersonalLabels(dark)
  const client = useQueryClient()
  const path = 'records/' + schema.object + '/' + id + '/comments'
  const key = ['crm', 'activity', path]
  const [text, write] = useState('')
  const [reply, replyTo] = useState<string>()
  const [files, attach] = useState<File[]>([])
  const [mentions, mention] = useState<RelationRecord[]>([])
  const [showPeople, toggle] = useState(false)
  const [target, seek] = useState(focusComments)
  const composer = useRef<HTMLDivElement>(null)
  const articles = useRef(new Map<string, HTMLElement>())
  const staged = useRef(new WeakMap<File, string>())
  const pending = useRef<{ id: string; signature: string }>(undefined)
  useDraftGuard(!!text || !!mentions.length || !!files.length)
  const list = useInfiniteQuery({
    ...quiet, queryKey: key, initialPageParam: '',
    queryFn: async ({ signal, pageParam }) => comments.parse(await request(
      path + (pageParam ? '?before=' + encodeURIComponent(pageParam) : ''), { method: 'GET' }, signal)),
    getNextPageParam: (page, _pages, _last, cursors) =>
      page.nextCursor && !cursors.includes(page.nextCursor) ? page.nextCursor : undefined,
  })
  useEffect(() => seek(focusComments), [focusComments])
  useEffect(() => {
    if (!target || list.isFetching || list.isError) return
    const node = articles.current.get(target)
    if (node) {
      node.focus({ preventScroll: true })
      node.scrollIntoView?.({ block: 'nearest' })
      seek(undefined)
    } else if (list.hasNextPage) void list.fetchNextPage()
  }, [target, list.data, list.isFetching, list.isError, list.hasNextPage, list.fetchNextPage])

  const post = useMutation({
    ...quiet,
    mutationFn: async () => {
      // A failure can happen after one upload, or after the comment committed.
      // Keep every confirmed receipt and retry an identical body with its UUID.
      const attachments: string[] = []
      for (const file of files) {
        let uploaded = staged.current.get(file)
        if (!uploaded) {
          const query = new URLSearchParams({ object: schema.object, recordId: id, field: '$comment', name: file.name })
          uploaded = receipt.parse(await request('attachments?' + query, { method: 'POST', body: file, csrfToken })).id
          staged.current.set(file, uploaded)
        }
        attachments.push(uploaded)
      }
      const payload = {
        text, replyTo: reply, mentions: mentions.length ? mentions.map(person => person.id) : undefined,
        attachments: attachments.length ? attachments : undefined,
      }
      const signature = JSON.stringify(payload)
      if (pending.current?.signature !== signature) pending.current = { id: crypto.randomUUID(), signature }
      await request(path, { method: 'POST', csrfToken, body: { id: pending.current.id, ...payload } })
    },
    onSuccess() {
      pending.current = undefined
      staged.current = new WeakMap()
      write('')
      replyTo(undefined)
      attach([])
      mention([])
      toggle(false)
      void client.invalidateQueries({ queryKey: key })
      if (files.length) void client.invalidateQueries({ queryKey: ['crm', 'files', schema.object, id] })
    },
  })

  const conflict = post.error instanceof RecordRequestError && post.error.status === 409
  const overLimit = new TextEncoder().encode(text).byteLength > 16384 || files.length > 20 || mentions.length > 50
  const disabled = conflict || post.isPending || overLimit || (!text.trim() && !files.length)
  const parent = reply && list.data?.pages.flatMap(page => page.items).find(item => item.id === reply)
  const button = { ...action, size: 'md' } as const
  return <div className="grid min-w-0 gap-2 p-2 text-sm">
    {(list.isError || conflict) && <>
      <Alert dark={dark} tone="error" title={conflict ? p('messageConflict') : problem(list.error)} />
      <ButtonControl label={conflict ? t('reload') : t('retry')} appearance={button} disabled={list.isFetching}
        onClick={async () => {
          const next = await list.refetch()
          if (conflict && next.isSuccess) {
            pending.current = undefined
            staged.current = new WeakMap()
            post.reset()
          }
        }} />
    </>}
    {post.isError && !conflict && <Alert dark={dark} tone="error" title={problem(post.error)} />}
    {list.data && <div ref={composer} className="grid min-w-0 gap-1">
      {reply && <div className="flex items-center gap-1">
        <span className="min-w-0 flex-1 truncate">{p('replying')} · {parent && (parent.text || p('attachmentOnly'))}</span>
        <ButtonControl label={p('cancelReply')} appearance={button} iconOnly leading={<IconX />}
          disabled={post.isPending} onClick={() => replyTo(undefined)} />
      </div>}
      <div onKeyDown={event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || !(event.target instanceof HTMLTextAreaElement)) return
        event.preventDefault()
        if (!disabled && !event.repeat) post.mutate()
      }}>
        <CrmField standalone dark={dark} fieldType="long_text" widthUnits="full" label={t('write')} disabled={post.isPending}
          description={p('commentShortcut')} issue={overLimit ? p('commentLimit') : undefined}>
          {control => <TextareaControl {...control} placeholder={t('write')} autoRows={3} value={text} onValueChange={write} />}
        </CrmField>
      </div>
      {(showPeople || !!mentions.length) && <People dark={dark} csrfToken={csrfToken} label={p('mentionPeople')}
        multiple value={mentions} change={mention} disabled={post.isPending} />}
      <div className="flex items-center gap-1">
        <CrmField standalone dark={dark} fieldType="files" widthUnits="full" label={p('addFile')} disabled={post.isPending} hideLabel>
          {control => <AttachmentControl {...control} value={files} iconOnly={!files.length} removeLabel={t('remove')} onValueChange={attach} />}
        </CrmField>
        {!mentions.length && <ButtonControl label={p('mentionPeople')} iconOnly leading={<IconAt />} appearance={button}
          disabled={post.isPending} aria-expanded={showPeople} onClick={() => toggle(!showPeople)} />}
        <ButtonControl label={t('post')} appearance={{ ...primary, size: 'md' }} disabled={disabled} onClick={() => post.mutate()} />
      </div>
    </div>}
    {target && list.isSuccess && !list.isFetching && !list.hasNextPage &&
      !list.data.pages.some(page => page.items.some(item => item.id === target)) && <Alert dark={dark} tone="error" title={p('noComment')} />}
    {list.data?.pages.map((page, index) => <div key={index} className="divide-y divide-divider">
      {page.items.map(item => <article key={item.id} tabIndex={-1} ref={node => {
        if (node) articles.current.set(item.id, node)
        else articles.current.delete(item.id)
      }} className="grid gap-1 rounded-md p-2 focus:bg-elevated focus:outline-1 focus:outline-accent">
        <div className="flex flex-wrap items-center gap-2">
          {item.authorId && <Actor id={item.authorId} fallback={p('person')} />}
          <time className="text-xs text-muted" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString(i18n.locale)}</time>
          <ButtonControl label={p('replyAction')} appearance={button} iconOnly leading={<IconCornerUpLeft />} disabled={post.isPending}
            onClick={() => { replyTo(item.id); composer.current?.querySelector('textarea')?.focus() }} />
        </div>
        {item.replyTo && <ButtonControl label={p('showParent')} appearance={button} onClick={() => seek(item.replyTo)} />}
        {!!item.mentions?.length && <div className="flex flex-wrap gap-1 text-muted">
          {item.mentions.map(user => <span className="inline-flex min-w-0" key={user}>@<Actor id={user} fallback={p('person')} /></span>)}
        </div>}
        <p className="whitespace-pre-wrap wrap-anywhere">{item.text}</p>
        {item.attachments?.map(file => <Download key={file} id={file} />)}
      </article>)}
      {!page.items.length && index === 0 && <p>{t('empty')}</p>}
    </div>)}
    {list.hasNextPage && <ButtonControl label={t('more')} appearance={button} disabled={list.isFetching} onClick={() => void list.fetchNextPage()} />}
  </div>
}
