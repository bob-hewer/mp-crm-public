import { useDraggable, useDragDropManager, useDroppable } from '@dnd-kit/react'
import { useCallback, useRef, useState } from 'react'
import { Resizable } from 'react-resizable'
import type { Direction } from '../ui/records/record-outline'
import { MoreButton } from '../ui/MoreButton'
import { type Location } from './card-layout-model'
import { useLabels } from './runtime'

type Props = {
  dark: boolean; name: string; caption: string; location: Location; selected: boolean
  relation: boolean; relationsOnly: boolean
  inspect: (location: Location) => void; units: number; resize?: (units: number) => void
}

// The overlay is the handle. dnd-kit moves the actual field, preserving the
// complete label, value and dimensions in its feedback like the record list.
export function LayoutLayer({ dark, name, caption, location, selected, inspect, units, resize, relation, relationsOnly }: Props) {
  const { t } = useLabels(dark)
  const manager = useDragDropManager()
  function step(direction: Direction) {
    const source = manager?.dragOperation.source
    if (!manager || !source) return
    // Registration order can differ from presentation order after a swap.
    const slots = [...manager.registry.droppables]
      .filter(slot => slot.accepts(source) && slot.element?.getClientRects().length)
      .sort((a, b) => a.element!.compareDocumentPosition(b.element!) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
    const current = slots.findIndex(slot => slot.id === (manager.dragOperation.target ?? source).id)
    const next = slots[current + (direction === 'up' || direction === 'left' ? -1 : 1)]
    if (current < 0 || !next) return
    void manager.actions.setDropTarget(next.id)
    next.element?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  const { ref: drag, handleRef, isDragSource } = useDraggable({ id: name, data: { relation, relationsOnly, step } })
  const { ref: drop, isDropTarget } = useDroppable({
    id: name, accept: item => (!relationsOnly || item.data.relation) && (!item.data.relationsOnly || relation),
  })
  const mount = useCallback((element: HTMLDivElement | null) => {
    drag(element?.closest('[data-placement]') ?? null)
    handleRef(element)
    drop(element)
  }, [drag, drop, handleRef])
  const grip = <div ref={mount} data-placement-handle="" aria-label={caption} data-drop-slot={isDropTarget && !isDragSource || undefined}
    className={'absolute inset-0 cursor-grab touch-none rounded-md active:cursor-grabbing ' +
      'hover:inset-ring hover:inset-ring-accent focus-visible:inset-ring focus-visible:inset-ring-accent ' +
      (isDropTarget && !isDragSource ? 'bg-record-selection/10 inset-ring-2 inset-ring-record-selection' :
        selected ? 'inset-ring inset-ring-accent' : '')} />
  const [width, measure] = useState(0)
  const observer = useRef<ResizeObserver | undefined>(undefined)
  const watch = useCallback((element: HTMLDivElement | null) => {
    observer.current?.disconnect()
    if (!element || !window.ResizeObserver) return
    observer.current = new ResizeObserver(([entry]) => measure(entry.contentRect.width))
    observer.current.observe(element)
  }, [])
  const bounds = useRef({ total: 0, rest: 0 })
  return <>
    {grip}
    <MoreButton className="absolute start-0 top-0 z-10 h-control-md w-5 rounded-md bg-surface! opacity-60 hover:opacity-100"
      aria-label={t('placement') + ' ' + caption} onClick={() => inspect(location)} />
    {resize && <Resizable axis="x" width={width} height={0} minConstraints={[1, 0]} resizeHandles={['e']}
      onResizeStart={(_, { node }) => {
        const total = node.closest<HTMLElement>('[data-placement]')?.parentElement?.offsetWidth ?? 0
        bounds.current = { total, rest: width ? units * (total - width) / width : 0 }
      }}
      onResize={(_, { size }) => {
        const { total, rest } = bounds.current
        if (!total || !rest) return
        // Map the library's measured pixel width back to the row's grid weights.
        const weight = size.width * rest / Math.max(1, total - size.width)
        const next = Math.max(1, Math.min(8, Math.round(weight)))
        if (next !== units) resize(next)
      }}
      handle={<span role="separator" aria-label={t('resizePlacement') + ' ' + caption} tabIndex={0}
        aria-orientation="vertical" aria-valuemin={1} aria-valuemax={8} aria-valuenow={units}
        className="pointer-events-auto absolute inset-y-0 end-0 z-10 hidden w-1.5 cursor-col-resize touch-none bg-control-border hover:bg-accent focus-visible:bg-accent @lg/widget:block"
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          event.stopPropagation()
          resize(Math.max(1, Math.min(8, units + (event.key === 'ArrowLeft' ? -1 : 1))))
        }} />}>
      <div ref={watch} className="pointer-events-none absolute inset-0" />
    </Resizable>}
  </>
}
