import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { queryRecords, RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { calendarFormats } from '../ui/calendar-values'
import { CardComments, useCommentDraft, type CardComment } from '../ui/card/CardComments'
import { commentFormat, formattedBody, messageBody, withinFormatLimit } from '../ui/card/comment-format'
import { frameLabels } from '../ui/card/card-frame-labels'
import { Alert } from '../ui/feedback/Feedback'
import { localDateTime } from './field-display'
import { usePersonalLabels } from './Personal'
import { PreferencesContext } from './preferences'
import { Actor } from './Presence'
import { Download } from './RecordFile'
import { quiet, type Screen, useLabels, useSubject } from './runtime'

const comment = z.object({
  id: z.guid(), text: z.string(), format: commentFormat.optional(), authorId: z.guid().optional(), createdAt: z.iso.datetime({ offset: true }),
  replyTo: z.guid().optional(), mentions: z.guid().array().optional(), attachments: z.guid().array().optional(),
}).refine(({ text, format }) => {
  if (!format?.length) return true
  const size = Array.from(text).length
  return format.every(({ from, to }, i) => from >= (format[i - 1]?.to ?? 0) && from < to && to <= size)
})
const comments = z.object({ items: comment.array(), nextCursor: z.string().min(1).optional() })
const receipt = z.object({ id: z.guid() })

export function Discussion({ dark, schema, id, csrfToken, focusComments, onDiscussionDenied }: Screen & {
  id: string; focusComments?: string; onDiscussionDenied?: (denied: boolean) => void
}) {
  const { t, action, problem } = useLabels(dark)
  const { t: p, locale } = usePersonalLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const subject = useSubject()
  const client = useQueryClient()
  const path = 'records/' + schema.object + '/' + id + '/comments'
  const key = ['crm', 'activity', path]
  const [target, seek] = useState(focusComments)
  const [lookupError, setLookupError] = useState<unknown>()
  const thread = useRef<HTMLDivElement>(null)
  const staged = useRef(new WeakMap<File, string>())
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
    const node = thread.current?.querySelector<HTMLElement>('#comment-' + target)
    if (node) {
      node.focus({ preventScroll: true })
      node.scrollIntoView?.({ block: 'nearest' })
      seek(undefined)
    } else if (list.hasNextPage) void list.fetchNextPage()
  }, [target, list.data, list.isFetching, list.isError, list.hasNextPage, list.fetchNextPage])

  const post = useMutation({
    ...quiet,
    mutationFn: async (message: CardComment) => {
      // Retry an unchanged draft with the same comment ID and upload receipts.
      const attachments: string[] = []
      for (const file of message.files) {
        let uploaded = staged.current.get(file)
        if (!uploaded) {
          const query = new URLSearchParams({ object: schema.object, recordId: id, field: '$comment', name: file.name })
          uploaded = receipt.parse(await request('attachments?' + query, { method: 'POST', body: file, csrfToken })).id
          staged.current.set(file, uploaded)
        }
        attachments.push(uploaded)
      }
      const { text, format, mentions } = messageBody(message.body)
      await request(path, { method: 'POST', csrfToken, body: {
        id: message.id, text, format: format.length ? format : undefined, replyTo: message.replyTo,
        mentions: mentions.length ? mentions : undefined,
        attachments: attachments.length ? attachments : undefined,
      } })
    },
    onSuccess(_, message) {
      staged.current = new WeakMap()
      void client.invalidateQueries({ queryKey: key })
      if (message.files.length) void client.invalidateQueries({ queryKey: ['crm', 'files', schema.object, id] })
    },
  })
  const composer = useCommentDraft(post.mutateAsync)
  const { text, format, mentions } = messageBody(composer.draft.body)
  const conflict = post.error instanceof RecordRequestError && post.error.status === 409
  const denied = list.error instanceof RecordRequestError && [401, 403, 404].includes(list.error.status)
  useEffect(() => onDiscussionDenied?.(denied), [denied, onDiscussionDenied])
  const maxFiles = 20
  const overLimit = new TextEncoder().encode(text).byteLength > 16384 || composer.draft.files.length > maxFiles || mentions.length > 50
  const formatExceeded = !withinFormatLimit(format)
  const disabled = conflict || overLimit || formatExceeded || (!text.trim() && !composer.draft.files.length)
  const button = { ...action, size: 'md' } as const
  const messages = list.data?.pages.flatMap(page => page.items).reverse() ?? []
  // Reserve the real composer height during the first read. Keep input,
  // focus and submission unavailable until this thread is accessible.
  return <div ref={thread} className="contents" inert={list.isPending} aria-hidden={list.isPending || undefined}>
    {(list.isError || conflict) && <>
      <Alert dark={dark} tone="error" title={conflict ? p('messageConflict') : problem(list.error)} />
      <ButtonControl label={conflict ? t('reload') : t('retry')} appearance={button} disabled={list.isFetching}
        onClick={async () => {
          const next = await list.refetch()
          if (conflict && next.isSuccess) {
            staged.current = new WeakMap()
            composer.resetRetry()
            post.reset()
          }
        }} />
    </>}
    {target && list.isSuccess && !list.isFetching && !list.hasNextPage &&
      !messages.some(item => item.id === target) && <Alert dark={dark} tone="error" title={p('noComment')} />}
    {overLimit && <Alert dark={dark} tone="error" title={p('commentLimit')} />}
    {formatExceeded && <Alert dark={dark} tone="error" title={p('commentFormatLimit')} />}
    {!!lookupError && <Alert dark={dark} tone="error" title={problem(lookupError)} />}
    {(list.data || list.isPending) && !denied && <CardComments composer={composer} t={frameLabels[locale]} dark={dark}
      date={at => calendarFormats[locale].display(localDateTime(new Date(at).toISOString(), timeZone))}
      sendDisabled={disabled} maxFiles={maxFiles} sendError={post.error ? problem(post.error) : undefined}
      onJump={seek} earlier={list.hasNextPage && <ButtonControl label={t('more')} appearance={button}
        disabled={list.isFetching} onClick={() => void list.fetchNextPage()} />}
      people={async (query, signal) => {
        setLookupError(undefined)
        try {
          const page = await queryRecords('User', { fields: ['name'], search: query || undefined,
            includeAvatar: false, includeCover: false, limit: 100 }, csrfToken, signal)
          return page.items.map(user => ({ id: user.id, label: typeof user.values.name === 'string' ? user.values.name : p('person') }))
        } catch (error) {
          if (!signal.aborted) setLookupError(error)
          return []
        }
      }}
      messages={messages.map(item => ({
        id: item.id, at: Date.parse(item.createdAt), replyTo: item.replyTo, own: !!subject && item.authorId === subject,
        author: <Actor dark={dark} id={item.authorId} fallback={p('person')} />, replyLabel: item.text || p('attachmentOnly'),
        ...(item.format?.length ? { body: formattedBody(item.text, item.format) } : { content: item.text }),
        mentions: !!item.mentions?.length && item.mentions.map(user =>
          <Actor key={user} dark={dark} id={user} fallback={p('person')} mention />),
        attachments: item.attachments?.map(file => <Download key={file} dark={dark} id={file} />),
      }))} />}
  </div>
}
