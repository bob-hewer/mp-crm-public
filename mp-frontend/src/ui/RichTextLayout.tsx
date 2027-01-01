import { TableKit } from '@tiptap/extension-table'
import { Node, useEditorState, type Editor } from '@tiptap/react'
import type { BlockLabels } from './RichTextBlocks'
import { ButtonControl } from './ActionControls'

const Columns = Node.create({
  name: 'columns', group: 'block', content: 'column{2,4}', isolating: true,
  parseHTML: () => [{ tag: 'div[data-columns]' }],
  renderHTML: ({ node }) => ['div', {
    'data-columns': node.childCount,
    class: 'grid gap-2',
    style: 'grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr))',
  }, 0],
})

const Column = Node.create({
  name: 'column', content: 'block+', isolating: true,
  parseHTML: () => [{ tag: 'div[data-column]' }],
  renderHTML: () => ['div', {
    'data-column': '', class: 'min-w-0 rounded-md border border-divider ps-5 pe-1 py-1 [&>*+*]:mt-2',
  }, 0],
})

export const layoutExtensions = [Columns, Column, TableKit.configure({
  table: { HTMLAttributes: { class: 'w-full table-fixed border-collapse' } },
  tableCell: { HTMLAttributes: { class: 'border border-divider p-1 align-top' } },
  tableHeader: { HTMLAttributes: { class: 'border border-divider bg-elevated p-1 align-top font-semibold' } },
})]

const edits = ['addRowAfter', 'deleteRow', 'addColumnAfter', 'deleteColumn', 'toggleHeaderRow', 'toggleHeaderColumn', 'deleteTable'] as const
export type TableEdit = typeof edits[number]

export function TableTools({ editor, t, dark }: { editor: Editor; t: BlockLabels; dark: boolean }) {
  const active = useEditorState({ editor, selector: ({ editor }) => editor.isActive('table') })
  return active && <div className="flex flex-wrap gap-1" role="group" aria-label={t('table')}>
    {edits.map(edit => <ButtonControl key={edit} label={t(edit)}
      appearance={{ variant: 'ghost', dark, tone: 'content', radius: 'rounded-md', border: { line: 'solid' } }}
      onMouseDown={event => event.preventDefault()} onClick={() => editor.chain().focus()[edit]().run()} />)}
  </div>
}
