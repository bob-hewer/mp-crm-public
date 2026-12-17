import { Button } from '@base-ui/react/button'
import { IconArrowBackUp, IconCheck, IconLayoutDashboard } from '@tabler/icons-react'
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import type { AvatarValue } from '../ui/ControlAvatar'
import { popupSurface } from '../ui/control-portal'
import { profileAction, ShellAction } from '../ui/shell/ShellChrome'
import { useShellLabels } from '../ui/shell/shell-labels'
import { useLabels } from './runtime'
import { useDraftGuard } from '../unsaved'
import { Alert } from '../ui/feedback/Feedback'
import { LayoutDraftsContext, useLayoutDrafts } from './layout-session'
import type { useNavigation } from './navigation'

type Commands = {
  start: () => void
  editing: boolean
  cancel: () => void
  save: () => void | Promise<boolean>
  disabled: boolean
  canSave: boolean
}

// A docked card can stay mounted under a linked record dialog.
export const LayoutCommandHost = createContext<'panel' | 'dialog' | 'covered'>('panel')
type Active = Commands & { host: 'panel' | 'dialog' }
const Register = createContext<((commands?: Active) => void) | undefined>(undefined)
const Current = createContext<{ commands?: Active; avatar?: AvatarValue }>({})
type WorkspaceCommands = Commands & { menu: boolean }
type ProviderProps = { children: ReactNode; avatar?: AvatarValue; suspended?: boolean }

export function WorkspaceLayouts({ admin, csrfToken, navigation, ...props }: ProviderProps & {
  admin: boolean; csrfToken: string; navigation?: ReturnType<typeof useNavigation>['commands']
}) {
  const layouts = useLayoutDrafts(csrfToken, admin)
  const [editing, configure] = useState(false)
  const [saving, busy] = useState(false)
  useDraftGuard(layouts.dirty || saving)
  // The workspace can enter edit mode before CRM navigation has loaded.
  useLayoutEffect(() => {
    if (editing && navigation && !navigation.editing && !saving) navigation.start()
  }, [editing, navigation, saving])

  function finish() {
    configure(false)
    navigation?.cancel()
    layouts.cancel()
  }
  const workspace: WorkspaceCommands = {
    editing, menu: !!navigation, disabled: saving || !!navigation?.disabled,
    canSave: admin && layouts.valid && (navigation?.canSave ?? true),
    start() { configure(true); navigation?.start() },
    cancel: finish,
    async save() {
      busy(true)
      navigation?.setSaving(true)
      try {
        if (navigation && !await navigation.save()) return false
        if (layouts.dirty) await layouts.publish.mutateAsync()
        finish()
        return true
      } catch {
        // The workspace reports the failed publication even if the
        // edited card has since closed. Successful documents stay saved.
        return false
      } finally {
        navigation?.setSaving(false)
        busy(false)
      }
    },
  }
  return <LayoutDraftsContext.Provider value={{ ...layouts, saving }}>
    <LayoutCommandsProvider {...props} workspace={workspace} />
  </LayoutDraftsContext.Provider>
}

export function LayoutCommandsProvider({ children, avatar, suspended, workspace }: ProviderProps & {
  workspace?: WorkspaceCommands
}) {
  const [card, register] = useState<Active>()
  const panel = card?.host === 'panel' ? card : undefined
  // A card opened later joins the current session. A linked record dialog
  // keeps a separate focus scope and independent save button.
  useLayoutEffect(() => {
    if (workspace?.editing && panel && !panel.editing && !panel.disabled && !workspace.disabled && !suspended) panel.start()
  }, [workspace?.editing, workspace?.disabled, panel, suspended])
  const active = workspace && (workspace.menu || panel || workspace.editing)
  const commands: Active | undefined = !active || card?.host === 'dialog' ? suspended ? undefined : card : {
    host: 'panel',
    editing: workspace.editing,
    disabled: !!suspended || workspace.disabled || !!panel?.disabled,
    canSave: workspace.canSave && (!panel?.editing || panel.canSave),
    start() { workspace.start(); panel?.start() },
    cancel() { workspace.cancel(); if (panel?.editing) panel.cancel() },
    async save() {
      if (await workspace.save() === false) return false
      if (panel?.editing) panel.cancel()
      return true
    },
  }
  return <Register.Provider value={register}>
    <Current.Provider value={{ commands, avatar }}>{children}</Current.Provider>
  </Register.Provider>
}

export function LayoutToolbar({ dark }: { dark: boolean }) {
  const { commands } = useContext(Current)
  const layouts = useContext(LayoutDraftsContext)
  const { t, problem } = useLabels(dark)
  if (commands?.host !== 'panel' || !commands.editing) return null
  return <div data-shell="layout" role="group" aria-label={t('layoutSettings')} className={`rounded-lg p-1 ${popupSurface}`}>
    {layouts && (!layouts.valid || layouts.publish.isError) && <Alert dark={dark} tone="error"
      title={layouts.publish.isError ? problem(layouts.publish.error) : t('layoutInvalid')} />}
    <LayoutActions dark={dark} />
  </div>
}

export function useLayoutCommands(commands?: Commands) {
  const register = useContext(Register)
  const active = useContext(Current).commands
  const host = useContext(LayoutCommandHost)
  // Only button state needs to propagate. Each click uses the latest committed
  // working copy even if a drag or rename left the button states unchanged.
  const latest = useRef(commands)
  useLayoutEffect(() => { latest.current = commands })
  const { editing, disabled, canSave } = commands ?? {}
  useLayoutEffect(() => {
    if (!register || host === 'covered' || editing === undefined) return
    register({
      host, editing, disabled: !!disabled, canSave: !!canSave,
      start: () => latest.current?.start(),
      cancel: () => latest.current?.cancel(),
      save: () => latest.current?.save(),
    })
    return () => register(undefined)
  }, [register, host, editing, disabled, canSave])
  // The card tab menu and the account menu must start the same session.
  return active?.host === host ? active : commands
}

export function LayoutSettings({ close }: { close?: () => void }) {
  const { commands } = useContext(Current)
  const host = useContext(LayoutCommandHost)
  const { t } = useLabels(false)
  if (!commands || commands.host !== host || commands.editing) return null
  return <Button className={profileAction + ' data-disabled:opacity-50'} disabled={commands.disabled}
    onClick={() => { close?.(); commands.start() }}>
    <IconLayoutDashboard aria-hidden className="size-icon-md" />{t('layoutSettings')}
  </Button>
}

export function LayoutActions({ dark }: { dark: boolean }) {
  const { commands, avatar } = useContext(Current)
  const host = useContext(LayoutCommandHost)
  const { action, primary, i18n } = useLabels(dark)
  const labels = useShellLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  if (!commands || commands.host !== host) return null
  // The shell avatar is outside the dialog's focus scope.
  if (!commands.editing) return host === 'dialog' ? (
    <div className="flex [--header-control:var(--spacing-control-sm)] [--header-glyph:var(--spacing-icon-sm)]">
      <ShellAction action="account" t={labels} avatar={avatar}>
        {close => <LayoutSettings close={close} />}
      </ShellAction>
    </div>
  ) : null
  // Dialog actions share the header with record navigation. The sidebar has its own width.
  const compact = host === 'dialog'
    ? '@min-[24rem]:[&>span]:hidden @max-[24rem]:w-control-xs @max-[24rem]:gap-0! @max-[24rem]:px-0! @max-[24rem]:text-[0px]!'
    : '@min-[13rem]:[&>span]:hidden @max-[13rem]:w-control-sm @max-[13rem]:gap-0! @max-[13rem]:px-0! @max-[13rem]:text-[0px]!'
  return <div data-layout-actions="" className={`flex shrink-0 items-center gap-1 ${host === 'panel' ? '@max-[6rem]:flex-col' : ''}`}>
    <ButtonControl label={labels('cancel')} leading={<IconArrowBackUp />} className={compact} appearance={action}
      disabled={commands.disabled} onClick={commands.cancel} />
    <ButtonControl label={labels('save')} leading={<IconCheck />} className={compact} appearance={primary}
      disabled={commands.disabled || !commands.canSave} onClick={commands.save} />
  </div>
}
