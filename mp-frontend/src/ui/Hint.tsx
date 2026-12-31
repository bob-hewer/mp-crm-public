import { Tooltip } from '@base-ui/react/tooltip'
import { useContext, useEffect, useId, useState, type ComponentPropsWithRef, type ReactElement } from 'react'
import { ControlPortalContext, popupSurface } from './control-portal'

const surfaces = {
  neutral: popupSurface,
  danger: 'bg-danger-surface text-danger ring ring-danger/30 shadow-md',
  warning: 'bg-warning-surface text-warning ring ring-warning/30 shadow-md',
}

type Props = {
  tone?: keyof typeof surfaces
  trigger: ReactElement
  content?: string
  onlyOverflow?: boolean
  pinned?: boolean
  managed?: boolean
  immediate?: boolean
  hoverable?: boolean
  popup?: Pick<ComponentPropsWithRef<'div'>, 'ref' | 'className' | 'onMouseDown' | 'onMouseLeave'>
  placement?: Pick<Tooltip.Positioner.Props, 'anchor' | 'side' | 'align' | 'sideOffset' | 'collisionAvoidance'>
  closeOnClick?: boolean
}

// Measure on demand so changing the viewport or a label needs no observer.
function clipped(trigger: Element | undefined) {
  if (!trigger) return false
  return [trigger, ...trigger.querySelectorAll('.truncate')].some(node => node.scrollWidth > node.clientWidth)
}

export function Hint({ content, trigger, onlyOverflow, closeOnClick, managed, pinned = false, immediate = false, hoverable = !pinned, placement, tone = 'neutral', popup }: Props) {
  const portal = useContext(ControlPortalContext)
  const id = useId()
  const [active, setActive] = useState(false)
  // Explicit activation takes over from hover. Escape must release both.
  if (active && (pinned || managed)) setActive(false)
  const open = (pinned || (!managed && active)) && !!content
  // The focused control can consume Escape before Base UI sees it.
  // Close any independently hovered hint on the same keystroke.
  useEffect(() => {
    if (!active) return
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.isComposing) setActive(false)
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [active])
  return (
    <Tooltip.Root open={open} disableHoverablePopup={!hoverable} onOpenChange={(next, details) => {
      if (pinned || managed) return
      if (next && onlyOverflow && !clipped(details.trigger)) return details.cancel()
      setActive(next)
    }}>
      <Tooltip.Trigger render={trigger} aria-describedby={open ? id : undefined}
        delay={immediate ? 0 : 1000} closeOnClick={closeOnClick} disabled={!content} />
      <Tooltip.Portal container={portal}>
        <Tooltip.Positioner sideOffset={6} {...placement}
          className={`data-anchor-hidden:invisible ${!hoverable ? 'pointer-events-none!' : ''} ${pinned ? 'z-30' : 'z-40'}
            ${placement?.align === 'end' ? 'max-w-[max(7rem,var(--anchor-width))]' : 'max-w-(--available-width)'}`}>
          <Tooltip.Popup {...popup} id={id} role="tooltip" data-tone={tone}
            className={`cursor-default whitespace-pre-wrap wrap-anywhere rounded-md ${surfaces[tone]} ${popup?.className ?? ''} ${pinned
              ? 'max-w-72 px-1.5 py-0.5 text-xs leading-tight' : 'max-w-64 px-2 py-1 text-sm'}`}>
            {content}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}
