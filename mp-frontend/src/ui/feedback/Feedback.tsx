import { Dialog } from '@base-ui/react/dialog'
import { Popover } from '@base-ui/react/popover'
import { Toast } from '@base-ui/react/toast'
import { IconAlertCircle, IconAlertTriangle, IconCircleCheck, IconInfoCircle, IconX } from '@tabler/icons-react'
import { useContext, type ReactElement, type ReactNode } from 'react'
import { ButtonControl } from '../ActionControls'
import { Modal } from '../Modal'
import { buttonTone } from '../button-preview'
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

function MessageIcon({ tone, dark }: ToneProps) {
  const theme = themes[tone]
  const Icon = theme.icon
  return <Icon aria-hidden className={`mt-0.5 size-icon-md shrink-0 ${dark ? theme.dark : theme.color}`} />
}

export function Alert({ tone, dark, title, description, dismiss }: ToneProps & Message<string | ReactElement> & {
  dismiss?: { label: string; onClick: () => void }
}) {
  return (
    <div role={tone === 'error' ? 'alert' : 'status'}
      className={`flex items-start gap-2 rounded-lg p-3 ring-1 ring-inset ${themes[tone].fill}`}>
      <MessageIcon tone={tone} dark={dark} />
      <div className="min-w-0 flex-1 wrap-anywhere">
        <p className={textClasses('h6')}>{title}</p>
        {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
      </div>
      {dismiss && <ButtonControl {...dismiss} iconOnly leading={<IconX />}
        appearance={{ dark, border, radius, tone: 'content', variant: 'ghost' }} />}
    </div>
  )
}

type Notification = Message & { tone: MessageTone; persistent?: boolean }

export function useNotification() {
  const manager = Toast.useToastManager<{ tone: MessageTone }>()
  return ({ title, description, tone, persistent }: Notification) => manager.add({
    title, description, data: { tone }, timeout: persistent ? 0 : undefined,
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

function NotificationStack({ dark, label, closeLabel, position = 'bottomRight' }: Notifications) {
  const portal = useContext(ControlPortalContext)
  const { toasts } = Toast.useToastManager<{ tone: MessageTone }>()
  return (
    <Toast.Portal container={portal}>
      <Toast.Viewport aria-label={label}
        className={`fixed z-50 flex max-h-[90dvh] w-88 max-w-[calc(100%-1.5rem)] gap-2 overflow-auto p-1 outline-none empty:hidden ${positions[position]}`}>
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
              appearance={{ dark, border, radius, variant: 'ghost', tone: 'content' }} />} />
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

export function MessageDialog({ open, onClose, dark, size, title, description, tone, confirm, discard, cancelLabel }: ToneProps & Message & {
  open: boolean
  size?: TextSize
  onClose: () => void
  confirm: { label: string; onClick: () => void }
  discard?: { label: string; onClick: () => void }
  cancelLabel?: string
}) {
  const cancel = cancelLabel && <Dialog.Close render={<ButtonControl label={cancelLabel}
    appearance={{ dark, size, border, radius, variant: 'ghost', tone: 'content' }} />} />
  return (
    <Modal open={open} title={title} onClose={onClose}>
      <div className="grid w-96 max-w-full gap-3 p-3">
        <div className="flex min-w-0 items-start gap-2">
          <MessageIcon tone={tone} dark={dark} />
          <div className="min-w-0 wrap-anywhere">
            <p className={textClasses('h6')}>{title}</p>
            {description && <Dialog.Description className="mt-1 text-sm text-muted">{description}</Dialog.Description>}
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {!discard && cancel}
          <ButtonControl {...confirm}
            appearance={{ dark, size, border, radius, variant: 'solid', tone: tone === 'error' ? buttonTone(dark, 'red') : 'accent' }} />
          {discard && <ButtonControl {...discard} appearance={{ dark, size, border, radius, variant: 'outline', tone: 'content' }} />}
          {discard && cancel}
        </div>
      </div>
    </Modal>
  )
}

export function MessagePopover({ title, description, trigger }: Message & { trigger: ReactElement }) {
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
