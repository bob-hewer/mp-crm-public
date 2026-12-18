import { DragDropProvider, PointerSensor, useDragOperation } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import type { ComponentProps, ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { Command } from './ActionMenu'
import { SortingTabsContext, ViewTab } from './ViewTabs'

type Reorder = { moveTab: (id: string, index: number) => void }
type ViewItem = Pick<ComponentProps<typeof ViewTab>, 'value' | 'name' | 'description' | 'icon' | 'badge'>

// Keep the full order for persistence and naming. Selecting a view from the
// menu borrows the last visible slot without writing a new preference.
export function viewTabLayout({ items, active, select, reorder, overflowLabel }: {
  items: ViewItem[]
  active: string
  select: (id: string) => void
  reorder?: (ids: string[]) => void
  overflowLabel?: string
}) {
  const limit = overflowLabel ? 5 : items.length
  const current = items.findIndex(tab => tab.value === active)
  // An unavailable saved view has its own non-sortable placeholder.
  const visible = items.slice(0, current < 0 ? limit - 1 : limit)
  if (current >= limit) visible[limit - 1] = items[current]
  const hidden = overflowLabel ? items.filter(item => !visible.includes(item)) : []
  const overflow = overflowLabel && hidden.length ? {
    label: overflowLabel,
    items: hidden.map<Command>(({ value, name, icon: Icon }) => ({
      id: value, label: name, icon: Icon && <Icon />, onClick: () => select(value),
    })),
  } : undefined
  function moveTab(id: string, index: number) {
    const start = visible.findIndex(tab => tab.value === id)
    if (start < 0 || start === index || !Number.isInteger(index) || index < 0 || index >= visible.length) return
    // Dragging across the borrowed slot makes that view part of the visible
    // order. Other drags leave the position of every hidden view unchanged.
    const promote = current >= limit && (start === limit - 1 || index === limit - 1)
    const ids = (promote ? [...visible, ...hidden] : items).map(tab => tab.value)
    ids.splice(index, 0, ...ids.splice(start, 1))
    reorder?.(ids)
  }
  return { visible, overflow, moveTab }
}

// Pointer drags begin on the label. The active tab's commands remain clickable.
const tabSensors = [PointerSensor.configure({
  preventActivation: event => !(event.target instanceof Element && event.target.closest('[role=tab]')),
})]

export function SortableViewTabs({ moveTab, children }: Reorder & { children: ReactNode }) {
  return <DragDropProvider sensors={tabSensors} onDragEnd={({ canceled, operation: { source } }) => {
    if (canceled || !isSortable(source)) return
    // dnd-kit invokes this in a transition. Commit the order before the next selection.
    flushSync(() => moveTab(String(source.id), source.index))
  }}><SortingState>{children}</SortingState></DragDropProvider>
}

function SortingState({ children }: { children: ReactNode }) {
  const { source } = useDragOperation()
  return <SortingTabsContext value={!!source}>{children}</SortingTabsContext>
}

export function SortableViewTab({ index, moveTab, ...props }: ComponentProps<typeof ViewTab> & Reorder & { index: number }) {
  const drag = useSortable({ id: props.value, index, transition: { duration: 150 } })
  return <ViewTab {...props} ref={drag.ref} dragging={drag.isDragSource} onKeyDownCapture={event => {
    if (!event.shiftKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    const tab = event.currentTarget.querySelector<HTMLElement>('[role=tab]')
    if (!tab || event.target !== tab) return
    event.preventDefault()
    event.stopPropagation()
    // Refresh Base UI's roving focus index after the DOM order changes.
    tab.blur()
    moveTab(props.value, index + (event.key === 'ArrowLeft' ? -1 : 1))
    requestAnimationFrame(() => tab.focus())
  }} />
}
