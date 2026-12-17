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
  save: () => void | Promise<boolean>
  disabled: boolean
  canSave: boolean
}

// A docked card can stay mounted under a linked record dialog.
export const LayoutCommandHost = createContext<'panel' | 'dialog' | 'covered'>('panel')
type Active = Commands & { host: 'panel' | 'dialog' }
const Register = createContext<((commands?: Active) => void) | undefined>(undefined)
const Current = createContext<{ commands?: Active; avatar?: AvatarValue; sidebar?: boolean }>({})

export function LayoutCommandsProvider({ children, avatar, suspended, navigation }: {
  children: ReactNode; avatar?: AvatarValue; suspended?: boolean; navigation?: Commands & { setSaving: (value: boolean) => void }
}) {
  const [card, register] = useState<Active>()
  const panel = card?.host === 'panel' ? card : undefined
  // Opening a docked card from the list joins the same editing session.
  // Linked dialogs have their own focus scope and independent save button.
  useLayoutEffect(() => {
    if (navigation?.editing && panel && !panel.editing && !panel.disabled && !navigation.disabled && !suspended) panel.start()
  }, [navigation?.editing, navigation?.disabled, panel, suspended])
  const commands: Active | undefined = suspended ? undefined : !navigation || card?.host === 'dialog' ? card : {
    host: 'panel',
    editing: navigation.editing || !!panel?.editing,
    disabled: navigation.disabled || !!panel?.disabled,
    canSave: navigation.canSave && (!panel?.editing || panel.canSave),
    start() { navigation.start(); panel?.start() },
    cancel() { navigation.cancel(); if (panel?.editing) panel.cancel() },
    async save() {
      navigation.setSaving(true)
      try {
        if (await navigation.save() === false) return false
        if (panel?.editing && await panel.save() === false) return false
        navigation.cancel()
        return true
      } finally {
        navigation.setSaving(false)
      }
    },
  }
  const sidebar = !!commands?.editing && commands.host === 'panel' && !panel?.editing
  return <Register.Provider value={register}>
    <Current.Provider value={{ commands, avatar, sidebar }}>{children}</Current.Provider>
  </Register.Provider>
}

export function useLayoutCommands(commands?: Commands) {
  const register = useContext(Register)
  const active = useContext(Current).commands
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

export function LayoutActions({ dark, sidebar = false }: { dark: boolean; sidebar?: boolean }) {
  const { commands, avatar, sidebar: inSidebar } = useContext(Current)
  const host = useContext(LayoutCommandHost)
  const { action, primary, i18n } = useLabels(dark)
  const labels = useShellLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  if (!commands || commands.host !== host || sidebar !== !!inSidebar) return null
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
