import { Button } from '@base-ui/react/button'
import { Popover } from '@base-ui/react/popover'
import {
  IconBell, IconCalendarMonth, IconChevronLeft, IconChevronRight, IconDownload, IconHelpCircle, IconLayoutDashboard,
  IconListCheck, IconLogout, IconMessages, IconSettings, IconTrash, IconUser,
} from '@tabler/icons-react'
import { useContext, useState, type ReactNode } from 'react'
import { Breadcrumb, Breadcrumbs, Link } from 'react-aria-components/Breadcrumbs'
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
const sections = { crm: IconLayoutDashboard, tasks: IconListCheck, calendar: IconCalendarMonth }
const actionIcons = { settings: IconSettings, trash: IconTrash, help: IconHelpCircle, updates: IconDownload,
  messages: IconMessages, notifications: IconBell, account: IconUser }
export type ShellActionKey = keyof typeof actionIcons

export function ShellAction({ action, t, children, onClick, active, badge, avatar }: {
  action: ShellActionKey
  avatar?: AvatarValue
  badge?: { label: string; content: ReactNode }
  t: ShellLabels
  children?: ReactNode | ((close: () => void) => ReactNode)
  onClick?: () => void
  active?: boolean
}) {
  const portal = useContext(ControlPortalContext)
  const [open, setOpen] = useState(false)
  const label = t(action)
  const rail = action !== 'account' && action !== 'notifications'
  const Icon = actionIcons[action]
  const trigger = rail ? railButton + ' ' + railHover :
    'grid size-(--header-control) shrink-0 cursor-pointer place-items-center rounded-full hover:bg-(--shell-header-hover) data-popup-open:bg-(--shell-header-hover)'
  if (onClick) return <Hint content={label} hoverable={false} placement={{ side: 'right' }} trigger={
    <Button aria-label={label} aria-current={active ? 'page' : undefined}
      className={`${railButton} ${active
        ? 'bg-(--shell-rail-active) text-(color:--shell-rail-selected)' : railHover}`} onClick={onClick}>
      <Icon aria-hidden stroke={1.75} className="size-(--shell-rail-icon)" />
    </Button>
  } />
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Hint content={label} hoverable={false} placement={{ side: rail ? 'right' : 'bottom' }} trigger={
        <Popover.Trigger aria-label={label} aria-description={badge?.label} className={`relative ${colorTransition} ${trigger}`}>
          {avatar ? <ControlAvatar avatar={avatar} className="size-full text-(color:--shell-avatar)" /> :
            <Icon aria-hidden stroke={1.75} className={rail ? 'size-(--shell-rail-icon)' : 'size-(--header-glyph)'} />}
          {badge && <span aria-hidden className="pointer-events-none absolute -end-1 -top-1 leading-none">{badge.content}</span>}
          {action === 'updates' && <span className="absolute end-1 top-1 size-2 rounded-full bg-(--shell-update-dot)" />}
        </Popover.Trigger>
      } />
      <Popover.Portal container={portal}>
        <Popover.Positioner side={rail ? 'right' : 'bottom'} sideOffset={8} align="end" className="z-20">
          <Popover.Popup className={`grid max-h-(--available-height) ${action === 'notifications' ? 'w-[26rem]' : 'w-(--shell-popup-width)'}
            max-w-(--available-width) gap-3 overflow-auto rounded-lg p-4 text-sm outline-none ${popupSurface}
            ${action === 'account' ? 'bg-(--shell-header-bg)! [--choice-track:var(--color-elevated)]' : ''}`}>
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

export type Crumb = { id: string; label: string; select?: () => void }

export function ShellHeader({ context, trail, search, actions, notifications, avatar, account }: {
  context: Pick<ShellContext, 't' | 'dark'>
  trail: Crumb[]
  search: ReactNode
  actions?: ReactNode
  notifications: ReactNode
  avatar?: AvatarValue
  account: (close: () => void) => ReactNode
}) {
  return (
    <header data-shell="header" className="relative flex h-(--shell-header) shrink-0 items-center gap-1 border-b-(length:--shell-border) border-divider bg-(--shell-header-bg) px-(--shell-header-gutter) text-(color:--shell-header-text)
      [--header-control:min(var(--shell-header-button),max(1.75rem,16cqw))] [--header-glyph:min(var(--shell-header-icon),max(1rem,10cqw))]
      @max-sm:px-[min(var(--shell-header-gutter),6cqw)] @max-[12rem]:gap-0.5 @max-[12rem]:pb-5
      @max-[12rem]:[--header-control:min(1.75rem,var(--shell-header)-var(--shell-border)-1.25rem)]
      @max-xs:has-[[data-shell=commands]:not(:empty)]:justify-center
      @max-xs:has-[[data-shell=commands]:not(:empty)]:[&>:not([data-shell=commands])]:hidden">
      <div className="relative flex min-w-0 flex-1 items-center justify-between gap-2 @max-[12rem]:static @max-[12rem]:justify-end">
        <Breadcrumbs aria-label={context.t('breadcrumbs')} items={trail}
          onAction={id => trail.find(crumb => crumb.id === id)?.select?.()}
          className="@container/trail flex min-w-0 flex-1 items-center gap-2 [&>li]:min-w-0
            @max-[12rem]:absolute @max-[12rem]:inset-x-1 @max-[12rem]:bottom-0 @max-[12rem]:has-[~[data-shell=search]]:invisible">
          {crumb => <Breadcrumb id={crumb.id}
            className={`flex items-center gap-2 ${crumb.id === 'section' ? '@max-sm:hidden' : crumb.select ? 'shrink-0 @max-[3rem]/trail:hidden' : ''}`}>
            {crumb.select ? <>
              <Link aria-label={crumb.label} className="inline-flex min-h-control-sm @max-[12rem]:min-h-5 cursor-pointer items-center truncate text-base crm-link">
                <IconChevronLeft aria-hidden className="size-icon-md shrink-0 @sm:hidden" />
                <span className="@max-sm:hidden">{crumb.label}</span>
              </Link>
              <IconChevronRight aria-hidden className="size-icon-sm shrink-0 opacity-50 @max-sm:hidden" />
            </> : <h1 aria-current="page" className="truncate text-base font-bold text-(color:--shell-crumb) leading-tight">{crumb.label}</h1>}
          </Breadcrumb>}
        </Breadcrumbs>
        {search}
      </div>
      {actions && <div data-shell="commands" className="shrink-0 empty:hidden">{actions}</div>}
      {notifications}
      <ShellAction action="account" avatar={avatar} t={context.t}>{account}</ShellAction>
    </header>
  )
}
