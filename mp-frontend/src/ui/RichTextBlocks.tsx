import { Mention, type MentionOptions } from '@tiptap/extension-mention'
import { closeHistory } from '@tiptap/pm/history'
import { Extension, type ChainedCommands, type Editor } from '@tiptap/react'
import { Suggestion, SuggestionPluginKey, type SuggestionOptions, type SuggestionProps } from '@tiptap/suggestion'
import {
  IconBlockquote, IconCheckbox, IconH1, IconH2, IconH3, IconH4, IconH5, IconH6,
  IconList, IconListNumbers, IconMinus, IconPilcrow, IconSourceCode,
} from '@tabler/icons-react'
import { useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { menuRow, menuSurface } from '../components/ui/dropdown-menu'
import { ControlPortalContext } from './control-portal'

type Kind = 'paragraph' | 'heading' | 'bulletList' | 'orderedList' | 'taskList' | 'blockquote' | 'codeBlock' | 'horizontalRule'
export type BlockLabels = (key: Kind | 'insertBlock' | 'moveBlock') => string
type Block = {
  kind: Kind
  icon: typeof IconList
  level?: number
  apply: (command: ChainedCommands) => ChainedCommands
}

const levels = [1, 2, 3, 4, 5, 6] as const
const headings = [IconH1, IconH2, IconH3, IconH4, IconH5, IconH6]
const blocks: Block[] = [
  { kind: 'paragraph', icon: IconPilcrow, apply: chain => chain.setParagraph() },
  ...levels.map((level, index): Block => ({
    kind: 'heading', icon: headings[index], level, apply: chain => chain.setHeading({ level }),
  })),
  { kind: 'bulletList', icon: IconList, apply: chain => chain.toggleBulletList() },
  { kind: 'orderedList', icon: IconListNumbers, apply: chain => chain.toggleOrderedList() },
  { kind: 'taskList', icon: IconCheckbox, apply: chain => chain.toggleTaskList() },
  { kind: 'blockquote', icon: IconBlockquote, apply: chain => chain.setBlockquote() },
  { kind: 'codeBlock', icon: IconSourceCode, apply: chain => chain.setCodeBlock() },
  { kind: 'horizontalRule', icon: IconMinus, apply: chain => chain.setHorizontalRule() },
]

function label(block: Block, t: BlockLabels) {
  return block.level ? t(block.kind) + ' ' + block.level : t(block.kind)
}

type Menu<Item> = { options: SuggestionProps<Item, Item>; index: number }

function useSuggestionMenu<Item>(title: string, renderItem: (item: Item) => ReactNode) {
  const portal = useContext(ControlPortalContext)
  const list = useRef<HTMLDivElement>(null)
  const id = useId()
  const [menu, setMenu] = useState<Menu<Item>>()
  const render = useCallback<NonNullable<SuggestionOptions<Item, Item>['render']>>(() => {
    let current: Menu<Item> | undefined
    function update(next?: Menu<Item>) {
      current = next
      setMenu(next)
    }
    return {
      onUpdate(options) {
        if (!options.loading) update(options.items.length ? { options, index: 0 } : undefined)
      },
      onExit: () => update(),
      onKeyDown({ event }) {
        if (!current || event.isComposing) return false
        const { index, options } = current
        const count = options.items.length
        if (event.key === 'Enter') options.command(options.items[index])
        else if (event.key === 'ArrowDown') update({ options, index: (index + 1) % count })
        else if (event.key === 'ArrowUp') update({ options, index: (index + count - 1) % count })
        else return false
        return true
      },
    }
  }, [])

  const options = menu?.options
  useLayoutEffect(() => {
    // Tiptap follows the caret and flips the popup near the viewport edges.
    // The existing portal keeps it inside the current theme.
    if (options && list.current) return options.mount(list.current)
  }, [options])
  useLayoutEffect(() => {
    if (menu) list.current?.children[menu.index]?.scrollIntoView({ block: 'nearest' })
  }, [menu])

  return {
    render,
    attributes: menu ? { 'aria-controls': id, 'aria-activedescendant': id + '-' + menu.index } : undefined,
    popup: menu && createPortal(
      <div ref={list} role="listbox" id={id} aria-label={title}
        className={`${menuSurface} z-40 max-h-[min(18rem,45dvh)]! max-w-[95vw] overscroll-contain wrap-anywhere`}
        onMouseDown={event => event.preventDefault()}>
        {menu.options.items.map((item, index) => (
          <div role="option" key={index} id={id + '-' + index} aria-selected={menu.index === index}
            className={`${menuRow} aria-selected:bg-maia-accent aria-selected:text-accent-foreground hover:bg-maia-accent`}
            onClick={() => menu.options.command(item)}>
            {renderItem(item)}
          </div>
        ))}
      </div>, portal?.current ?? document.body,
    ),
  }
}

// Swap the neighbour across the selection. ProseMirror then maps the caret
// and marks with the moved blocks, including the contents of an entire list.
function moveBlock(editor: Editor, direction: -1 | 1) {
  const { doc, selection, tr } = editor.state
  const range = selection.$from.blockRange(selection.$to, node => node === doc)
  if (!range || !editor.isEditable) return false
  const { start, end, startIndex, endIndex } = range
  const adjacent = doc.maybeChild(direction < 0 ? startIndex - 1 : endIndex)
  if (!adjacent) return true
  if (direction < 0) tr.insert(end, adjacent).delete(start - adjacent.nodeSize, start)
  else tr.delete(end, end + adjacent.nodeSize).insert(start, adjacent)
  editor.view.dispatch(closeHistory(tr).scrollIntoView())
  return true
}

export function useBlockMenu(t: BlockLabels) {
  const { render, ...menu } = useSuggestionMenu<Block>(t('insertBlock'), block => <>
    <block.icon aria-hidden className="size-icon-sm shrink-0 text-muted" />
    {label(block, t)}
  </>)
  const labels = useRef(t)
  useLayoutEffect(() => { labels.current = t }, [t])

  // Keep the extension attached to the same editor across language changes.
  const extension = useMemo(() => Extension.create({
    name: 'blockCommands',
    priority: 110,
    addKeyboardShortcuts() {
      return {
        'Alt-ArrowUp': () => moveBlock(this.editor, -1),
        'Alt-ArrowDown': () => moveBlock(this.editor, 1),
      }
    },
    addProseMirrorPlugins() {
      return [Suggestion<Block, Block>({
        editor: this.editor,
        char: '/',
        startOfLine: true,
        allow: ({ state, range }) => {
          const { $from } = state.selection
          return $from.parent.type.name === 'paragraph' && $from.start() === range.from
        },
        items: ({ query }) => blocks.filter(block => {
          const key = block.level ? 'h' + block.level : block.kind
          return (label(block, labels.current) + ' ' + key).toLowerCase().includes(query.toLowerCase())
        }),
        command: ({ editor, range, props }) => props.apply(editor.chain().focus().deleteRange(range)).run(),
        render,
      })]
    },
  }), [render])
  return { extension, ...menu }
}

export type MentionPerson = { id: string; label: string }
type People = readonly MentionPerson[] | ((query: string, signal: AbortSignal) => Promise<MentionPerson[]>)

export const MentionSchema = Mention.extend<MentionOptions<MentionPerson>>().configure({
  HTMLAttributes: { class: 'font-medium text-accent' },
})

export function useMentionMenu(label: string, people: People) {
  const { render, ...menu } = useSuggestionMenu<MentionPerson>(label, person => person.label)
  const remote = typeof people === 'function'
  const candidates = useRef(people)
  useLayoutEffect(() => { candidates.current = people }, [people])

  const extension = useMemo(() => MentionSchema.configure({
    suggestion: {
      // Each editor has one menu, so exitSuggestion(view) can dismiss either type on blur.
      pluginKey: SuggestionPluginKey,
      debounce: remote ? 180 : 0,
      items: ({ query, signal }) => typeof candidates.current === 'function'
        ? candidates.current(query, signal)
        : candidates.current.filter(person => person.label.toLowerCase().includes(query.toLowerCase())),
      render,
    },
  }), [render, remote])
  return { extension, ...menu }
}
