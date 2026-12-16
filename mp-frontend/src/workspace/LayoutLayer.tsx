import { useDraggable, useDragDropManager, useDroppable } from '@dnd-kit/react'
import { IconGripVertical } from '@tabler/icons-react'
import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { cardMetrics } from '../ui/card/card-layout'
import type { Direction } from '../ui/records/record-outline'
import { placementId, type FieldLocation, type RowLocation } from './card-layout-model'
import { useLabels } from './runtime'

type Props = {
  dark: boolean; caption: string; location: FieldLocation; children: ReactNode
  accepts: (source: FieldLocation) => boolean
  units: number; maxUnits: number; resize?: (units: number) => void
}

const highlight = 'bg-record-selection/10 inset-ring-2 inset-ring-record-selection'
const columnWidth = cardMetrics.width[1] / 4

export function LayoutSpace({ location, free, accepts, children, append }: {
  location: RowLocation; append?: 'section' | 'block'; free: number; accepts: (source: FieldLocation) => boolean; children: ReactNode
}) {
  const { ref, isDropTarget } = useDroppable({
    id: (append ?? 'row') + ':' + location.tab + ':' + location.group + ':' + location.row,
    data: { location, free, append }, accept: item => free > 0 && !!item.data.location && accepts(item.data.location),
  })
  return <div ref={ref} data-layout-space={free} data-new-row={append} data-drop-slot={isDropTarget || undefined}
    className={'flex-1 relative flex min-h-control-md min-w-0 items-center justify-center self-stretch rounded-md ' +
      (append ? 'col-span-full w-full border border-dashed border-accent/50 text-sm text-muted ' : '') + (isDropTarget ? highlight : '')}>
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

// The overlay is the handle. dnd-kit moves the actual field, preserving the
// complete label, value and dimensions in its feedback like the record list.
export function LayoutLayer({ dark, caption, location, children, units, maxUnits, resize, accepts }: Props) {
  const { t } = useLabels(dark)
  const step = useLayoutStep()
  const id = placementId(location)
  const { ref: drag, handleRef, isDragSource } = useDraggable({ id, data: { location, step } })
  const { ref: drop, isDropTarget } = useDroppable({
    id, data: { location }, accept: item => !!item.data.location && accepts(item.data.location),
  })
  const mount = useCallback((element: HTMLDivElement | null) => {
    drag(element?.closest('[data-placement]') ?? null)
    handleRef(element)
    drop(element)
  }, [drag, drop, handleRef])

  return <>
    <div ref={mount} role="button" tabIndex={0} data-placement-handle="" aria-label={caption}
      data-drop-slot={isDropTarget && !isDragSource || undefined}
      className={'absolute inset-0 cursor-grab touch-none rounded-md active:cursor-grabbing ' +
        'hover:inset-ring hover:inset-ring-accent focus-visible:inset-ring focus-visible:inset-ring-accent ' +
        (isDropTarget && !isDragSource ? highlight : '')}>
      <IconGripVertical aria-hidden className="pointer-events-none absolute end-2 top-0 size-5 rounded bg-surface text-muted" />
    </div>
    {children}
    {resize && <PlacementWidth label={t('resizePlacement') + ' ' + caption}
      units={units} maxUnits={maxUnits} resize={resize} />}
  </>
}

function PlacementWidth({ label, units, maxUnits, resize }: {
  label: string; units: number; maxUnits: number; resize: (units: number) => void
}) {
  const [preview, show] = useState<number>()
  const stop = useRef<() => void>(undefined)
  useLayoutEffect(() => () => stop.current?.(), [units, maxUnits])
  const clamp = (value: number) => Math.max(1, Math.min(maxUnits, value))
  function begin(event: PointerEvent<HTMLSpanElement>) {
    if (event.button !== 0 || stop.current) return
    const handle: HTMLSpanElement = event.currentTarget
    const field = handle.closest<HTMLElement>('[data-placement]')
    if (!field) return
    event.preventDefault()
    event.stopPropagation()
    const { pointerId, clientX } = event
    handle.focus({ preventScroll: true })
    handle.setPointerCapture(pointerId)
    const events = new AbortController()
    const { signal } = events
    const width = (x: number) => clamp(units + Math.round((x - clientX) / columnWidth))
    // Preserve automatic widths on cancellation. Only a completed gesture
    // should turn this placement into an explicitly sized field.
    const cancel = () => {
      events.abort()
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      field.style.removeProperty('--layout-preview-width')
      show(undefined)
      stop.current = undefined
    }
    stop.current = cancel
    handle.addEventListener('pointermove', next => {
      if (next.pointerId !== pointerId) return
      const value = width(next.clientX)
      field.style.setProperty('--layout-preview-width', value * columnWidth + 'px')
      show(value)
    }, { signal })
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      handle.addEventListener(type, end => {
        if (end.pointerId !== pointerId) return
        cancel()
        const value = width(end.clientX)
        if (type === 'pointerup' && value !== units) resize(value)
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
    aria-orientation="vertical" aria-valuemin={1} aria-valuemax={maxUnits} aria-valuenow={preview ?? units}
    className="absolute inset-y-0 end-0 z-10 flex w-2 cursor-col-resize touch-none justify-end rounded-sm
      after:w-0.5 after:rounded-full after:bg-control-border hover:after:bg-accent focus-visible:after:bg-accent"
    onPointerDown={begin} onKeyDown={event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      event.stopPropagation()
      const value = clamp(units + (event.key === 'ArrowLeft' ? -1 : 1))
      if (!stop.current && value !== units) resize(value)
    }} />
}
