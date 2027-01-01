import { EditorContent, useEditor, useEditorState, Extension, type Editor, type JSONContent } from '@tiptap/react'
import { DragHandle, type DragHandleProps } from '@tiptap/extension-drag-handle-react'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { exitSuggestion } from '@tiptap/suggestion'
import { layoutExtensions, TableTools } from './RichTextLayout'
import { editableRoot } from './rich-text-value'
import { closeHistory } from '@tiptap/pm/history'
import { Plugin } from '@tiptap/pm/state'
import { DocumentContext, mediaExtensions } from './RichTextMedia'
import { cleanClipboard, insertFiles, pastedBlock, type Upload } from './rich-text-clipboard'
import { DocumentCode } from './RichTextCode'
import { useBlockMenu } from './RichTextBlocks'
import StarterKit from '@tiptap/starter-kit'
import { IconGripVertical } from '@tabler/icons-react'
import { documentClasses, Formatting, type RichTextLabels } from './RichTextFormatting'
import { type Ref, useImperativeHandle, useEffect, useMemo, useRef, useState } from 'react'
import type { FieldControl } from './CrmField'
import { controlProps } from './control-appearance'
import { useFieldContent } from './field-presentation'
import { useFieldSession } from './field-edit'

export type RichTextValue = { schemaVersion: 1; doc: JSONContent }

const nestedGrip: DragHandleProps['nested'] = {
  edgeDetection: 'none', defaultRules: false,
  rules: [{ id: 'document-and-column-blocks', evaluate: ({ parent }) =>
    parent?.type.name === 'column' ? 0 : parent?.type.name === 'doc' ? 1 : 1000 }],
}
const gripPosition = { placement: 'left' } as const

// Keep the grip in the outer gutter for lists and quotes. Only its vertical
// anchor follows the first line, even when a heading wraps or a list grows.
function firstLine(block: Element) {
  return { getBoundingClientRect() {
    const box = block.getBoundingClientRect()
    const line = block.querySelector('p,h1,h2,h3,h4,h5,h6,pre') ?? block
    const style = getComputedStyle(line)
    const height = parseFloat(style.lineHeight)
    if (!height || height > box.height) return box
    const top = line.getBoundingClientRect().top + parseFloat(style.paddingTop)
    return new DOMRect(box.left, top, box.width, height)
  } }
}

export function RichTextControl({ appearance, disabled, label, t, value, onValueChange, fillHeight, cardDescription, upload, onUploading, insertTextRef }: FieldControl & {
  insertTextRef?: Ref<(text: string) => void>
  upload?: Upload
  onUploading?: () => () => void
  fillHeight?: boolean
  cardDescription?: boolean
  t: RichTextLabels
  value: RichTextValue
  onValueChange: (value: RichTextValue) => void
}) {
  const session = useFieldSession()
  const frame = cardDescription ? undefined : controlProps(appearance, 'input', 'normal')
  const editing = !disabled && session?.editing
  const placeholder = cardDescription && !disabled ? t('descriptionPlaceholder') : undefined
  const hoveredBlock = useRef<Element | null>(null)
  const local = useRef(value)
  const [error, setError] = useState(false)
  const [uploading, setUploading] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const blocks = useBlockMenu(t, upload && (() => picker.current?.click()), () => setError(true))
  const active = useRef<AbortController | null>(null)
  const accept = useRef<(e: Editor, files: File[], pos: number) => void>(() => {})
  accept.current = (editor, files, pos) => {
    if (!files.length || !editor.isEditable || !upload || active.current) return
    const controller = new AbortController()
    active.current = controller
    const finish = onUploading?.()
    setUploading(true)
    setError(false)
    void insertFiles(editor, files, pos, upload, controller.signal).catch(() => {
      if (!controller.signal.aborted) setError(true)
    }).finally(() => {
      active.current = null
      setUploading(false)
      finish?.()
    })
  }
  useEffect(() => () => active.current?.abort(), [])
  // Local drafts already live in ProseMirror. Passing each one back as new
  // editor options would reconfigure the view on every keystroke. External
  // document changes and Escape go through the synchronization effect below.
  const [initialDoc] = useState(value.doc)
  const extensions = useMemo(() => [
    StarterKit.configure({ link: false, trailingNode: false, codeBlock: false }), DocumentCode,
    TaskList, TaskItem.configure({ nested: true, a11y: { checkboxLabel: node => node.textContent || t('taskList') } }),
    blocks.extension, ...layoutExtensions, ...mediaExtensions,
    Extension.create({
      name: 'documentClipboard',
      priority: 120,
      addProseMirrorPlugins() {
        const editor = this.editor
        return [new Plugin({
          filterTransaction(transaction) {
            if (!transaction.docChanged) return true
            // A drag is one undo step even immediately after a keyboard move.
            if (transaction.getMeta('uiEvent') === 'drop') closeHistory(transaction)
            const allowed = editableRoot(transaction.doc.toJSON())
            setError(!allowed)
            return allowed
          },
          props: {
            transformPastedHTML: cleanClipboard,
            handlePaste(view, event, slice) {
              if (!editor.isEditable || view.state.selection.$from.parent.type.spec.code) return false
              const data = event.clipboardData
              if (data?.files?.length) {
                accept.current(editor, Array.from(data.files), view.state.selection.from)
                return true
              }
              const block = pastedBlock(slice, data)
              if (!block) return false
              return editor.commands.insertContent([block, { type: 'paragraph' }])
            },
            handleDrop(view, event) {
              const files = event.dataTransfer?.files
              if (!files?.length || !editor.isEditable) return false
              const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos
              if (pos != null && !view.state.doc.resolve(pos).parent.type.spec.code) accept.current(editor, Array.from(files), pos)
              return true
            },
          },
        })]
      },
    }),
  ], [blocks.extension, t])
  const editorProps = useMemo(() => ({
    attributes: {
      ...blocks.attributes,
      role: 'textbox', 'aria-label': label, 'aria-multiline': 'true', 'data-field-enter': '',
      ...(disabled && { 'aria-readonly': 'true' }),
      ...(cardDescription && { 'data-description-text': '', 'data-scroll-member-y': '' }),
      ...(placeholder && { 'aria-placeholder': placeholder }),
      ...(editing && { 'aria-keyshortcuts': 'Alt+ArrowUp Alt+ArrowDown' }),
      class: (cardDescription || fillHeight ? 'min-h-0 pe-2 [&>*+*]:mt-2 [&_li+li]:mt-1 ' : 'min-h-24 max-h-80 ') +
        (cardDescription ? 'flex-auto ' : fillHeight ? 'h-full ' : '') +
        (cardDescription ? 'pt-6 pb-1 select-text ' : 'py-1 ') +
        'overflow-auto ps-5 wrap-anywhere whitespace-pre-wrap outline-none ' +
        documentClasses,
    },
  }), [blocks.attributes, label, disabled, cardDescription, placeholder, editing, fillHeight])
  const editor = useEditor({
    // A lazy field can stay suspended longer than Tiptap keeps an unmounted
    // editor alive. Create it after React commits the field to the screen.
    immediatelyRender: false,
    extensions,
    editorProps,
    content: initialDoc,
    onBlur: ({ editor }) => {
      if (editor.view.dom.hasAttribute('aria-activedescendant')) exitSuggestion(editor.view)
    },
    injectCSS: false,
    editable: !disabled,
    onUpdate: ({ editor }) => {
      local.current = { schemaVersion: 1, doc: editor.getJSON() }
      onValueChange(local.current)
    },
  })
  useImperativeHandle(insertTextRef, () => (text: string) => {
    if (!editor || disabled) return
    editor.chain().focus().insertContent({ type: 'text', text }).run()
  }, [editor, disabled])
  // With deferred creation the subscription still holds null until the first
  // transaction. Use the mounted editor for the initial empty paragraph too.
  const content = useEditorState({ editor, selector: () => {
    const doc = editor?.state.doc
    return {
      filled: !!editor && !editor.isEmpty,
      blank: doc?.childCount === 1 && doc.firstChild?.type.name === 'paragraph' && !doc.firstChild.content.size,
    }
  } })
  useFieldContent({ filled: !!content?.filled })
  // Tiptap positions the handle beside the scrollable document. A scroll can
  // put another block under the pointer without firing a new mousemove.
  function hideHandle() {
    if (editing && hoveredBlock.current) editor?.commands.setMeta('hideDragHandle', true)
  }
  useEffect(() => {
    if (disabled) active.current?.abort()
    editor?.setEditable(!disabled, false)
  }, [editor, disabled])
  useEffect(() => {
    if (!editor || local.current === value) return
    local.current = value
    if (editor.state.doc.eq(editor.schema.nodeFromJSON(value.doc))) return
    // Escape restores the field baseline without re-staging the canceled edit.
    editor.commands.setContent(value.doc, { emitUpdate: false })
  }, [editor, value])
  const height = cardDescription ? 'relative min-h-(--description-min) max-h-(--description-limit)' : fillHeight ? 'h-full! min-h-0!' : 'h-auto!'
  const viewport = cardDescription ? 'flex min-h-0 flex-auto flex-col overflow-clip' : fillHeight ? 'h-full flex-1 overflow-hidden' : 'flex-1 overflow-hidden'
  return (
    <div className={`${frame?.className ?? 'flex text-content'} ${height} w-full min-w-0 flex-col items-stretch! gap-0!`}
      onKeyDownCapture={event => {
        if (event.key === 'Escape') {
          active.current?.abort()
          setError(false)
        }
      }}
      data-disabled={disabled ? '' : undefined} style={frame?.style}>
      <fieldset onScrollCapture={hideHandle} onMouseLeave={hideHandle}
        className={cardDescription ? 'contents' : `flex min-w-0 items-start ${fillHeight ? 'min-h-0 flex-1' : ''}`}>
        <DocumentContext value={{ dark: appearance.dark, t }}>
          <EditorContent editor={editor} className={`relative min-w-0 ${viewport}`} />
        </DocumentContext>
        {placeholder && content?.blank && <span aria-hidden className="pointer-events-none absolute start-5 top-6 text-muted/70">
          {placeholder}
        </span>}
        {editor && editing && <DragHandle editor={editor} nested={nestedGrip} computePositionConfig={gripPosition}
          onNodeChange={({ node, pos }) => {
            const block = node && editor.view.nodeDOM(pos)
            hoveredBlock.current = block instanceof Element ? block : null
          }}
          getReferencedVirtualElement={() => hoveredBlock.current && firstLine(hoveredBlock.current)}>
          <span tabIndex={-1} role="img" aria-label={t('moveBlock')}
            className="flex size-5 cursor-grab items-center justify-center rounded text-muted hover:bg-elevated hover:text-content active:cursor-grabbing">
            <IconGripVertical aria-hidden className="pointer-events-none size-icon-sm" />
          </span>
        </DragHandle>}
      </fieldset>
      {upload && <input type="file" hidden accept="image/*,audio/*,video/*" multiple ref={picker} onChange={event => {
        if (editor) accept.current(editor, Array.from(event.target.files ?? []), editor.state.selection.from)
        event.target.value = ''
      }} />}
      {uploading && <span role="status">{t('mediaUploading')}</span>}
      {error && <span role="alert">{t('blockError')}</span>}
      {blocks.popup}
      {editor && editing && <TableTools editor={editor} dark={appearance.dark} t={t} />}
      {editor && editing && <Formatting editor={editor} dark={appearance.dark} t={t} />}
    </div>
  )
}
