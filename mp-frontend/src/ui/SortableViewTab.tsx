import { DragDropProvider, PointerSensor, useDragOperation } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import type { ComponentProps, ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { SortingTabsContext, ViewTab } from './ViewTabs'

type Reorder = { moveTab: (id: string, index: number) => void }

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
