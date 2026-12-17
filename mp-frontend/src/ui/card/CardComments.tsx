import { Field } from '@base-ui/react/field'
import { IconArrowBackUp, IconFileUpload, IconFileX, IconMessages, IconPaperclip, IconSend, IconTextSize, IconX } from '@tabler/icons-react'
import { EditorContent, useEditor, type JSONContent } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { exitSuggestion } from '@tiptap/suggestion'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useDraftGuard } from '../../unsaved'
import { ButtonControl, ToggleControl } from '../ActionControls'
import { useFileSelection } from '../useFileSelection'
import { MentionSchema, useMentionMenu } from '../RichTextBlocks'
import { documentClasses, Formatting } from '../RichTextControl'
import { defaultAppearance } from '../control-appearance'
import { Alert } from '../feedback/Feedback'
import { AttachmentRow } from './CardFiles'
import { commentLinkAllowed } from './comment-format'
import type { FrameLabels } from './card-frame-labels'

type Draft = { body?: JSONContent; replyTo?: string; files: File[] }
export type CardComment = Draft & { id: string; at: number }
const empty: Draft = { files: [] }

function hasContent(node?: JSONContent): boolean {
  return !!(node?.text || node?.type === 'mention' || node?.content?.some(hasContent))
}

// Comments have their own lifetime. They can be sent while the record has unsaved edits.
export function useCommentDraft(post: (comment: CardComment) => void | Promise<void>) {
  const [draft, setDraft] = useState(empty)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const retry = useRef<CardComment | undefined>(undefined)
  const sending = useRef(false)
  const canSend = !busy && (hasContent(draft.body) || draft.files.length > 0)
  const dirty = canSend || busy || !!draft.replyTo

  useDraftGuard(dirty)

  function resetRetry() {
    setError(false)
    retry.current = undefined
  }

  function reset() {
    setDraft(empty)
    resetRetry()
  }

  async function send() {
    if (!canSend || sending.current) return false
    sending.current = true
    setError(false)
    const previous = retry.current
    if (!previous || previous.replyTo !== draft.replyTo || JSON.stringify(previous.body) !== JSON.stringify(draft.body) ||
      previous.files.length !== draft.files.length || previous.files.some((file, i) => file !== draft.files[i])) {
      retry.current = { ...draft, id: crypto.randomUUID(), at: Date.now() }
    }
    try {
      const pending = post(retry.current!)
      if (pending) {
        setBusy(true)
        await pending
      }
      reset()
      return true
    } catch {
      setError(true)
      return false
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  return { draft, change: (patch: Partial<Draft>) => setDraft(current => ({ ...current, ...patch })),
    busy, dirty, error, canSend, send, reset, resetRetry }
}

export type Discussion = { messages: CardComment[]; composer: ReturnType<typeof useCommentDraft> }

const prose = `${documentClasses} min-w-0 wrap-anywhere whitespace-pre-wrap outline-none [&_a]:crm-link`

function CommentBody({ body }: { body: JSONContent }) {
  const editor = useEditor({
    editable: false, injectCSS: false, content: body,
    extensions: [StarterKit.configure({ trailingNode: false }), MentionSchema],
    editorProps: { attributes: { role: 'document', class: prose } },
  })
  return <EditorContent editor={editor} />
}

type Message = Pick<CardComment, 'id' | 'at' | 'replyTo' | 'body'> & {
  author: ReactNode
  replyLabel?: ReactNode
  own: boolean
  content?: string
  mentions?: ReactNode
  attachments?: ReactNode
  files?: File[]
}

type Props = {
  messages: Message[]
  composer: Discussion['composer']
  t: FrameLabels
  dark: boolean
  date: (instant: number) => string
  people: Parameters<typeof useMentionMenu>[1]
  onJump?: (id: string) => void
  sendDisabled?: boolean
  maxFiles?: number
  sendError?: string
  earlier?: ReactNode
}

export function CardComments({ t, dark, date, people, messages, composer, onJump, sendDisabled, maxFiles, sendError, earlier }: Props) {
  const { draft, change, busy, error } = composer
  const canSend = composer.canSend && !sendDisabled
  const send = () => { if (canSend) void composer.send() }
  const [focused, setFocused] = useState(false)
  const [format, setFormat] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  // An unset offset follows the latest messages. Preserve an earlier
  // reading position when the discussion moves between a dock and a column.
  const readingOffset = useRef<number | undefined>(undefined)
  const mentions = useMentionMenu(t('mentionUser'), people)
  const action = { ...defaultAppearance, dark, variant: 'ghost', tone: 'content', size: 'xs', fontSize: 'xs' } as const
  const editor = useEditor({
    injectCSS: false, content: draft.body,
    extensions: [StarterKit.configure({
      trailingNode: false, link: { openOnClick: false, isAllowedUri: commentLinkAllowed }, underline: false,
      blockquote: false, heading: false, bulletList: false, orderedList: false, listItem: false, listKeymap: false,
      codeBlock: false, horizontalRule: false,
    }), mentions.extension],
    editorProps: {
      attributes: {
        ...mentions.attributes, role: 'textbox', 'aria-label': t('newComment'), 'aria-multiline': 'true',
        'aria-placeholder': t('commentHint'),
        class: `${prose} min-h-6 ${focused ? 'max-h-24 overflow-y-auto leading-[1.35]' : 'grid max-h-6 content-center overflow-hidden leading-6'}`,
      },
      handleKeyDown(view, event) {
        if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ||
          event.isComposing || event.keyCode === 229 || event.defaultPrevented || view.dom.hasAttribute('aria-activedescendant')) return false
        event.preventDefault()
        if (!event.repeat) send()
        return true
      },
    },
    onUpdate: ({ editor }) => change({ body: editor.getJSON() }),
    onBlur: ({ editor }) => {
      if (editor.view.dom.hasAttribute('aria-activedescendant')) exitSuggestion(editor.view)
    },
  })

  const fileInput = useRef<HTMLInputElement>(null)
  const files = useFileSelection({
    multiple: true, disabled: busy, count: draft.files.length, maxItems: maxFiles,
    onSelect(batch) {
      change({ files: [...draft.files, ...batch] })
      editor?.view.focus()
    },
  })

  useLayoutEffect(() => {
    if (editor && !draft.body && !editor.isEmpty) editor.commands.clearContent(false)
  }, [editor, draft.body])
  useEffect(() => { editor?.setEditable(!busy, false) }, [editor, busy])
  useLayoutEffect(() => {
    const list = viewport.current
    if (!list) return
    const observer = new ResizeObserver(() => {
      if (list.clientHeight) list.scrollTop = readingOffset.current ?? list.scrollHeight
    })
    observer.observe(list)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const list = viewport.current
    if (list && readingOffset.current === undefined) list.scrollTop = list.scrollHeight
  }, [messages, focused, format, draft])

  const parent = draft.replyTo && messages.find(item => item.id === draft.replyTo)
  function jump(id: string) {
    if (onJump) return onJump(id)
    const target = viewport.current?.querySelector<HTMLElement>('#comment-' + CSS.escape(id))
    target?.scrollIntoView({ block: 'nearest' })
    target?.focus({ preventScroll: true })
  }

  return (
    <div className="flex min-h-0 grow flex-col gap-1 px-2 pb-2 text-sm group-data-[thread=column]/thread:pt-2">
      <div ref={viewport} aria-live="polite"
        className="flex min-h-0 grow flex-col gap-2 overflow-y-auto [overflow-anchor:none] group-data-[thread=column]/thread:grow-0"
        onMouseDown={event => {
          // Collapsing the composer on pointer down moves the target before the click.
          if (event.target instanceof Element && event.target.closest('button')) event.preventDefault()
        }}
        onScroll={({ currentTarget: list }) => {
          // The disclosure briefly measures the entire thread as one tall list.
          if (!list.clientHeight || list.clientHeight === list.scrollHeight ||
              list.closest('[data-starting-style], [data-ending-style]')) return
          readingOffset.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48 ? undefined : list.scrollTop
        }}>
        {earlier}
        {!earlier && !messages.length && <div className="hidden size-48 shrink-0 flex-col items-center justify-center gap-3 self-center
          text-center text-xl text-balance text-muted group-data-[thread=column]/thread:flex inert:invisible">
          <IconMessages aria-hidden className="size-12" stroke={1.5} />
          {t('emptyComments')}
        </div>}
        {messages.map(message => (
          <article key={message.id} id={'comment-' + message.id} tabIndex={-1}
            className={`grid max-w-[95%] shrink-0 gap-1 rounded-lg px-2 py-1 ${message.own
              ? 'self-end bg-accent/10' : 'self-start bg-elevated/50 group-data-[thread=column]/thread:bg-surface'}`}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <strong className="inline-flex min-w-0 items-center gap-1">{message.author}</strong>
              <time className="text-muted" dateTime={new Date(message.at).toISOString()}>{date(message.at)}</time>
            </div>
            {message.replyTo && <ButtonControl label={t('replyLink')} className="justify-self-start"
              appearance={{ ...action, variant: 'link', tone: 'accent' }} onClick={() => jump(message.replyTo!)} />}
            {message.mentions && <div className="flex flex-wrap gap-1 text-muted">{message.mentions}</div>}
            {message.content && <p className="whitespace-pre-wrap wrap-anywhere">{message.content}</p>}
            {message.body && <CommentBody body={message.body} />}
            {message.attachments}
            {message.files?.map((file, i) => <AttachmentRow key={i} name={file.name} dark={dark}
              download={{ label: t('downloadFile'), source: file }} />)}
            <ButtonControl label={t('reply')} className="justify-self-start" appearance={action} disabled={busy}
              leading={<IconArrowBackUp />} onClick={() => {
                change({ replyTo: message.id })
                editor?.view.focus()
              }} />
          </article>
        ))}
      </div>
      <form data-file-drag={files.drag ? '' : undefined}
        onDragEnterCapture={files.zone.onDragEnter} onDragOverCapture={files.zone.onDragOver}
        onDragLeave={files.zone.onDragLeave} onDropCapture={files.zone.onDrop}
        className="relative flex max-h-full shrink-0 flex-col rounded-lg bg-elevated/50 group-data-[thread=column]/thread:bg-surface
          focus-within:inset-ring focus-within:inset-ring-accent/60"
        onKeyDown={files.error ? files.clearError : undefined} onPointerDown={files.error ? files.clearError : undefined}
        onFocus={() => setFocused(true)} onBlur={event => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
          setFocused(false)
          setFormat(false)
        }} onSubmit={event => { event.preventDefault(); send() }}>
        {files.error && <span id={files.errorId} role="alert"
          className={files.drag ? 'sr-only' : 'pointer-events-none absolute bottom-full start-0 z-10 mb-1 rounded-md bg-danger-surface px-2 py-1 text-sm text-danger shadow-sm'}>
          {files.error}
        </span>}
        <div className={`flex max-h-[28dvh] min-h-0 flex-col gap-1 px-2 py-1 ${files.drag ? 'opacity-0' : ''}`}>
          <div className="grid grid-cols-1 gap-1 overflow-auto">
            {parent && focused && (
              <div className="flex min-w-0 items-center justify-between rounded bg-elevated p-2">
                <span className="truncate">{t('replyHelp')} {parent.replyLabel ?? parent.author}</span>
                <ButtonControl label={t('cancelReply')} appearance={action} iconOnly leading={<IconX />} disabled={busy}
                  onClick={() => { editor?.view.focus(); change({ replyTo: undefined }) }} />
              </div>
            )}
            {editor && format && focused && <Formatting editor={editor} dark={dark} t={t}
              commentLink={{ label: t('commentLink'), prompt: t('linkPrompt') }} />}
            <div className="relative min-w-0">
              {(!draft.body || editor?.isEmpty) && <span aria-hidden className="pointer-events-none absolute top-0 start-0 leading-6 text-muted/70">
                {t('commentHint')}
              </span>}
              <EditorContent editor={editor} />
              {mentions.popup}
            </div>
            {focused && draft.files.map((file, index) => <AttachmentRow key={index} name={file.name} dark={dark}
              remove={{ label: t('removeAttachment'), disabled: busy, onClick: () => {
                files.clearError()
                editor?.view.focus()
                change({ files: draft.files.filter((_, n) => n !== index) })
              } }} />)}
            {error && !sendDisabled && <Alert tone="error" dark={dark} title={sendError ?? t('sendFailed')} description={
              <ButtonControl label={t('retryComment')} appearance={action} disabled={!canSend}
                onMouseDown={event => event.preventDefault()} onClick={send} />
            } />}
          </div>
          <div hidden={!focused} className="flex min-w-0 shrink-0 items-center gap-1 group-data-[settings=closed]/card:pe-12">
            <Field.Root className="contents">
              <Field.Control ref={fileInput} type="file" className="hidden" aria-label={t('attachFiles')} {...files.picker} />
              <ButtonControl label={t('attachFiles')} disabled={busy} iconOnly leading={<IconPaperclip />}
                appearance={{ ...defaultAppearance, dark, variant: 'ghost', tone: 'content' }} onClick={() => fileInput.current?.click()} />
            </Field.Root>
            <ToggleControl label={t('formatting')} iconOnly leading={<IconTextSize />} appearance={action}
              onMouseDown={event => event.preventDefault()} pressed={format} onPressedChange={setFormat} disabled={busy} />
            <ButtonControl type="submit" className="ms-auto" label={t('send')} iconOnly leading={<IconSend />}
              disabled={!canSend} loading={busy ? 'left' : undefined} appearance={{ ...action, variant: 'soft', tone: 'accent' }} />
          </div>
        </div>
        {/* Keep the bottom edge fixed. A closed composer gains the height of
            its toolbar and the row gap without moving the message list. */}
        {files.drag && <div data-drop-prompt="" role="status"
          className={`absolute inset-x-0 bottom-0 z-10 grid h-full max-h-[28dvh] place-items-center rounded-lg outline outline-dashed
            ${focused ? '' : 'min-h-[min(28dvh,calc(100%+var(--spacing-control-md)+--spacing(1)))]'}
            ${files.drag.issue ? 'bg-danger-surface text-danger outline-danger' : 'bg-accented text-accent outline-accent'}`}>
          {files.drag.issue ? <IconFileX aria-hidden className="size-7" /> : <IconFileUpload aria-hidden className="size-7" />}
          <span className="sr-only">{files.drag.issue ?? files.t('fileDropMany')}</span>
        </div>}
      </form>
    </div>
  )
}
