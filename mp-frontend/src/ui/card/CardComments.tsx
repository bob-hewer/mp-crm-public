import { Field } from '@base-ui/react/field'
import { IconArrowBackUp, IconDownload, IconSend, IconTextSize, IconX } from '@tabler/icons-react'
import { EditorContent, useEditor, type JSONContent } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { exitSuggestion } from '@tiptap/suggestion'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ButtonControl, ToggleControl } from '../ActionControls'
import { AttachmentControl, downloadFile } from '../AttachmentControl'
import { RecordLabel, type RelationRecord } from '../RelationPicker'
import { MentionSchema, useMentionMenu } from '../RichTextBlocks'
import { documentClasses, Formatting } from '../RichTextControl'
import { defaultAppearance } from '../control-appearance'
import { Alert } from '../feedback/Feedback'
import type { CardLabels } from './card-labels'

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

  useEffect(() => {
    if (!dirty) return
    function preventLoss(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', preventLoss)
    return () => window.removeEventListener('beforeunload', preventLoss)
  }, [dirty])

  function reset() {
    setDraft(empty)
    setError(false)
    retry.current = undefined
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
    busy, dirty, error, canSend, send, reset }
}

export type Discussion = { messages: CardComment[]; composer: ReturnType<typeof useCommentDraft> }

const prose = `${documentClasses} min-w-0 wrap-anywhere whitespace-pre-wrap outline-none [&_a]:text-accent [&_a]:underline`

function CommentBody({ body }: { body: JSONContent }) {
  const editor = useEditor({
    editable: false, injectCSS: false, content: body,
    extensions: [StarterKit.configure({ trailingNode: false }), MentionSchema],
    editorProps: { attributes: { role: 'document', class: prose } },
  })
  return <EditorContent editor={editor} />
}

type Props = Discussion & {
  t: CardLabels
  dark: boolean
  date: (instant: number) => string
  people: RelationRecord[]
  exampleTime: number
}

export function CardComments({ t, dark, date, people, messages, composer, exampleTime }: Props) {
  const [anna, self] = people
  const { draft, change, send, busy, error, canSend } = composer
  const [focused, setFocused] = useState(false)
  const [format, setFormat] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  const nearEnd = useRef(true)
  const mentions = useMentionMenu(t('mentionUser'), people)
  const action = { ...defaultAppearance, dark, variant: 'ghost', tone: 'content', size: 'xs', fontSize: 'xs' } as const
  const editor = useEditor({
    injectCSS: false, content: draft.body,
    extensions: [StarterKit.configure({ trailingNode: false, link: { openOnClick: false } }), mentions.extension],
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
        if (!event.repeat) void send()
        return true
      },
    },
    onUpdate: ({ editor }) => change({ body: editor.getJSON() }),
    onBlur: ({ editor }) => {
      if (editor.view.dom.hasAttribute('aria-activedescendant')) exitSuggestion(editor.view)
    },
  })

  useLayoutEffect(() => {
    if (editor && !draft.body && !editor.isEmpty) editor.commands.clearContent(false)
  }, [editor, draft.body])
  useEffect(() => { editor?.setEditable(!busy, false) }, [editor, busy])
  useLayoutEffect(() => {
    const list = viewport.current
    if (list && nearEnd.current) list.scrollTop = list.scrollHeight
  }, [messages, focused, format])

  const sample: CardComment = { id: 'example', at: exampleTime, files: [] }
  const author = (id: string) => id === sample.id ? anna : self
  function jump(id: string) {
    const target = viewport.current?.querySelector<HTMLElement>('#comment-' + CSS.escape(id))
    target?.scrollIntoView({ block: 'nearest' })
    target?.focus({ preventScroll: true })
  }

  return (
    <div className="flex min-h-0 flex-col gap-1 px-2 pb-2 text-sm">
      <div ref={viewport} aria-live="polite" className="flex min-h-0 flex-col gap-2 overflow-y-auto [overflow-anchor:none]"
        onMouseDown={event => {
          // Collapsing the composer on pointer down moves the target before the click.
          if (event.target instanceof Element && event.target.closest('button')) event.preventDefault()
        }}
        onScroll={({ currentTarget: list }) => { nearEnd.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48 }}>
        {[sample, ...messages].map(message => (
          <article key={message.id} id={'comment-' + message.id} tabIndex={-1}
            className={`grid max-w-[95%] shrink-0 gap-1 rounded-lg px-2 py-1 ${message === sample ? 'self-start bg-elevated/50' : 'self-end bg-accent/10'}`}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <strong className="inline-flex min-w-0 items-center gap-1"><RecordLabel record={author(message.id)} dark={dark} size="xs" /></strong>
              <time className="text-muted" dateTime={new Date(message.at).toISOString()}>{date(message.at)}</time>
            </div>
            {message.replyTo && <ButtonControl label={t('replyLink')} className="justify-self-start"
              appearance={{ ...action, variant: 'link', tone: 'accent' }} onClick={() => jump(message.replyTo!)} />}
            {message === sample ? t('commentExample') : message.body && <CommentBody body={message.body} />}
            {message.files.map((file, i) => <div key={i} className="flex min-w-0 items-center gap-2">
              <span className="wrap-anywhere">{file.name}</span>
              <ButtonControl label={t('downloadFile') + ' ' + file.name} appearance={action}
                iconOnly leading={<IconDownload />} onClick={() => downloadFile(file)} />
            </div>)}
            <ButtonControl label={t('reply')} className="justify-self-start" appearance={action} disabled={busy}
              leading={<IconArrowBackUp />} onClick={() => {
                change({ replyTo: message.id })
                editor?.view.focus()
              }} />
          </article>
        ))}
      </div>
      <form className="grid max-h-[28dvh] shrink-0 grid-cols-1 gap-1 overflow-auto rounded-lg bg-elevated/50 px-2 py-1 focus-within:inset-ring focus-within:inset-ring-accent/60"
        onFocus={() => setFocused(true)} onBlur={event => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
          setFocused(false)
          setFormat(false)
        }} onSubmit={event => { event.preventDefault(); void send() }}>
        {draft.replyTo && focused && (
          <div className="flex min-w-0 items-center justify-between rounded bg-elevated p-2">
            {t('replyHelp')} {author(draft.replyTo).label}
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
        {focused && draft.files.map((file, index) => (
          <div key={index} className="flex min-w-0 items-center gap-2">
            <span className="wrap-anywhere">{file.name}</span>
            <ButtonControl label={t('removeAttachment')} iconOnly leading={<IconX />} appearance={action} disabled={busy}
              onClick={() => {
                editor?.view.focus()
                change({ files: draft.files.filter((_, n) => n !== index) })
              }} />
          </div>
        ))}
        <div hidden={!focused} className="flex min-w-0 items-center gap-1 group-data-[settings=closed]/card:pe-12">
          <Field.Root className="contents">
            <AttachmentControl iconOnly appearance={{ ...defaultAppearance, dark }} label={t('attachFiles')}
              value={draft.files} removeLabel={t('removeAttachment')} disabled={busy} onValueChange={files => change({ files })} />
          </Field.Root>
          <ToggleControl label={t('formatting')} iconOnly leading={<IconTextSize />} appearance={action}
            pressed={format} onPressedChange={setFormat} disabled={busy} />
          <ButtonControl type="submit" className="ms-auto" label={t('send')} iconOnly leading={<IconSend />}
            disabled={!canSend} loading={busy ? 'left' : undefined} appearance={{ ...action, variant: 'soft', tone: 'accent' }} />
        </div>
        {error && <Alert tone="error" dark={dark} title={t('sendFailed')} description={
          <ButtonControl label={t('retryComment')} appearance={action} onClick={() => void send()} />
        } />}
      </form>
    </div>
  )
}
