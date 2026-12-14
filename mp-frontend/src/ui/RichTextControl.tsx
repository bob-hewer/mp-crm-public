import { EditorContent, useEditor, useEditorState, type Editor, type JSONContent } from '@tiptap/react'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { exitSuggestion } from '@tiptap/suggestion'
import { useBlockMenu, type BlockLabels } from './RichTextBlocks'
import StarterKit from '@tiptap/starter-kit'
import {
  IconArrowBackUp, IconArrowForwardUp, IconBlockquote, IconBold, IconCode, IconH2,
  IconItalic, IconLink, IconList, IconListNumbers, IconStrikethrough, IconUnderline,
} from '@tabler/icons-react'
import { useEffect, useRef } from 'react'
import { ButtonControl, ToggleControl } from './ActionControls'
import type { FieldControl } from './CrmField'
import { controlProps } from './control-appearance'
import { Hint } from './Hint'
import { CopyFieldValue } from './FieldActions'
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

type Labels = (key: Parameters<BlockLabels>[0] | typeof tools[number][0] | 'undoEdit' | 'redoEdit' | 'formatting') => string

type LinkAction = { label: string; prompt: string }

export function Formatting({ editor, dark, t, commentLink }: {
  editor: Editor; dark: boolean; t: Labels; commentLink?: LinkAction
}) {
  const state = useEditorState({
    editor,
    selector: ({ editor }) => ({
      active: tools.map(([type]) => editor.isActive(type, type === 'heading' ? { level: 2 } : {})),
      undo: editor.can().undo(), redo: editor.can().redo(),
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
}

export const documentClasses = '[&_ul]:list-disc [&_ol]:list-decimal [&_:is(ul,ol)]:ps-5 [&_blockquote]:border-s-2 [&_blockquote]:border-accent ' +
  '[&_blockquote]:ps-2 [&_blockquote]:text-muted [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold ' +
  '[&_h1]:text-4xl [&_h2]:text-3xl [&_h3]:text-2xl [&_h4]:text-xl [&_h5]:text-lg [&_h6]:text-base ' +
  '[&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-elevated [&_pre]:p-2 [&_code]:rounded [&_code]:bg-elevated ' +
  '[&_p_code]:px-1 [&_strong]:font-semibold [&_hr]:my-2 [&_hr]:border-divider ' +
  '[&_ul[data-type=taskList]]:ps-0 [&_ul[data-type=taskList]>li]:flex [&_li>label]:me-2 ' +
  '[&_li>label>input]:size-icon-xs [&_li>label>input]:accent-accent [&_li>div]:min-w-0 [&_li>div]:flex-1 ' +
  '[&_li[data-checked=true]>div>p]:text-muted [&_li[data-checked=true]>div>p]:line-through'

// Keep the document as structured data. This editing surface is for the
// StarterKit subset used by the preview, never a lossy import of arbitrary HTML.
export function RichTextControl({ appearance, disabled, label, t, value, onValueChange, fillHeight }: FieldControl & {
  fillHeight?: boolean
  t: Labels
  value: RichTextValue
  onValueChange: (value: RichTextValue) => void
}) {
  const session = useFieldSession()
  const frame = controlProps(appearance, 'input')
  const local = useRef(value)
  const blocks = useBlockMenu(t)
  const editor = useEditor({
    // A lazy field can stay suspended longer than Tiptap keeps an unmounted
    // editor alive. Create it after React commits the field to the screen.
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({ link: false, trailingNode: false }),
      TaskList, TaskItem.configure({ nested: true, a11y: { checkboxLabel: node => node.textContent || t('taskList') } }),
      blocks.extension,
    ],
    onBlur: ({ editor }) => {
      if (editor.view.dom.hasAttribute('aria-activedescendant')) exitSuggestion(editor.view)
    },
    injectCSS: false,
    editable: !disabled,
    content: value.doc,
    editorProps: { attributes: {
      ...blocks.attributes,
      role: 'textbox', 'aria-label': label, 'aria-multiline': 'true', 'data-field-enter': '',
      class: (fillHeight ? 'h-full min-h-0 px-2 [&>*+*]:mt-2 [&_li+li]:mt-1 ' : 'min-h-24 max-h-80 ') +
        'overflow-auto py-1 wrap-anywhere whitespace-pre-wrap outline-none ' +
        documentClasses,
    } },
    onUpdate: ({ editor }) => {
      local.current = { schemaVersion: 1, doc: editor.getJSON() }
      onValueChange(local.current)
    },
  })
  const text = useEditorState({ editor, selector: ({ editor }) => editor?.getText({ blockSeparator: '\n' }) ?? '' })
  const copy = useFieldContent({ filled: !!text })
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
  return (
    <div className={`${frame.className} ${fillHeight ? 'h-full! min-h-0!' : 'h-auto!'} w-full min-w-0 flex-col items-stretch! gap-0!`}
      data-disabled={disabled ? '' : undefined} style={frame.style}>
      {/* TaskItem renders native checkboxes inside the editable document. */}
      <fieldset disabled={disabled} className={`flex min-w-0 items-start gap-1 ${fillHeight ? 'min-h-0 flex-1' : ''}`}>
        <EditorContent editor={editor} className={`min-w-0 flex-1 ${fillHeight ? 'h-full' : ''}`} />
        {copy && text && <CopyFieldValue value={text} labels={copy} />}
      </fieldset>
      {blocks.popup}
      {editor && !disabled && session?.editing && <Formatting editor={editor} dark={appearance.dark} t={t} />}
    </div>
  )
}
