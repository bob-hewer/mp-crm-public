import { Button } from '@base-ui/react/button'
import { IconArrowBackUp, IconCheck, IconLayoutDashboard } from '@tabler/icons-react'
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import type { AvatarValue } from '../ui/ControlAvatar'
import { profileAction, ShellAction } from '../ui/shell/ShellChrome'
import { useShellLabels } from '../ui/shell/shell-labels'
import { useLabels } from './runtime'

type Commands = {
  start: () => void
  editing: boolean
  cancel: () => void
  save: () => void
  disabled: boolean
  canSave: boolean
}

// A docked card can stay mounted under a linked record dialog.
export const LayoutCommandHost = createContext<'panel' | 'dialog' | 'covered'>('panel')
type Active = Commands & { host: 'panel' | 'dialog' }
const Register = createContext<((commands?: Active) => void) | undefined>(undefined)
const Current = createContext<{ commands?: Active; avatar?: AvatarValue }>({})

export function LayoutCommandsProvider({ children, avatar, suspended }: {
  children: ReactNode; avatar?: AvatarValue; suspended?: boolean
}) {
  const [commands, register] = useState<Active>()
  return <Register.Provider value={register}>
    <Current.Provider value={{ commands: suspended ? undefined : commands, avatar }}>{children}</Current.Provider>
  </Register.Provider>
}

export function useLayoutCommands(commands?: Commands) {
  const register = useContext(Register)
  const host = useContext(LayoutCommandHost)
  // Only header state needs to propagate. Each click uses the latest committed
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
  // Keep the header on one line when only the navigation and icon actions fit.
  const compact = '@min-[24rem]:[&>span]:hidden @max-[24rem]:w-control-xs @max-[24rem]:gap-0! @max-[24rem]:px-0! @max-[24rem]:text-[0px]!'
  return <div data-layout-actions="" className="flex shrink-0 items-center gap-1">
    <ButtonControl label={labels('cancel')} leading={<IconArrowBackUp />} className={compact} appearance={action}
      disabled={commands.disabled} onClick={commands.cancel} />
    <ButtonControl label={labels('save')} leading={<IconCheck />} className={compact} appearance={primary}
      disabled={commands.disabled || !commands.canSave} onClick={commands.save} />
  </div>
}
