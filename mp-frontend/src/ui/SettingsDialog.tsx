import { Dialog } from '@base-ui/react/dialog'
import { useLingui } from '@lingui/react'
import { IconX } from '@tabler/icons-react'
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useDraftGuard } from '../unsaved'
import { MessageDialog } from './feedback/Feedback'
import { ButtonControl, dialogSecondary } from './ActionControls'
import { ControlDisabledContext } from './ControlGroup'
import { FieldSet } from './field-presentation'
import { Modal } from './Modal'

// Compare local state with the values captured on mount, including invalid
// partial input. Pass immutable drafts, never projections recreated by reads.
export function useDialogChanges(...values: unknown[]) {
  const [initial] = useState(values)
  return values.some((value, index) => !Object.is(value, initial[index]))
}

// Nested editors can have independent drafts. Route changes must respect
// the same dismissal policy as Escape until the owning editor closes them.
export const SettingsDialogGuard = createContext<(() => () => void) | undefined>(undefined)

const Footer = createContext<HTMLElement | null | undefined>(undefined)

// A nested editor can own the command (including validation) and still
// render it in the footer. Outside a dialog, keep the action in place.
export function SettingsDialogActions({ children }: { children: ReactNode }) {
  const host = useContext(Footer)
  if (host === undefined) return <div>{children}</div>
  return host && createPortal(children, host)
}

type Props = {
  dark: boolean
  title: string
  onClose: () => void
  wide?: boolean
  dirty?: boolean
  busy?: boolean
  explicit?: boolean
  onSubmit?: () => void
  cancelLabel?: string
  footerClose?: boolean
  actions?: ReactNode
  children: ReactNode
}

export function SettingsDialog({ dark, title, onClose, wide, dirty = false, busy = false, explicit,
  onSubmit, cancelLabel, footerClose, actions, children }: Props) {
  const { i18n } = useLingui()
  const [confirm, ask] = useState(false)
  const [footer, setFooter] = useState<HTMLElement | null>(null)
  const register = useContext(SettingsDialogGuard)
  const protectedDialog = dirty || busy || !!explicit
  useDraftGuard(protectedDialog)
  useLayoutEffect(() => protectedDialog ? register?.() : undefined, [protectedDialog, register])
  function cancel() {
    if (busy) return
    if (dirty) ask(true)
    else onClose()
  }
  // Modal adds a 5px inset per side. Keep only the body scrollable.
  const panel = `@container flex min-h-0 max-h-full max-w-full flex-col gap-2.5 p-1.25 ${wide ? 'w-[970px]' : 'w-[630px]'}`
  const content = <>
    <header className="flex shrink-0 items-center justify-between gap-2">
      <Dialog.Title className="truncate px-1 font-semibold">{title}</Dialog.Title>
      {!footerClose && <ButtonControl label={i18n._('crm.close')} appearance={{ ...dialogSecondary(dark), variant: 'ghost' }}
        iconOnly leading={<IconX />} onClick={cancel} />}
    </header>
    <div className="min-h-0 min-w-0 overflow-auto overscroll-contain">
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-2.5">
        <Footer.Provider value={footer}>{children}</Footer.Provider>
      </fieldset>
    </div>
    <footer ref={setFooter} className="flex shrink-0 flex-wrap items-center justify-end gap-2 empty:hidden">
      {(footerClose || cancelLabel) && <ButtonControl label={cancelLabel ?? i18n._('crm.close')}
        appearance={dialogSecondary(dark)} onClick={cancel} />}
      {actions}
    </footer>
  </>
  return <Modal title={null} open onClose={cancel} initialFocus="dialog" dismissal={protectedDialog ? 'explicit' : 'outside'}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <ControlDisabledContext.Provider value={busy}>
        {onSubmit ? <form className={panel} autoComplete="off" noValidate onSubmit={event => {
          event.preventDefault()
          event.stopPropagation()
          if (!busy) onSubmit()
        }}>{content}</form> : <div className={panel}>{content}</div>}
      </ControlDisabledContext.Provider>
      {confirm && <MessageDialog open dark={dark} tone="warning" title={i18n._('builder.discardTitle')}
        cancelLabel={i18n._('crm.cancel')} onClose={() => ask(false)}
        confirm={{ label: i18n._('builder.discard'), onClick: onClose }} />}
    </FieldSet>
  </Modal>
}
