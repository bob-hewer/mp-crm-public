import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle } from '../components/ui/dialog'
import { createContext, useContext, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { ControlDisabledContext, GroupSegment } from './ControlGroup'
import { ControlPortalContext } from './control-portal'
import { FeedbackLayer } from './feedback/FeedbackLayer'
import { workspaceSideInset } from './workspace-spacing'

// A parent draft can postpone publication while a nested dialog owns
// uncommitted input. Register even when the dialog renders in a portal.
export const ModalActivity = createContext<(() => () => void) | null>(null)

type ModalProps = {
  open: boolean
  keepMounted?: boolean
  onClose: () => void
  // Pass null when the content renders its own visible DialogPrimitive.Title.
  title: string | null
  anchor?: RefObject<HTMLElement | null>
  variant?: 'default' | 'card' | 'fullscreen'
  initialFocus?: 'dialog' | 'first'
  dismissal?: 'outside' | 'escape' | 'explicit'
  children: ReactNode
}

// Mount inside the portal so both measurements are available before the first paint.
function ModalViewport({ anchor, title, initialFocus, variant, children }: Pick<ModalProps, 'anchor' | 'title' | 'initialFocus' | 'variant' | 'children'>) {
  const viewport = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const trigger = anchor?.current
    const area = viewport.current
    const panel = popup.current
    if (!trigger || !area || !panel) return

    const place = () => {
      const bounds = area.getBoundingClientRect()
      const target = trigger.getBoundingClientRect()
      // The opening animation scales the painted box. Anchor the final layout size.
      const { offsetWidth: width, offsetHeight: height } = panel
      // Use the viewport inset as the gap. Prefer opening below the anchor.
      const gap = bounds.top
      const below = target.bottom + gap
      const above = target.top - gap - height
      const top = below + height > bounds.bottom && above >= bounds.top ? above : below
      const x = Math.max(0, Math.min(target.right - width, bounds.right - width) - bounds.left)
      const y = Math.max(0, Math.min(top, bounds.bottom - height) - bounds.top)
      panel.style.setProperty('--modal-left', `${x}px`)
      panel.style.setProperty('--modal-top', `${y}px`)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(area)
    observer.observe(panel)
    observer.observe(trigger)
    return () => {
      observer.disconnect()
      panel.style.removeProperty('--modal-left')
      panel.style.removeProperty('--modal-top')
    }
  }, [anchor])

  return (
    <DialogPrimitive.Viewport ref={viewport} className={`fixed z-30 flex items-center justify-center ${variant === 'card' || variant === 'fullscreen' ? 'inset-0' : 'inset-1'}`}>
      <DialogContent ref={popup} initialFocus={initialFocus === 'dialog' ? popup : undefined} finalFocus={anchor}
        style={variant === 'card' ? { paddingInline: workspaceSideInset } : undefined}
        className={`absolute top-(--modal-top) left-(--modal-left) max-h-full max-w-full
          flex flex-col gap-0 overflow-auto ${variant === 'fullscreen' ? 'h-full w-full rounded-none bg-page p-1.25 ring-0' :
            variant === 'card' ? 'w-max bg-page p-1.25' : 'w-max'}`}>
        {title !== null && <DialogTitle className="sr-only">{title}</DialogTitle>}
        <ControlPortalContext.Provider value={viewport}>
          <GroupSegment.Provider value={null}>
            <ControlDisabledContext.Provider value={false}><FeedbackLayer>{children}</FeedbackLayer></ControlDisabledContext.Provider>
          </GroupSegment.Provider>
        </ControlPortalContext.Provider>
      </DialogContent>
    </DialogPrimitive.Viewport>
  )
}

export function Modal({ open, keepMounted, onClose, title, anchor, initialFocus, variant, dismissal = 'escape', children }: ModalProps) {
  const portal = useContext(ControlPortalContext)
  const register = useContext(ModalActivity)
  useLayoutEffect(() => open ? register?.() : undefined, [open, register])
  return (
    <Dialog open={open} disablePointerDismissal={dismissal !== 'outside'} onOpenChange={(next, details) => {
      // A child editor or keyboard drag can consume Escape before the dialog handles it.
      if (details.reason === 'escape-key' && (details.event.defaultPrevented || dismissal === 'explicit')) return details.cancel()
      if (!next) onClose()
    }}>
      <DialogPortal container={portal} keepMounted={keepMounted}>
        <DialogOverlay />
        <ModalViewport variant={variant} title={title} anchor={anchor} initialFocus={initialFocus}>{children}</ModalViewport>
      </DialogPortal>
    </Dialog>
  )
}
