import { useEditorState, type Editor } from '@tiptap/react'
import { redoDepth, undoDepth } from '@tiptap/pm/history'
import {
  IconArrowBackUp, IconArrowForwardUp, IconBlockquote, IconBold, IconCode, IconH2,
  IconItalic, IconLink, IconList, IconListNumbers, IconStrikethrough, IconUnderline,
} from '@tabler/icons-react'
import { memo } from 'react'
import { ButtonControl, ToggleControl } from './ActionControls'
import { Hint } from './Hint'
import type { BlockLabels } from './RichTextBlocks'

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

export type RichTextLabels = (key: Parameters<BlockLabels>[0] | typeof tools[number][0] | 'undoEdit' | 'redoEdit' | 'formatting' | 'fieldCopyFailed' | 'descriptionPlaceholder') => string

type LinkAction = { label: string; prompt: string }

export const Formatting = memo(function Formatting({ editor, dark, t, commentLink }: {
  editor: Editor; dark: boolean; t: RichTextLabels; commentLink?: LinkAction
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

export const documentClasses = '[&_a]:crm-link [&_ul]:list-disc [&_ol]:list-decimal [&_:is(ul,ol)]:ps-5 [&_blockquote]:border-s-2 [&_blockquote]:border-accent ' +
  '[&_blockquote]:ps-2 [&_blockquote]:text-muted [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold ' +
  '[&_h1]:text-4xl [&_h2]:text-3xl [&_h3]:text-2xl [&_h4]:text-xl [&_h5]:text-lg [&_h6]:text-base ' +
  '[&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-elevated [&_pre]:p-2 [&_code]:rounded [&_code]:bg-elevated ' +
  '[&_p_code]:px-1 [&_strong]:font-semibold [&_hr]:my-2 [&_hr]:border-divider ' +
  '[&_ul[data-type=taskList]]:ps-0 [&_ul[data-type=taskList]>li]:flex [&_li>label]:me-2 ' +
  '[&_li>label>input]:size-icon-xs [&_li>label>input]:accent-accent [&_li>div]:min-w-0 [&_li>div]:flex-1 ' +
  '[&_li[data-checked=true]>div>p]:text-muted [&_li[data-checked=true]>div>p]:line-through'
