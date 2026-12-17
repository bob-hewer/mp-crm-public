import { PointerSensor, useDraggable, useDragDropManager, useDroppable } from '@dnd-kit/react'
import { IconGripVertical } from '@tabler/icons-react'
import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import type { Direction } from '../ui/records/record-outline'
import { SlotKeyboard } from '../ui/records/SortableRecords'
import { placementId, type FieldLocation, type RowLocation } from './card-layout-model'
import { maximumWidth, resizeRow } from './layout-rows'
import { useLabels } from './runtime'

type Preview = (widths?: number[]) => void
export type TileDimensions = {
  index: number; capacity: number; widths: number[]; names: string[]; current: number[]; preview: Preview
}

type Props = {
  linearGrip?: boolean
  dark: boolean; caption: string; location: FieldLocation
  accepts: (source: FieldLocation) => boolean
  dimensions?: TileDimensions; resize: (widths: number[]) => void
}

const highlight = 'bg-record-selection/10 inset-ring-2 inset-ring-record-selection'

// Explicit and automatic widths use exactly the same grid, including when
// the enclosing widget is narrower than the nominal 640/1280 px card.
export function LayoutGrid({ capacity, children }: {
  capacity: number; children: (preview: number[] | undefined, show: Preview) => ReactNode
}) {
  const [preview, show] = useState<number[]>()
  return <div data-layout-grid={capacity} className={'grid min-w-0 grid-cols-1 items-start ' +
    (capacity === 8 ? '@min-[480px]/widget:grid-cols-8 ' : '@min-[480px]/widget:grid-cols-4 ')}>
    {children(preview, show)}
  </div>
}

export function LayoutSpace({ location, free, accepts, children, append, zone, visible }: {
  location: RowLocation; append?: 'section' | 'block'; free: number; accepts: (source: FieldLocation) => boolean; children?: ReactNode
  zone?: string; visible?: boolean
}) {
  const { ref, isDropTarget } = useDroppable({
    id: zone ?? 'row:' + location.tab + ':' + location.group + ':' + location.row,
    data: { location, free, append }, accept: item => free > 0 && !!item.data.location &&
      (!append || visible || item.manager?.dragOperation.activatorEvent instanceof KeyboardEvent) && accepts(item.data.location),
  })
  if (append && !visible) return <div ref={ref} data-layout-anchor={zone} aria-hidden className="pointer-events-none absolute size-px opacity-0" />
  return <div ref={ref} data-layout-space={free} data-new-row={append} data-drop-slot={isDropTarget || undefined}
    data-layout-anchor={zone}
    style={append ? undefined : { gridColumn: 'span ' + free }}
    className={'relative flex min-h-control-md min-w-0 items-center justify-center self-stretch rounded-md ' +
      (append ? 'col-span-full w-full border border-dashed border-accent/50 text-sm text-muted ' : '@max-[480px]/widget:hidden ') +
      (isDropTarget ? highlight : '')}>
    {children}
  </div>
}

export function useLayoutStep() {
  const manager = useDragDropManager()
  return function step(direction: Direction, includeGaps: boolean) {
    const source = manager?.dragOperation.source
    if (!manager || !source) return
    const target = (manager.dragOperation.target ?? source).id
    // Visit fields and empty rows in display order. Shift also visits the
    // unused portion of partially filled rows without trapping focus there.
    const slots = [...manager.registry.droppables]
      .filter(slot => slot.accepts(source) && slot.element?.getClientRects().length &&
        (includeGaps || slot.data.append || slot.id === target || !slot.data.free || !slot.element.parentElement?.querySelector('[data-placement]')))
      .sort((a, b) => a.element!.compareDocumentPosition(b.element!) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
    const current = slots.findIndex(slot => slot.id === target)
    const next = slots[current + (direction === 'up' || direction === 'left' ? -1 : 1)]
    if (current < 0 || !next) return
    void manager.actions.setDropTarget(next.id)
    next.element?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

// A short click belongs to the underlying field. The pointer sensor applies
// its movement threshold to the tile, while keyboard focus stays on a handle.
const sensors = [PointerSensor.configure({
  activatorElements: source => [source.element],
  preventActivation(event) {
    return event.target instanceof Element && !!event.target.closest(
      'input, textarea, select, a, [contenteditable=true], [role=separator], button:not([data-field-view]), [data-field-mode=edit]')
  },
}), SlotKeyboard]

export function LayoutLayer({ dark, caption, location, dimensions, resize, accepts, linearGrip }: Props) {
  const { t } = useLabels(dark)
  const step = useLayoutStep()
  const id = placementId(location)
  const { ref: drag, handleRef, isDragSource } = useDraggable({ id, data: { location, step }, sensors })
  const { ref: drop, isDropTarget } = useDroppable({
    id, data: { location, insert: linearGrip }, accept: item => !!item.data.location && accepts(item.data.location),
  })
  const mount = useCallback((element: HTMLDivElement | null) => {
    drag(element?.closest('[data-placement]') ?? null)
    handleRef(element)
    drop(element)
  }, [drag, drop, handleRef])

  return <>
    <div ref={mount} role="button" tabIndex={0} data-placement-handle="" aria-label={caption}
      data-drop-slot={isDropTarget && !isDragSource || undefined}
      className={'group/handle pointer-events-none absolute inset-0 rounded-md focus-visible:inset-ring focus-visible:inset-ring-accent ' +
        (isDropTarget && !isDragSource ? highlight : '')}>
      {linearGrip && <span data-layout-position="row"
        className="pointer-events-auto absolute start-0 top-1/2 z-10 flex w-3 -translate-y-1/2 cursor-grab touch-none text-muted
          opacity-0 group-hover/row:opacity-100 group-focus-visible/handle:opacity-100 pointer-coarse:opacity-100 active:cursor-grabbing">
        <IconGripVertical aria-hidden className="h-5 w-3" />
      </span>}
    </div>
    {dimensions && <PlacementWidth label={t('resizePlacement') + ' ' + caption} dimensions={dimensions} resize={resize} />}
  </>
}

function PlacementWidth({ label, dimensions, resize }: {
  label: string; dimensions: TileDimensions; resize: Props['resize']
}) {
  const { widths, index, capacity, preview, current } = dimensions
  const units = widths[index]
  const maxUnits = maximumWidth(widths, index, capacity)
  const stop = useRef<() => void>(undefined)
  useLayoutEffect(() => () => stop.current?.(), [units, maxUnits, capacity])
  const clamp = (value: number) => Math.max(1, Math.min(maxUnits, value))
  function begin(event: PointerEvent<HTMLSpanElement>) {
    if (event.button !== 0 || stop.current) return
    const handle: HTMLSpanElement = event.currentTarget
    const grid = handle.closest<HTMLElement>('[data-layout-grid]')
    if (!grid) return
    const columnWidth = grid.getBoundingClientRect().width / capacity
    if (!columnWidth) return
    event.preventDefault()
    event.stopPropagation()
    const { pointerId, clientX } = event
    handle.focus({ preventScroll: true })
    handle.setPointerCapture(pointerId)
    const events = new AbortController()
    const { signal } = events
    const width = (x: number) => clamp(units + Math.round((x - clientX) / columnWidth))
    const cancel = () => {
      events.abort()
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      preview()
      stop.current = undefined
    }
    let previous = units
    stop.current = cancel
    handle.addEventListener('pointermove', next => {
      if (next.pointerId !== pointerId) return
      const value = width(next.clientX)
      if (value === previous) return
      previous = value
      preview(resizeRow(widths, index, value, capacity))
    }, { signal })
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      handle.addEventListener(type, end => {
        if (end.pointerId !== pointerId) return
        cancel()
        const value = width(end.clientX)
        if (type === 'pointerup' && value !== units) resize(resizeRow(widths, index, value, capacity))
      }, { signal })
    }
    window.addEventListener('blur', cancel, { signal })
    window.addEventListener('keydown', key => {
      if (key.key !== 'Escape') return
      key.preventDefault()
      key.stopPropagation()
      cancel()
    }, { signal, capture: true })
  }
  return <span role="separator" aria-label={label} tabIndex={0}
    aria-orientation="vertical" aria-valuemin={1} aria-valuemax={maximumWidth(current, index, capacity)} aria-valuenow={current[index]}
    className="absolute inset-y-0 end-0 z-10 hidden w-2 cursor-col-resize touch-none justify-end rounded-sm @min-[480px]/widget:flex
      after:w-0.5 after:rounded-full after:bg-transparent hover:after:bg-accent focus-visible:after:bg-accent"
    onPointerDown={begin} onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      event.stopPropagation()
      const value = clamp(units + (event.key === 'ArrowLeft' ? -1 : 1))
      if (!stop.current && value !== units) resize(resizeRow(widths, index, value, capacity))
    }} />
}
