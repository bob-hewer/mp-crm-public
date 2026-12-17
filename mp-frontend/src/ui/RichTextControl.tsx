import { EditorContent, useEditor, useEditorState, type Editor, type JSONContent } from '@tiptap/react'
import { redoDepth, undoDepth } from '@tiptap/pm/history'
import { DragHandle } from '@tiptap/extension-drag-handle-react'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { exitSuggestion } from '@tiptap/suggestion'
import { useBlockMenu, type BlockLabels } from './RichTextBlocks'
import StarterKit from '@tiptap/starter-kit'
import {
  IconArrowBackUp, IconArrowForwardUp, IconBlockquote, IconBold, IconCode, IconGripVertical, IconH2,
  IconItalic, IconLink, IconList, IconListNumbers, IconStrikethrough, IconUnderline,
} from '@tabler/icons-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { ButtonControl, ToggleControl } from './ActionControls'
import type { FieldControl } from './CrmField'
import { controlProps } from './control-appearance'
import { Hint } from './Hint'
import { useFieldContent } from './field-presentation'
import { useFieldSession } from './field-edit'

export type RichTextValue = { schemaVersion: 1; doc: JSONContent }
const tools = [
  ['bold', IconBold, (e: Editor) => e.chain().focus().toggleBold().run()],
  ['italic', IconItalic, (e: Editor) => e.chain().focus().toggleItalic().run()],
  ['underline', IconUnderline, (e: Editor) => e.chain().focus().toggleUnderline().run()],
  ['strike', IconStrikethrough, (e: Editor) => e.chain().focus().toggleStrike().run()],
  ['code', IconCode, (e: Editor) => e.chain().focus().toggleCode().run()],
  ['heading', IconH2, (e: Editor) => e.chain().focus().toggleHeading({ level: 2 }).run()],
  ['bulletList', IconList, (e: Editor) => e.chain().focus().toggleBulletList().run()],
  ['orderedList', IconListNumbers, (e: Editor) => e.chain().focus().toggleOrderedList().run()],
  ['blockquote', IconBlockquote, (e: Editor) => e.chain().focus().toggleBlockquote().run()],
] as const

type Labels = (key: Parameters<BlockLabels>[0] | typeof tools[number][0] | 'undoEdit' | 'redoEdit' | 'formatting' | 'descriptionPlaceholder') => string

type LinkAction = { label: string; prompt: string }

export const Formatting = memo(function Formatting({ editor, dark, t, commentLink }: {
  editor: Editor; dark: boolean; t: Labels; commentLink?: LinkAction
}) {
  const state = useEditorState({
    editor,
    selector: ({ editor }) => ({
      active: tools.map(([type]) => editor.isActive(type, type === 'heading' ? { level: 2 } : {})),
      undo: undoDepth(editor.state) > 0, redo: redoDepth(editor.state) > 0,
      link: editor.isActive('link'), empty: editor.state.selection.empty,
    }),
  })
  const appearance = { variant: 'ghost', dark, tone: 'content', radius: 'rounded-md', border: { line: 'solid' } } as const
  function toggleLink() {
    if (!commentLink) return
    if (state.link) return editor.chain().focus().unsetLink().run()
    const href = window.prompt(commentLink.prompt)
    if (href) editor.chain().focus().setLink({ href }).run()
  }
  const divider = commentLink ? 'border-b' : 'border-t'
  return (
    <div role="group" aria-label={t('formatting')} className={`flex flex-wrap gap-0.5 border-divider py-1 ${divider}`}>
      {tools.map(([type, Icon, run], index) => commentLink && !['bold', 'italic', 'strike', 'code'].includes(type) ? null : (
        <Hint key={type} content={t(type)} trigger={
          <ToggleControl label={t(type)} iconOnly leading={<Icon />}
            pressed={state.active[index]} onPressedChange={() => run(editor)} appearance={appearance}
            activeTone="accent" activeVariant="soft" onMouseDown={event => event.preventDefault()} />
        } />
      ))}
      {commentLink ? (
        <Hint content={commentLink.label} trigger={
          <ToggleControl label={commentLink.label} iconOnly leading={<IconLink />} appearance={appearance}
            disabled={state.empty && !state.link} pressed={state.link} onPressedChange={toggleLink}
            activeTone="accent" activeVariant="soft" onMouseDown={event => event.preventDefault()} />
        } />
      ) : <>
        <Hint content={t('undoEdit')} trigger={
          <ButtonControl label={t('undoEdit')} iconOnly leading={<IconArrowBackUp />}
            disabled={!state.undo} appearance={appearance} onClick={() => editor.chain().focus().undo().run()} />
        } />
        <Hint content={t('redoEdit')} trigger={
          <ButtonControl label={t('redoEdit')} iconOnly leading={<IconArrowForwardUp />}
            disabled={!state.redo} appearance={appearance} onClick={() => editor.chain().focus().redo().run()} />
        } />
      </>}
    </div>
  )
})

export const documentClasses = '[&_ul]:list-disc [&_ol]:list-decimal [&_:is(ul,ol)]:ps-5 [&_blockquote]:border-s-2 [&_blockquote]:border-accent ' +
  '[&_blockquote]:ps-2 [&_blockquote]:text-muted [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold ' +
  '[&_h1]:text-4xl [&_h2]:text-3xl [&_h3]:text-2xl [&_h4]:text-xl [&_h5]:text-lg [&_h6]:text-base ' +
  '[&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-elevated [&_pre]:p-2 [&_code]:rounded [&_code]:bg-elevated ' +
  '[&_p_code]:px-1 [&_strong]:font-semibold [&_hr]:my-2 [&_hr]:border-divider ' +
  '[&_ul[data-type=taskList]]:ps-0 [&_ul[data-type=taskList]>li]:flex [&_li>label]:me-2 ' +
  '[&_li>label>input]:size-icon-xs [&_li>label>input]:accent-accent [&_li>div]:min-w-0 [&_li>div]:flex-1 ' +
  '[&_li[data-checked=true]>div>p]:text-muted [&_li[data-checked=true]>div>p]:line-through'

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

// Keep the document as structured data. This editing surface is for the
// StarterKit subset used by the preview, never a lossy import of arbitrary HTML.
export function RichTextControl({ appearance, disabled, label, t, value, onValueChange, fillHeight, cardDescription }: FieldControl & {
  fillHeight?: boolean
  cardDescription?: boolean
  t: Labels
  value: RichTextValue
  onValueChange: (value: RichTextValue) => void
}) {
  const session = useFieldSession()
  const frame = cardDescription ? undefined : controlProps(appearance, 'input', 'normal')
  const editing = !disabled && session?.editing
  const placeholder = cardDescription && !disabled ? t('descriptionPlaceholder') : undefined
  const hoveredBlock = useRef<Element | null>(null)
  const local = useRef(value)
  const blocks = useBlockMenu(t)
  // Local drafts already live in ProseMirror. Passing each one back as new
  // editor options would reconfigure the view on every keystroke. External
  // document changes and Escape go through the synchronization effect below.
  const [initialDoc] = useState(value.doc)
  const extensions = useMemo(() => [
    StarterKit.configure({ link: false, trailingNode: false }),
    TaskList, TaskItem.configure({ nested: true, a11y: { checkboxLabel: node => node.textContent || t('taskList') } }),
    blocks.extension,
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
      data-disabled={disabled ? '' : undefined} style={frame?.style}>
      {/* TaskItem renders native checkboxes inside the editable document. */}
      <fieldset disabled={disabled} onScrollCapture={hideHandle} onMouseLeave={hideHandle}
        className={cardDescription ? 'contents' : `flex min-w-0 items-start ${fillHeight ? 'min-h-0 flex-1' : ''}`}>
        <EditorContent editor={editor} className={`relative min-w-0 ${viewport}`} />
        {placeholder && content?.blank && <span aria-hidden className="pointer-events-none absolute start-5 top-6 text-muted/70">
          {placeholder}
        </span>}
        {editor && editing && <DragHandle editor={editor} computePositionConfig={gripPosition}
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
      {blocks.popup}
      {editor && editing && <Formatting editor={editor} dark={appearance.dark} t={t} />}
    </div>
  )
}
