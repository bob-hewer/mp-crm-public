import { useDraggable, useDroppable } from '@dnd-kit/react'
import { useCallback, useRef } from 'react'
import { MoreButton } from '../ui/MoreButton'
import { type Location } from './card-layout-model'
import { useLabels } from './runtime'

type Props = {
  dark: boolean; name: string; caption: string; location: Location; selected: boolean
  inspect: (location: Location) => void; units: number; resize?: (units: number) => void
}

// Only the overlay is a drag handle. DnD attributes on a field would change
// its input semantics outside layout mode.
export function LayoutLayer({ dark, name, caption, location, selected, inspect, units, resize }: Props) {
  const { t } = useLabels(dark)
  const { ref: drag } = useDraggable({ id: name })
  const { ref: drop, isDropTarget } = useDroppable({ id: name })
  const mount = useCallback((element: HTMLDivElement | null) => { drag(element); drop(element) }, [drag, drop])
  const pointer = useRef<{ start: number; width: number; units: number; rest: number }>(undefined)
  return <>
    <div ref={mount} aria-label={caption} className={'absolute inset-0 cursor-default touch-none rounded-md ' +
      'hover:inset-ring hover:inset-ring-accent focus-visible:inset-ring focus-visible:inset-ring-accent ' +
      (isDropTarget ? 'bg-accent/15 inset-ring-2 inset-ring-accent' : selected ? 'inset-ring inset-ring-accent' : '')} />
    <MoreButton className="absolute start-0 top-0 z-10 h-control-md w-5 rounded-md bg-surface! opacity-60 hover:opacity-100"
      aria-label={t('placement') + ' ' + caption} onClick={() => inspect(location)} />
    {resize && <span role="separator" aria-label={t('resizePlacement') + ' ' + caption} tabIndex={0}
      aria-orientation="vertical" aria-valuemin={1} aria-valuemax={8} aria-valuenow={units}
      className="absolute inset-y-0 end-0 z-10 hidden w-1.5 cursor-col-resize touch-none bg-control-border hover:bg-accent focus-visible:bg-accent @lg/widget:block"
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        event.stopPropagation()
        resize(Math.max(1, Math.min(8, units + (event.key === 'ArrowLeft' ? -1 : 1))))
      }}
      onPointerDown={event => {
        if (event.button !== 0) return
        const field = event.currentTarget.parentElement!
        const total = field.parentElement!.offsetWidth
        const width = field.offsetWidth
        if (!width || total <= width) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        pointer.current = { start: event.clientX, width, rest: total - width, units }
      }}
      onPointerMove={event => {
        if (!pointer.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return
        const { start, width, rest, units: initial } = pointer.current
        const delta = event.clientX - start
        // Track the pointer against a fractional grid while neighboring weights stay fixed.
        const newWidth = Math.max(0, width + delta)
        const weight = initial * newWidth * rest / (width * Math.max(1, rest - delta))
        const next = Math.max(1, Math.min(8, Math.round(weight)))
        if (next !== units) resize(next)
      }}
      onLostPointerCapture={() => { pointer.current = undefined }} />}
  </>
}
