import { DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog'
import { useLingui } from '@lingui/react'
import { IconArrowLeft, IconX } from '@tabler/icons-react'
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

type SaveCommand = {
  // Only an ordinary save belongs here. Enter may have other effects,
  // including issuing a credential or enqueuing a job.
  onSave?: () => void
  saveDisabled?: boolean
}

export function ChangesDialog({ dark, onClose, onDiscard, onSave, saveDisabled, busy }: SaveCommand & {
  dark: boolean; onClose: () => void; onDiscard: () => void; busy?: boolean
}) {
  const { i18n } = useLingui()
  // A background conflict can revoke the save command while the question
  // is visible. Never turn a pending Yes into permission to discard.
  const [offerSave] = useState(!!onSave)
  const confirm = offerSave ? onSave : onDiscard
  function choose(command: () => void) {
    onClose()
    command()
  }
  return <MessageDialog open dark={dark} busy={busy} tone="warning" onClose={onClose}
    title={i18n._(offerSave ? 'builder.saveTitle' : 'builder.discardTitle')}
    cancelLabel={i18n._('crm.no')} onCancel={offerSave ? () => choose(onDiscard) : onClose}
    confirm={{ label: i18n._('crm.yes'), disabled: !confirm || offerSave && saveDisabled, onClick: () => confirm && choose(confirm) }} />
}

type Props = SaveCommand & {
  dark: boolean
  title: string
  onClose: () => void
  wide?: boolean
  fullScreen?: boolean
  dirty?: boolean
  busy?: boolean
  closingDisabled?: boolean
  explicit?: boolean
  onSubmit?: () => void
  cancelLabel?: string
  footerClose?: boolean
  actions?: ReactNode
  children: ReactNode
}

export function SettingsDialog({ dark, title, onClose, wide, fullScreen, dirty = false, busy = false, closingDisabled, explicit,
  onSubmit, onSave, saveDisabled, cancelLabel, footerClose, actions, children }: Props) {
  const { i18n } = useLingui()
  const [confirm, ask] = useState(false)
  const [footer, setFooter] = useState<HTMLDivElement | null>(null)
  const register = useContext(SettingsDialogGuard)
  const protectedDialog = dirty || busy || !!explicit
  useDraftGuard(protectedDialog)
  // Full-screen forms guard browser history at page level. A nested rule
  // dialog must still block navigation until the user has finished with it.
  useLayoutEffect(() => !fullScreen && protectedDialog ? register?.() : undefined, [fullScreen, protectedDialog, register])
  function cancel() {
    if (busy || closingDisabled) return
    if (dirty) ask(true)
    else onClose()
  }
  // Keep the body scrollable and the heading and actions in place.
  const size = fullScreen ? 'h-full w-full' : wide ? 'w-[960px]' : 'w-[640px]'
  const panel = `@container flex min-h-0 max-h-full max-w-full flex-col ${fullScreen ? 'gap-2.5 p-1.25' : 'gap-6'} ${size}`
  const content = <>
    <DialogHeader className="shrink-0 flex-row items-center justify-between">
      {fullScreen && <ButtonControl label={i18n._('crm.back')} appearance={{ ...dialogSecondary(dark), variant: 'ghost' }}
        iconOnly leading={<IconArrowLeft />} disabled={busy || closingDisabled} onClick={cancel} />}
      <DialogTitle className="flex-1 truncate">{title}</DialogTitle>
      {!footerClose && !fullScreen && <ButtonControl label={i18n._('crm.close')} appearance={{ ...dialogSecondary(dark), variant: 'ghost' }}
        iconOnly leading={<IconX />} onClick={cancel} disabled={closingDisabled} />}
    </DialogHeader>
    <div className={`min-h-0 min-w-0 overflow-auto overscroll-contain ${fullScreen ? 'flex-1' : ''}`}>
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-2.5">
        <Footer.Provider value={footer}>{children}</Footer.Provider>
      </fieldset>
    </div>
    <DialogFooter ref={setFooter} className="shrink-0 flex-wrap empty:hidden">
      {(footerClose || cancelLabel) && <ButtonControl label={cancelLabel ?? i18n._('crm.close')}
        appearance={dialogSecondary(dark)} onClick={cancel} disabled={closingDisabled} />}
      {actions}
    </DialogFooter>
  </>
  return <Modal title={null} open onClose={cancel} initialFocus="dialog" variant={fullScreen ? 'fullscreen' : undefined}
    dismissal={fullScreen ? 'escape' : protectedDialog ? 'explicit' : 'outside'}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <ControlDisabledContext.Provider value={busy}>
        {onSubmit ? <form className={panel} autoComplete="off" noValidate onSubmit={event => {
          event.preventDefault()
          event.stopPropagation()
          if (!busy) onSubmit()
        }}>{content}</form> : <div className={panel}>{content}</div>}
      </ControlDisabledContext.Provider>
      {confirm && <ChangesDialog dark={dark} busy={busy} onClose={() => ask(false)} onDiscard={onClose}
        onSave={onSave} saveDisabled={saveDisabled} />}
    </FieldSet>
  </Modal>
}
