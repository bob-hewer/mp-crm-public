import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip'
import { Tooltip as Primitive } from '@base-ui/react/tooltip'
import { useContext, useEffect, useId, useState, type ComponentPropsWithRef, type ReactElement } from 'react'
import { ControlPortalContext } from './control-portal'

const surfaces = {
  neutral: 'dark:bg-maia-muted dark:text-foreground dark:ring-1 dark:ring-foreground/10 dark:shadow-md',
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
  placement?: Pick<Primitive.Positioner.Props, 'anchor' | 'side' | 'align' | 'sideOffset' | 'collisionAvoidance'>
  closeOnClick?: boolean
}

// Measure on demand so changing the viewport or a label needs no observer.
function clipped(trigger: Element | undefined) {
  if (!trigger) return false
  if (trigger.querySelector(':scope > [data-compact-action]')?.getClientRects().length) return true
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
    <Tooltip open={open} disableHoverablePopup={!hoverable} onOpenChange={(next, details) => {
      if (pinned || managed) return
      if (next && onlyOverflow && !clipped(details.trigger)) return details.cancel()
      setActive(next)
    }}>
      <TooltipTrigger render={trigger} aria-describedby={open ? id : undefined}
        delay={immediate ? 0 : 1000} closeOnClick={closeOnClick} disabled={!content} />
      <Primitive.Portal container={portal}>
        <Primitive.Positioner sideOffset={6} {...placement}
          className={`data-anchor-hidden:invisible ${!hoverable ? 'pointer-events-none!' : ''} ${pinned ? 'z-30' : 'z-40'}
            ${placement?.align === 'end' ? 'max-w-[max(7rem,var(--anchor-width))]' : 'max-w-(--available-width)'}`}>
          <TooltipContent {...popup} id={id} role="tooltip" aria-hidden={!open} data-tone={tone}
            className={`cursor-default whitespace-pre-wrap wrap-anywhere ${surfaces[tone]} ${popup?.className ?? ''} ${pinned
              ? 'max-w-72 rounded-lg px-1.5 py-0.5 leading-tight' : 'max-w-64'}`}>
            {content}
          </TooltipContent>
        </Primitive.Positioner>
      </Primitive.Portal>
    </Tooltip>
  )
}
