import { Dialog } from '@base-ui/react/dialog'
import { Popover } from '@base-ui/react/popover'
import { Toast } from '@base-ui/react/toast'
import { IconAlertCircle, IconAlertTriangle, IconCircleCheck, IconInfoCircle, IconX } from '@tabler/icons-react'
import { useContext, useEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { FeedbackContext, SaveFeedbackContext } from './FeedbackLayer'
import { ButtonControl, dialogSecondary } from '../ActionControls'
import { Modal } from '../Modal'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext, popupSurface } from '../control-portal'
import { textClasses, type TextSize } from '../typography'

const themes = {
  info: { icon: IconInfoCircle, color: 'text-blue-600', dark: 'text-blue-300', fill: 'bg-blue-500/10 ring-blue-500/20' },
  success: { icon: IconCircleCheck, color: 'text-emerald-700', dark: 'text-emerald-300', fill: 'bg-emerald-500/10 ring-emerald-500/20' },
  warning: { icon: IconAlertTriangle, color: 'text-amber-700', dark: 'text-amber-300', fill: 'bg-amber-500/10 ring-amber-500/20' },
  error: { icon: IconAlertCircle, color: 'text-red-700', dark: 'text-red-300', fill: 'bg-red-500/10 ring-red-500/20' },
}

export type MessageTone = keyof typeof themes
type ToneProps = { tone: MessageTone; dark: boolean }
type Message<Description = string> = { title: string; description?: Description }
const { border, radius } = defaultAppearance
const timeouts = { success: 1000, warning: 2000, error: 3000, info: undefined }

// Expiry only removes the popup. A caller's dismiss action may discard an edit.
function FloatingMessage({ timeout, ...props }: ComponentProps<'div'> & { timeout?: number }) {
  const [expired, expire] = useState(false)
  const [hovered, hover] = useState(false)
  const [focused, focus] = useState(false)
  const remaining = useRef(timeout)
  const paused = hovered || focused
  useEffect(() => {
    if (!timeout || paused) return
    const delay = remaining.current ?? timeout
    const start = Date.now()
    const timer = setTimeout(() => expire(true), delay)
    return () => {
      clearTimeout(timer)
      remaining.current = Math.max(0, delay - (Date.now() - start))
    }
  }, [timeout, paused])
  if (!timeout) return <div {...props} />
  if (expired) return null
  return <div {...props} onPointerEnter={event => hover(event.pointerType !== 'touch')} onPointerLeave={() => hover(false)}
    onFocus={() => focus(true)} onBlur={() => focus(false)} />
}

function MessageIcon({ tone, dark }: ToneProps) {
  const theme = themes[tone]
  const Icon = theme.icon
  return <Icon aria-hidden className={`mt-0.5 size-icon-md shrink-0 ${dark ? theme.dark : theme.color}`} />
}

export function Alert({ tone, dark, title, description, dismiss, onClick, inline }: ToneProps & Message<string | ReactElement> & {
  inline?: boolean
  dismiss?: false | { label: string; onClick: () => void }
  onClick?: () => void
}) {
  const host = useContext(FeedbackContext)
  const layer = inline ? undefined : host
  const [hidden, hide] = useState<string>()
  const message = tone + title + (typeof description === 'string' ? description : '')
  if (hidden === message || layer && !layer.host) return null
  const close = dismiss ?? (layer && { label: layer.close, onClick: () => hide(message) })
  const content = (
    <div role={tone === 'error' ? 'alert' : 'status'}
      className={`flex items-start gap-2 rounded-lg p-3 ring-1 ring-inset ${themes[tone].fill}`}>
      <MessageIcon tone={tone} dark={dark} />
      <div className="min-w-0 flex-1 wrap-anywhere">
        {onClick ? <button type="button" className={`cursor-pointer text-start ${textClasses('link')}`}
          onClick={onClick}>{title}</button> : <p className={textClasses('h6')}>{title}</p>}
        {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
      </div>
      {close && <ButtonControl {...close} iconOnly leading={<IconX />}
        appearance={{ dark, border, radius, tone: 'content', variant: 'link' }} />}
    </div>
  )
  return layer?.host ? createPortal(<FloatingMessage key={message} timeout={dismiss === false ? undefined : timeouts[tone]}
    className="w-fit max-w-2xl shrink-0 rounded-lg bg-surface text-content shadow-md"
    onClick={event => event.stopPropagation()}>{content}</FloatingMessage>, layer.host) : content
}

export function SaveFeedback({ tone, dark, title, description, children }: Message<ReactNode> & {
  tone: 'success' | 'error'; dark: boolean; children?: ReactNode
}) {
  const host = useContext(SaveFeedbackContext)
  if (host === null) return null
  const color = tone === 'success'
    ? dark ? 'bg-emerald-950 text-emerald-100' : 'bg-emerald-100 text-emerald-950'
    : dark ? 'bg-red-950 text-red-100' : 'bg-red-100 text-red-950'
  const content = <FloatingMessage key={tone + title} timeout={children ? undefined : timeouts[tone]}
    role={tone === 'error' ? 'alert' : 'status'}
    className={`flex max-w-2xl items-start gap-2 rounded-lg p-3 shadow-md ${color}`}>
    <MessageIcon tone={tone} dark={dark} />
    <div className="min-w-0 wrap-anywhere">
      <p className={textClasses('h6')}>{title}</p>
      {description && <div className="mt-1 text-sm">{description}</div>}
      {children && <div className="mt-2 flex flex-wrap gap-2">{children}</div>}
    </div>
  </FloatingMessage>
  return host ? createPortal(content, host) : content
}

type Notification = Message & { tone: MessageTone; persistent?: boolean }

export function useNotification() {
  const manager = Toast.useToastManager<{ tone: MessageTone }>()
  return ({ title, description, tone, persistent }: Notification) => manager.add({
    title, description, data: { tone }, timeout: persistent ? 0 : timeouts[tone],
    priority: tone === 'error' ? 'high' : 'low',
  })
}

const positions = {
  topLeft: 'top-3 start-3 flex-col', topCenter: 'top-3 left-1/2 -translate-x-1/2 flex-col', topRight: 'top-3 end-3 flex-col',
  bottomLeft: 'bottom-3 start-3 flex-col-reverse', bottomCenter: 'bottom-3 left-1/2 -translate-x-1/2 flex-col-reverse',
  bottomRight: 'bottom-3 end-3 flex-col-reverse',
}

export type NotificationPosition = keyof typeof positions
type Notifications = { dark: boolean; label: string; closeLabel: string; position?: NotificationPosition }

function NotificationStack({ dark, label, closeLabel, position = 'topCenter' }: Notifications) {
  const portal = useContext(ControlPortalContext)
  const layer = useContext(FeedbackContext)
  const stack = position === 'topCenter' && layer?.host
  const { toasts } = Toast.useToastManager<{ tone: MessageTone }>()
  return (
    <Toast.Portal container={stack || portal}>
      <Toast.Viewport aria-label={label}
        className={`flex max-h-[90dvh] w-88 max-w-[calc(100%-1.5rem)] gap-2 overflow-auto p-1 outline-none empty:hidden ${stack ? 'flex-col' : 'fixed z-50 ' + positions[position]}`}>
        {toasts.map(toast => (
          <Toast.Root key={toast.id} toast={toast} swipeDirection={['right', 'left']}
            className="flex translate-x-(--toast-swipe-movement-x) items-start gap-2 rounded-lg border-card border-outline bg-surface
              p-3 text-content shadow-sm outline-none data-limited:hidden data-starting-style:opacity-0 data-ending-style:opacity-0
              motion-safe:not-data-swiping:transition motion-safe:duration-150">
            <MessageIcon tone={toast.data?.tone ?? 'info'} dark={dark} />
            <Toast.Content className="min-w-0 flex-1 wrap-anywhere">
              <Toast.Title className={textClasses('h6')} />
              <Toast.Description className="mt-0.5 text-sm text-muted" />
            </Toast.Content>
            {/* All four notifications stay expanded, so their close actions are always visible. */}
            <Toast.Close aria-hidden={false} render={<ButtonControl label={closeLabel} iconOnly leading={<IconX />}
              appearance={{ dark, border, radius, variant: 'link', tone: 'content' }} />} />
          </Toast.Root>
        ))}
      </Toast.Viewport>
    </Toast.Portal>
  )
}

export function NotificationProvider({ children, ...props }: Notifications & { children: ReactNode }) {
  return (
    <Toast.Provider limit={4}>
      {children}
      <NotificationStack {...props} />
    </Toast.Provider>
  )
}

export function MessageDialog({ open, onClose, dark, size = 'md', title, description, tone, confirm, discard, cancelLabel, onCancel, busy, error }: ToneProps & Message & {
  open: boolean
  size?: TextSize
  onClose: () => void
  confirm: { label: string; onClick: () => void; disabled?: boolean }
  discard?: { label: string; onClick: () => void }
  cancelLabel?: string
  onCancel?: () => void
  busy?: boolean
  error?: string
}) {
  const secondary = cancelLabel && <ButtonControl label={cancelLabel} disabled={busy}
    appearance={dialogSecondary(dark, size)} onClick={onCancel} />
  const cancel = !secondary || onCancel ? secondary : <Dialog.Close render={secondary} />
  return (
    <Modal open={open} title={null} onClose={onClose} initialFocus="dialog" dismissal={busy ? 'explicit' : 'escape'}>
      <div className="flex min-h-0 w-96 max-w-full flex-col gap-3 p-3">
        <div className="flex min-h-0 min-w-0 items-start gap-2 overflow-auto overscroll-contain">
          <MessageIcon tone={tone} dark={dark} />
          <div className="min-w-0 wrap-anywhere">
            <Dialog.Title className={textClasses('h6')}>{title}</Dialog.Title>
            {description && <Dialog.Description className="mt-1 text-sm text-muted">{description}</Dialog.Description>}
          </div>
        </div>
        {error && <Alert inline dark={dark} tone="error" title={error} />}
        <div className="flex shrink-0 flex-wrap justify-end gap-2">
          {!discard && cancel}
          <ButtonControl {...confirm} loading={busy ? 'left' : undefined}
            appearance={{ dark, size, border, radius, variant: 'solid', tone: tone === 'error' ? 'danger' : 'accent' }} />
          {discard && <ButtonControl {...discard} disabled={busy} appearance={dialogSecondary(dark, size)} />}
          {discard && cancel}
        </div>
      </div>
    </Modal>
  )
}

export function MessagePopover({ title, description, trigger }: Message<ReactNode> & { trigger: ReactElement }) {
  const portal = useContext(ControlPortalContext)
  return (
    <Popover.Root>
      <Popover.Trigger render={trigger} />
      <Popover.Portal container={portal}>
        <Popover.Positioner sideOffset={4} className="z-40">
          <Popover.Popup className={`w-72 max-w-(--available-width) rounded-lg p-3 outline-none ${popupSurface}`}>
            <Popover.Title className={textClasses('h6')}>{title}</Popover.Title>
            <Popover.Description className="mt-1 text-sm text-muted">{description}</Popover.Description>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
