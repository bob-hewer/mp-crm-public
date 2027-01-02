import { PopoverContent } from '../../components/ui/popover'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '../../components/ui/alert-dialog'
import { Popover } from '@base-ui/react/popover'
import { Toast } from '@base-ui/react/toast'
import { IconAlertCircle, IconAlertTriangle, IconCircleCheck, IconInfoCircle, IconX } from '@tabler/icons-react'
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Alert as MaiaAlert, AlertAction, AlertDescription, AlertTitle, alertVariants } from '../../components/ui/alert'
import { Spinner } from '../../components/ui/spinner'
import { Button } from '../../components/ui/button'
import { FeedbackContext, SaveFeedbackContext } from './FeedbackLayer'
import { ModalActivity } from '../Modal'
import { ControlPortalContext } from '../control-portal'
import { textClasses, type TextSize } from '../typography'

const themes = {
  info: { icon: IconInfoCircle, color: 'text-blue-600', dark: 'text-blue-300' },
  success: { icon: IconCircleCheck, color: 'text-emerald-700', dark: 'text-emerald-300' },
  warning: { icon: IconAlertTriangle, color: 'text-amber-700', dark: 'text-amber-300' },
  error: { icon: IconAlertCircle, color: 'text-red-700', dark: 'text-red-300' },
}

export type MessageTone = keyof typeof themes
type ToneProps = { tone: MessageTone; dark: boolean }
type Message<Description = string> = { title: string; description?: Description }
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
  return <Icon aria-hidden className={`size-icon-md shrink-0 ${dark ? theme.dark : theme.color}`} />
}

const closeStyle = 'cursor-pointer text-inherit'

function MessagePanel({ tone, dark, title, description, onClick, titleLink, close, floating, children }: ToneProps & Message<ReactNode> & {
  onClick?: () => void
  titleLink?: boolean
  close?: { label: string; onClick: () => void } | false
  floating: boolean
  children?: ReactNode
}) {
  return <MaiaAlert role={tone === 'error' ? 'alert' : 'status'} data-tone={tone}
    variant={tone === 'error' ? 'destructive' : 'default'}
    className={floating ? 'min-w-0 max-w-2xl wrap-anywhere' : 'wrap-anywhere'}>
    <MessageIcon tone={tone} dark={dark} />
    <AlertTitle className="min-w-0">
      {onClick ? <button type="button" className={`cursor-pointer text-start ${titleLink ? 'crm-link' : 'hover:underline underline-offset-2'}`}
        onClick={onClick}>{title}</button> : title}
    </AlertTitle>
    {(description || children) && <AlertDescription className="min-w-0">
      {description}
      {children && <div className="mt-2 flex flex-wrap gap-2">{children}</div>}
    </AlertDescription>}
    {close && <AlertAction>
      <Button type="button" variant="ghost" size="icon-xs" className={closeStyle}
        aria-label={close.label} onClick={close.onClick}><IconX /></Button>
    </AlertAction>}
  </MaiaAlert>
}

export function Alert({ tone, dark, title, description, dismiss, onClick, titleLink, inline }: ToneProps & Message<string | ReactElement> & {
  inline?: boolean
  dismiss?: false | { label: string; onClick: () => void }
  onClick?: () => void
  titleLink?: boolean
}) {
  const host = useContext(FeedbackContext)
  const layer = inline ? undefined : host
  const [hidden, hide] = useState<string>()
  const message = tone + title + (typeof description === 'string' ? description : '')
  if (hidden === message || layer && !layer.host) return null
  const close = dismiss ?? (layer && { label: layer.close, onClick: () => hide(message) })
  const content = <MessagePanel {...{ tone, dark, title, description, onClick, titleLink, close }} floating={!!layer} />
  return layer?.host ? createPortal(<FloatingMessage key={message} timeout={dismiss === false ? undefined : timeouts[tone]}
    className="w-fit max-w-full shrink-0"
    onClick={event => event.stopPropagation()}>{content}</FloatingMessage>, layer.host) : content
}

export function SaveFeedback({ tone, dark, title, description, children }: Message<ReactNode> & {
  tone: 'success' | 'error'; dark: boolean; children?: ReactNode
}) {
  const host = useContext(SaveFeedbackContext)
  if (host === null) return null
  const content = <FloatingMessage key={tone + title} timeout={children ? undefined : timeouts[tone]}>
    <MessagePanel {...{ tone, dark, title, description }} floating>{children}</MessagePanel>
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
        {toasts.map(toast => {
          const tone = toast.data?.tone ?? 'info'
          return <Toast.Root key={toast.id} toast={toast} swipeDirection={['right', 'left']} data-tone={tone}
            className={alertVariants({ variant: tone === 'error' ? 'destructive' : 'default', className: `min-w-0 wrap-anywhere translate-x-(--toast-swipe-movement-x)
              outline-none data-limited:hidden data-starting-style:opacity-0 data-ending-style:opacity-0
              motion-safe:not-data-swiping:transition motion-safe:duration-150` })}>
            <MessageIcon tone={tone} dark={dark} />
            <Toast.Content className="min-w-0">
              <Toast.Title className="font-medium" />
              <Toast.Description className="mt-0.5 text-sm" />
            </Toast.Content>
            <AlertAction>
              <Toast.Close aria-hidden={false} aria-label={closeLabel}
                render={<Button type="button" variant="ghost" size="icon-xs" className={closeStyle}><IconX /></Button>} />
            </AlertAction>
          </Toast.Root>
        })}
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

export function MessageDialog({ open, onClose, dark, size = 'md', title, description, tone, confirm, discard, cancelLabel, onCancel, busy, error, icon: Icon = themes[tone].icon }: ToneProps & Message & {
  open: boolean
  size?: TextSize
  icon?: typeof IconAlertCircle
  onClose: () => void
  confirm: { label: string; onClick: () => void; disabled?: boolean }
  discard?: { label: string; onClick: () => void }
  cancelLabel?: string
  onCancel?: () => void
  busy?: boolean
  error?: string
}) {
  const portal = useContext(ControlPortalContext)
  const register = useContext(ModalActivity)
  useLayoutEffect(() => open ? register?.() : undefined, [open, register])
  const panel = useRef<HTMLDivElement>(null)
  const destructive = tone === 'error'
  const compact = destructive && !discard || size === 'sm'
  const cancel = cancelLabel && (onCancel
    ? <Button variant="outline" disabled={busy} onClick={onCancel}>{cancelLabel}</Button>
    : <AlertDialogCancel disabled={busy}>{cancelLabel}</AlertDialogCancel>)
  return (
    <AlertDialog open={open} onOpenChange={(next, details) => {
      if (busy || details.reason === 'escape-key' && details.event.defaultPrevented) return details.cancel()
      if (!next) onClose()
    }}>
      <AlertDialogContent container={portal} ref={panel} initialFocus={panel} size={compact ? 'sm' : 'default'}
        className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-auto overscroll-contain wrap-anywhere">
        <AlertDialogHeader>
          <AlertDialogMedia className={destructive ? 'bg-destructive/10 text-destructive' : dark ? themes[tone].dark : themes[tone].color}>
            <Icon aria-hidden />
          </AlertDialogMedia>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && <AlertDialogDescription>{description}</AlertDialogDescription>}
        </AlertDialogHeader>
        {error && <Alert inline dark={dark} tone="error" title={error} />}
        <AlertDialogFooter className="flex-wrap [&_button]:h-auto [&_button]:min-h-9 [&_button]:cursor-pointer [&_button]:whitespace-normal">
          {!discard && cancel}
          <AlertDialogAction variant={destructive ? 'destructive' : 'default'}
            disabled={busy || confirm.disabled} aria-busy={busy} onClick={confirm.onClick}>
            {busy && <Spinner data-icon="inline-start" />}
            {confirm.label}
          </AlertDialogAction>
          {discard && <Button variant="outline" disabled={busy} onClick={discard.onClick}>{discard.label}</Button>}
          {discard && cancel}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function MessagePopover({ title, description, trigger }: Message<ReactNode> & { trigger: ReactElement }) {
  const portal = useContext(ControlPortalContext)
  return (
    <Popover.Root>
      <Popover.Trigger render={trigger} />
      <Popover.Portal container={portal}>
        <Popover.Positioner sideOffset={4} className="z-40">
          <PopoverContent className={`w-72 max-w-(--available-width) p-3 outline-none`}>
            <Popover.Title className={textClasses('h6')}>{title}</Popover.Title>
            <Popover.Description className="mt-1 text-sm text-muted">{description}</Popover.Description>
          </PopoverContent>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
