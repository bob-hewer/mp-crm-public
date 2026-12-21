import { Button } from '@base-ui/react/button'
import { Popover } from '@base-ui/react/popover'
import {
  IconBell, IconBolt, IconCalendarMonth, IconDownload, IconHelpCircle, IconLayoutDashboard,
  IconListCheck, IconLogout, IconMessages, IconSelector, IconSettings, IconTrash, IconUser,
} from '@tabler/icons-react'
import { useContext, useState, type ReactNode } from 'react'
import { ButtonControl } from '../ActionControls'
import { defaultAppearance } from '../control-appearance'
import { Hint } from '../Hint'
import { ControlAvatar, type AvatarValue } from '../ControlAvatar'
import type { InterfaceLocale } from '../InterfaceSettings'
import { colorTransition } from '../button-preview'
import { ControlPortalContext, popupSurface } from '../control-portal'
import type { PreviewUser } from './shell-views'
import type { Section, ShellLabels } from './shell-labels'

export type ShellContext = {
  t: ShellLabels
  locale: InterfaceLocale
  dark: boolean
  setLocale: (locale: InterfaceLocale) => void
  setDark: (dark: boolean) => void
  viewer: PreviewUser
  setViewer: (viewer: PreviewUser) => void
}

const railButton = 'grid size-(--shell-rail-button) shrink-0 cursor-pointer place-items-center'
const railHover = 'hover:bg-(--shell-rail-hover) data-popup-open:bg-(--shell-rail-hover)'
const accountButton = `flex shrink-0 cursor-pointer items-center rounded-lg bg-(--shell-menu-hover)
  hover:bg-(--shell-menu-active) hover:text-(color:--shell-menu-selected)
  data-popup-open:bg-(--shell-menu-active) data-popup-open:text-(color:--shell-menu-selected)`
const sections = { crm: IconLayoutDashboard, tasks: IconListCheck, calendar: IconCalendarMonth }
const actionIcons = { settings: IconSettings, trash: IconTrash, help: IconHelpCircle, updates: IconDownload,
  messages: IconMessages, globalActions: IconBolt, notifications: IconBell, account: IconUser }
export type ShellActionKey = keyof typeof actionIcons

export function ShellAction({ action, t, children, onClick, active, badge, avatar, sidebar }: {
  action: ShellActionKey
  avatar?: AvatarValue
  sidebar?: { name: string; compact: boolean }
  badge?: { label: string; content: ReactNode }
  t: ShellLabels
  children?: ReactNode | ((close: () => void) => ReactNode)
  onClick?: () => void
  active?: boolean
}) {
  const portal = useContext(ControlPortalContext)
  const [open, setOpen] = useState(false)
  const label = t(action)
  const rail = action !== 'account'
  const Icon = actionIcons[action]
  const trigger = rail ? railButton + ' ' + railHover
    : sidebar ? accountButton + (sidebar.compact ? ' mx-1 mb-2 justify-center py-1' : ' mx-3 mb-3 w-fit max-w-[calc(100%-1.5rem)] self-start gap-1.5 px-2 py-1 text-start text-sm font-semibold')
      : 'grid size-(--header-control) shrink-0 cursor-pointer place-items-center rounded-full hover:bg-(--shell-header-hover) data-popup-open:bg-(--shell-header-hover)'
  const avatarSize = !sidebar ? 'size-full' : sidebar.compact ? 'size-(--shell-menu-button)' : 'size-6'
  const iconSize = rail ? 'size-(--shell-rail-icon)' : sidebar ? avatarSize + ' shrink-0' : 'size-(--header-glyph)'
  const side = rail ? 'right' : sidebar ? 'top' : 'bottom'
  if (onClick) return <Hint content={label} hoverable={false} placement={{ side: 'right' }} trigger={
    <Button aria-label={label} aria-haspopup={action === 'help' ? 'dialog' : undefined} aria-current={active ? 'page' : undefined}
      className={`${railButton} ${active
        ? 'bg-(--shell-rail-active) text-(color:--shell-rail-selected)' : railHover}`} onClick={onClick}>
      <Icon aria-hidden stroke={1.75} className="size-(--shell-rail-icon)" />
    </Button>
  } />
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Hint content={sidebar?.name ?? label} onlyOverflow={sidebar && !sidebar.compact} hoverable={false} placement={{ side }} trigger={
        <Popover.Trigger aria-label={label} aria-description={sidebar?.name ?? badge?.label}
          className={`relative ${colorTransition} ${trigger}`}>
          {avatar?.initials || avatar?.src ? <ControlAvatar avatar={avatar} className={avatarSize + ' text-(color:--shell-avatar)'} /> :
            <Icon aria-hidden stroke={1.75} className={iconSize} />}
          {sidebar && !sidebar.compact && <>
            <span className="truncate">{sidebar.name}</span>
            <IconSelector aria-hidden stroke={1.75} className="size-icon-sm shrink-0 text-muted" />
          </>}
          {badge && <span aria-hidden className="pointer-events-none absolute end-0 top-0 leading-none">{badge.content}</span>}
          {action === 'updates' && <span className="absolute end-1 top-1 size-2 rounded-full bg-(--shell-update-dot)" />}
        </Popover.Trigger>
      } />
      <Popover.Portal container={portal}>
        <Popover.Positioner side={side} sideOffset={8} align={sidebar ? 'start' : 'end'} className="z-20">
          <Popover.Popup className={`grid max-h-(--available-height) ${action === 'notifications' ? 'w-[26rem]' : 'w-(--shell-popup-width)'}
            max-w-(--available-width) gap-3 overflow-auto rounded-lg p-4 text-sm outline-none ${popupSurface}
            ${action === 'account' ? 'bg-(--shell-menu-bg)! [--choice-track:var(--color-elevated)]' : ''}`}>
            <Popover.Title className={typeof children === 'function' ? 'sr-only' : 'font-semibold'}>{label}</Popover.Title>
            {typeof children === 'function' ? children(() => setOpen(false))
              : <div className="grid min-w-0 gap-3 text-muted [&>div]:flex-wrap">{children}</div>}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

export function SectionRail({ t, section, onSection, children, available }: {
  t: ShellLabels
  section?: Section
  available?: readonly Section[]
  onSection: (next: Section) => void
  children: ReactNode
}) {
  return (
    <nav data-shell="rail" aria-label={t('sections')}
      className="z-10 flex h-full w-(--shell-rail) shrink-0 flex-col items-center gap-(--shell-rail-gap) overflow-y-auto bg-(--shell-rail-bg) text-(color:--shell-rail-text)">
      {(available ?? Object.keys(sections) as Section[]).map(key => {
        const Icon = sections[key]
        return <Hint key={key} content={t(key)} placement={{ side: 'right' }} trigger={
          <Button aria-label={t(key)} aria-current={section === key ? 'page' : undefined}
            className={`${railButton} ${section === key
              ? 'bg-(--shell-rail-active) text-(color:--shell-rail-selected)' : railHover}`}
            onClick={() => onSection(key)}>
            <Icon aria-hidden className="size-(--shell-rail-icon)" stroke={1.75} />
          </Button>
        } />
      })}
      <div className="mt-auto flex shrink-0 flex-col gap-(--shell-rail-gap)">
        {children}
      </div>
    </nav>
  )
}

export function AccountActions({ t, dark, profile, preferences, onSignOut, pending, error }: {
  t: ShellLabels
  dark: boolean
  profile: ReactNode
  preferences: ReactNode
  onSignOut: () => void
  pending?: boolean
  error?: ReactNode
}) {
  return <>
    {profile}
    {preferences}
    {error}
    <ButtonControl label={t('signOut')} leading={<IconLogout />} onClick={onSignOut}
      loading={pending ? 'left' : undefined} appearance={{ ...defaultAppearance, dark, size: 'md', tone: 'content', variant: 'outline' }} />
  </>
}

export const profileAction = 'flex cursor-pointer items-center gap-2 crm-link'
