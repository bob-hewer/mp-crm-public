import { EditorContent, useEditor, useEditorState, type Editor, type JSONContent } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import {
  IconArrowBackUp, IconArrowForwardUp, IconBlockquote, IconBold, IconCode, IconH2,
  IconItalic, IconList, IconListNumbers, IconStrikethrough, IconUnderline,
} from '@tabler/icons-react'
import { useEffect, useRef } from 'react'
import { ButtonControl, ToggleControl } from './ActionControls'
import type { TileControl } from './TiledField'
import { controlProps } from './control-appearance'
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

type Labels = (key: typeof tools[number][0] | 'undoEdit' | 'redoEdit' | 'formatting') => string

function Formatting({ editor, dark, t }: { editor: Editor; dark: boolean; t: Labels }) {
  const state = useEditorState({
    editor,
    selector: ({ editor }) => ({
      active: tools.map(([type]) => editor.isActive(type)),
      undo: editor.can().undo(), redo: editor.can().redo(),
    }),
  })
  const appearance = { variant: 'ghost', dark, tone: 'content', radius: 'rounded-md', border: { line: 'solid' } } as const
  return (
    <div role="group" aria-label={t('formatting')} className="flex flex-wrap gap-0.5 border-t border-divider py-1">
      {tools.map(([type, Icon, run], index) => (
        <ToggleControl key={type} label={t(type)} title={t(type)} iconOnly leading={<Icon />}
          pressed={state.active[index]} onPressedChange={() => run(editor)} appearance={appearance}
          activeTone="accent" activeVariant="soft" onMouseDown={event => event.preventDefault()} />
      ))}
      <ButtonControl label={t('undoEdit')} title={t('undoEdit')} iconOnly leading={<IconArrowBackUp />}
        disabled={!state.undo} appearance={appearance} onClick={() => editor.chain().focus().undo().run()} />
      <ButtonControl label={t('redoEdit')} title={t('redoEdit')} iconOnly leading={<IconArrowForwardUp />}
        disabled={!state.redo} appearance={appearance} onClick={() => editor.chain().focus().redo().run()} />
    </div>
  )
}

// Keep the document as structured data. This editing surface is for the
// StarterKit subset used by the preview, never a lossy import of arbitrary HTML.
export function RichTextControl({ appearance, disabled, label, t, value, onValueChange }: TileControl & {
  t: Labels
  value: RichTextValue
  onValueChange: (value: RichTextValue) => void
}) {
  const session = useFieldSession()
  const frame = controlProps(appearance, 'input')
  const local = useRef(value)
  const editor = useEditor({
    extensions: [StarterKit.configure({ link: false, trailingNode: false })],
    injectCSS: false,
    editable: !disabled,
    content: value.doc,
    editorProps: { attributes: {
      role: 'textbox', 'aria-label': label, 'aria-multiline': 'true', 'data-field-enter': '',
      class: 'min-h-24 max-h-80 overflow-auto py-1 wrap-anywhere whitespace-pre-wrap outline-none ' +
        '[&_ul]:list-disc [&_ol]:list-decimal [&_:is(ul,ol)]:ps-5 [&_blockquote]:border-s-2 [&_blockquote]:border-accent ' +
        '[&_blockquote]:ps-2 [&_blockquote]:text-muted [&_h1]:text-xl [&_h2]:text-lg [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold ' +
        '[&_pre]:overflow-auto [&_code]:rounded [&_code]:bg-elevated [&_code]:px-1 [&_strong]:font-semibold [&_hr]:my-2',
    } },
    onUpdate: ({ editor }) => {
      local.current = { schemaVersion: 1, doc: editor.getJSON() }
      onValueChange(local.current)
    },
  })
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
    <div className={`${frame.className} h-auto! w-full min-w-0 flex-col items-stretch! gap-0!`}
      data-disabled={disabled ? '' : undefined} style={frame.style}>
      <EditorContent editor={editor} />
      {editor && !disabled && session?.editing && <Formatting editor={editor} dark={appearance.dark} t={t} />}
    </div>
  )
}
