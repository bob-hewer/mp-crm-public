import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { queryRecords, RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { calendarFormats } from '../ui/calendar-values'
import { CardComments, CommentEditor, useCommentDraft, type CardComment } from '../ui/card/CardComments'
import { commentFormat, formattedBody, messageBody, withinFormatLimit } from '../ui/card/comment-format'
import { frameLabels } from '../ui/card/card-frame-labels'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { localDateTime } from './field-display'
import { usePersonalLabels } from './Personal'
import { PreferencesContext } from './preferences'
import { Actor } from './Presence'
import { Download } from './RecordFile'
import { quiet, type Screen, useLabels, useSubject } from './runtime'

const comment = z.object({
  id: z.guid(), version: z.int().positive(), text: z.string(), format: commentFormat.optional(), authorId: z.guid().optional(), createdAt: z.iso.datetime({ offset: true }),
  canEdit: z.boolean().optional(), canDelete: z.boolean().optional(), deleted: z.boolean().optional(),
  replyTo: z.guid().optional(), mentions: z.guid().array().optional(), attachments: z.guid().array().optional(),
}).refine(({ text, format }) => {
  if (!format?.length) return true
  const size = Array.from(text).length
  return format.every(({ from, to }, i) => from >= (format[i - 1]?.to ?? 0) && from < to && to <= size)
})
const comments = z.object({ canComment: z.boolean(), canAttach: z.boolean(), items: comment.array(), nextCursor: z.string().min(1).optional() })
type Comment = z.infer<typeof comment>
type Change = { kind: 'edit'; item: Comment; draft: ReturnType<typeof messageBody> } | { kind: 'delete'; item: Comment }

const receipt = z.object({ id: z.guid() })

export function Discussion({ dark, schema, id, csrfToken, focusComments, onDiscussionDenied }: Screen & {
  id: string; focusComments?: string; onDiscussionDenied?: (denied: boolean) => void
}) {
  const { t, action, problem } = useLabels(dark)
  const { t: p, locale } = usePersonalLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const frame = frameLabels[locale]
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
  const [change, setChange] = useState<Change>()
  const update = useMutation({
    ...quiet,
    mutationFn: async (change: Change) => {
      const { item } = change
      if (change.kind === 'delete') {
        await request(path + '/' + item.id + '?version=' + item.version, { method: 'DELETE', csrfToken })
        return
      }
      const { draft } = change
      await request(path + '/' + item.id, { method: 'PATCH', csrfToken, body: {
        version: item.version, text: draft.text, format: draft.format.length ? draft.format : undefined,
      } })
    },
    onSuccess(_, change) {
      setChange(undefined)
      if (change.kind === 'delete') void client.invalidateQueries({ queryKey: ['crm', 'files', schema.object, id] })
    },
    onSettled() { void client.invalidateQueries({ queryKey: key }) },
  })
  const composer = useCommentDraft(post.mutateAsync)
  const { text, format, mentions } = messageBody(composer.draft.body)
  const conflict = post.error instanceof RecordRequestError && post.error.status === 409
  const denied = list.error instanceof RecordRequestError && [401, 403, 404].includes(list.error.status)
  useEffect(() => onDiscussionDenied?.(denied), [denied, onDiscussionDenied])
  const maxFiles = 20
  const overLimit = new TextEncoder().encode(text).byteLength > 16384 || composer.draft.files.length > maxFiles || mentions.length > 50
  const formatExceeded = !withinFormatLimit(format)
  const canComment = list.data?.pages[0]?.canComment ?? false
  const canAttach = list.data?.pages[0]?.canAttach ?? false
  const disabled = !canComment || (!canAttach && composer.draft.files.length > 0) || conflict || overLimit || formatExceeded || (!text.trim() && !composer.draft.files.length)
  const button = { ...action, size: 'md' } as const
  const messages = list.data?.pages.flatMap(page => page.items).reverse() ?? []
  const edit = change?.kind === 'edit' ? change : undefined
  const current = change && messages.find(item => item.id === change.item.id)
  const outdated = edit && current?.version !== edit.item.version ||
    update.error instanceof RecordRequestError && update.error.status === 409
  const editIssue = outdated ? p('commentChanged') :
    edit && new TextEncoder().encode(edit.draft.text).byteLength > 16384 ? p('commentLimit') :
      edit && !withinFormatLimit(edit.draft.format) ? p('commentFormatLimit') : undefined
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
    {change?.kind === 'delete' && current?.canDelete && canComment && !denied &&
      <MessageDialog open dark={dark} tone="error" title={frame('confirmDeleteComment')} description={frame('keepReplies')}
        onClose={() => setChange(undefined)} cancelLabel={frame('cancel')} busy={update.isPending}
        error={update.error ? problem(update.error) : undefined}
        confirm={{ label: frame('deleteComment'), onClick: () => update.mutate(change) }} />}
    {edit && current?.canEdit && canComment && !denied &&
      <CommentEditor dark={dark} t={frame} initial={formattedBody(edit.item.text, edit.item.format ?? [])}
        onChange={body => setChange({ ...edit, draft: messageBody(body) })}
        save={() => update.mutate(edit)} cancel={() => setChange(undefined)}
        disabled={!!editIssue || !edit.draft.text.trim()} busy={update.isPending}
        error={editIssue ?? (update.error ? problem(update.error) : undefined)} />}
    {(list.data || list.isPending) && !denied && <CardComments composer={composer} t={frame} dark={dark}
      date={at => calendarFormats[locale].display(localDateTime(new Date(at).toISOString(), timeZone))}
      canComment={list.isPending || canComment} canAttach={canAttach}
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
        version: item.version, deleted: item.deleted,
        remove: item.canDelete ? () => {
          update.reset()
          setChange({ kind: 'delete', item })
        } : undefined,
        edit: item.canEdit ? () => {
          update.reset()
          setChange({ kind: 'edit', item, draft: messageBody(formattedBody(item.text, item.format ?? [])) })
        } : undefined,
        author: <Actor dark={dark} id={item.authorId} fallback={p('person')} />, replyLabel: item.text || p('attachmentOnly'),
        ...(item.format?.length ? { body: formattedBody(item.text, item.format) } : { content: item.text }),
        mentions: !!item.mentions?.length && item.mentions.map(user =>
          <Actor key={user} dark={dark} id={user} fallback={p('person')} mention />),
        attachments: item.attachments?.map(file => <Download key={file} dark={dark} id={file} />),
      }))} />}
  </div>
}
