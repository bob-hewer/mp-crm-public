import { Button } from '@base-ui/react/button'
import { Popover } from '@base-ui/react/popover'
import {
  IconBell, IconCalendarMonth, IconChevronLeft, IconChevronRight, IconDownload, IconHelpCircle, IconLayoutDashboard,
  IconListCheck, IconMessages, IconSettings, IconTrash,
} from '@tabler/icons-react'
import { useContext } from 'react'
import { Breadcrumb, Breadcrumbs, Link } from 'react-aria-components/Breadcrumbs'
import { ControlAvatar } from '../ControlAvatar'
import { Hint } from '../Hint'
import { InterfaceSettings, type InterfaceLocale } from '../InterfaceSettings'
import { colorTransition } from '../button-preview'
import { ControlPortalContext, popupSurface } from '../control-portal'
import avatar from '../sample-avatar.svg'
import type { Section, ShellLabels } from './shell-labels'

export type ShellContext = {
  t: ShellLabels
  locale: InterfaceLocale
  dark: boolean
  setLocale: (locale: InterfaceLocale) => void
  setDark: (dark: boolean) => void
  user: string
}

const railButton = 'grid size-(--shell-rail-button) shrink-0 cursor-pointer place-items-center'
const railHover = 'hover:bg-(--shell-rail-hover) data-popup-open:bg-(--shell-rail-hover)'
// In the narrow two-row layout, reserve one line for the breadcrumbs inside the configured height.
const headerButton = `grid shrink-0 cursor-pointer place-items-center rounded-lg hover:bg-(--shell-header-hover) data-popup-open:bg-(--shell-header-hover)
  size-[min(var(--shell-header-button),max(1.75rem,16cqw))]
  @max-[12rem]:size-[min(1.75rem,calc(var(--shell-header)-var(--shell-border)-1.25rem))]`
const sections = { crm: IconLayoutDashboard, tasks: IconListCheck, calendar: IconCalendarMonth }
type Action = 'settings' | 'trash' | 'help' | 'updates' | 'messages' | 'notifications' | 'account'
const actions = { settings: IconSettings, trash: IconTrash, help: IconHelpCircle, updates: IconDownload,
  messages: IconMessages, notifications: IconBell }

function UserAvatar({ name }: { name: string }) {
  return <ControlAvatar avatar={{ src: avatar, initials: name.split(' ').map(word => word[0]).join('') }}
    className="size-4/5 text-(color:--shell-avatar)" />
}

function ActionContent({ action, context }: { action: Action; context: ShellContext }) {
  const { t, user, locale, dark, setLocale, setDark } = context
  switch (action) {
    case 'account':
    case 'settings':
      return <>
        {action === 'account' && (
          <div className="flex items-center gap-2">
            <span className="grid size-10 place-items-center"><UserAvatar name={user} /></span>
            <span className="font-semibold">{user}</span>
          </div>
        )}
        <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />
      </>
    case 'help': return t('customize')
    case 'trash': return t('emptyTrash')
    case 'messages': return t('emptyMessages')
    case 'notifications': return t('emptyInbox')
    case 'updates': return <div><p className="mb-1 font-semibold text-content">{t('newSearch')}</p>{t('newSearchDetail')}</div>
  }
}

function ShellAction({ action, context, rail = false }: {
  action: Action; context: ShellContext; rail?: boolean
}) {
  const portal = useContext(ControlPortalContext)
  const label = context.t(action)
  const Icon = action === 'account' ? undefined : actions[action]
  return (
    <Popover.Root>
      <Hint content={label} placement={{ side: rail ? 'right' : 'bottom' }} trigger={
        <Popover.Trigger aria-label={label} className={`relative ${colorTransition} ${rail ? railButton + ' ' + railHover : headerButton}`}>
          {Icon ? <Icon aria-hidden stroke={1.75} className={rail ? 'size-(--shell-rail-icon)' : 'size-[min(var(--shell-header-icon),max(1rem,10cqw))]'} />
            : <UserAvatar name={context.user} />}
          {action === 'updates' && <span className="absolute end-1 top-1 size-2 rounded-full bg-(--shell-update-dot)" />}
        </Popover.Trigger>
      } />
      <Popover.Portal container={portal}>
        <Popover.Positioner side={rail ? 'right' : 'bottom'} sideOffset={8} align="end" className="z-30">
          <Popover.Popup className={`grid max-h-(--available-height) w-(--shell-popup-width) max-w-(--available-width) gap-3 overflow-auto rounded-lg p-4 text-sm outline-none ${popupSurface}`}>
            <Popover.Title className="font-semibold">{label}</Popover.Title>
            <div className="grid min-w-0 gap-3 text-muted [&>div]:flex-wrap"><ActionContent action={action} context={context} /></div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

export function SectionRail({ context, section, onSection, updates }: {
  context: ShellContext
  section: Section
  onSection: (next: Section) => void
  updates: boolean
}) {
  const { t } = context
  return (
    <nav data-shell="rail" aria-label={t('sections')}
      className="z-10 flex h-full w-(--shell-rail) shrink-0 flex-col items-center gap-(--shell-rail-gap) overflow-y-auto bg-(--shell-rail-bg) text-(color:--shell-rail-text)">
      {(Object.keys(sections) as Section[]).map(key => {
        const Icon = sections[key]
        return <Hint key={key} content={t(key)} placement={{ side: 'right' }} trigger={
          <Button aria-label={t(key)} aria-current={section === key ? 'page' : undefined}
            className={`${railButton} ${colorTransition} ${section === key
              ? 'bg-(--shell-rail-active) text-(color:--shell-rail-selected)' : railHover}`}
            onClick={() => onSection(key)}>
            <Icon aria-hidden className="size-(--shell-rail-icon)" stroke={1.75} />
          </Button>
        } />
      })}
      <div className="mt-auto flex shrink-0 flex-col gap-(--shell-rail-gap)">
        {updates && <ShellAction action="updates" context={context} rail />}
        <ShellAction action="help" context={context} rail />
        <ShellAction action="trash" context={context} rail />
        <ShellAction action="settings" context={context} rail />
      </div>
    </nav>
  )
}

export type Crumb = { id: string; label: string; select?: () => void }

export function ShellHeader({ context, trail }: { context: ShellContext; trail: Crumb[] }) {
  return (
    <header data-shell="header" className="flex h-(--shell-header) shrink-0 items-center justify-between gap-2 border-b-(length:--shell-border) border-divider bg-(--shell-header-bg) px-(--shell-header-gutter) @max-sm:px-[min(var(--shell-header-gutter),6cqw)] text-(color:--shell-header-text)
      @max-[12rem]:flex-col-reverse @max-[12rem]:items-start @max-[12rem]:justify-center @max-[12rem]:gap-0">
      <Breadcrumbs aria-label={context.t('breadcrumbs')} items={trail}
        onAction={id => trail.find(crumb => crumb.id === id)?.select?.()}
        className="flex min-w-0 max-w-full items-center gap-2 [&>li]:min-w-0">
        {crumb => <Breadcrumb id={crumb.id}
          className={`flex items-center gap-2 ${crumb.id === 'section' ? '@max-sm:hidden' : crumb.select ? 'shrink-0' : ''}`}>
          {crumb.select ? <>
            <Link aria-label={crumb.label} className="inline-flex min-h-control-sm @max-[12rem]:min-h-5 cursor-pointer items-center truncate text-base font-medium opacity-70 hover:opacity-100 hover:underline">
              <IconChevronLeft aria-hidden className="size-icon-md shrink-0 @sm:hidden" />
              <span className="@max-sm:hidden">{crumb.label}</span>
            </Link>
            <IconChevronRight aria-hidden className="size-icon-sm shrink-0 opacity-50 @max-sm:hidden" />
          </> : <h1 aria-current="page" className="truncate text-base font-bold text-(color:--shell-crumb) leading-tight">{crumb.label}</h1>}
        </Breadcrumb>}
      </Breadcrumbs>
      <div className="flex shrink-0 items-center gap-0.5 @max-[12rem]:self-end @sm:gap-1">
        <ShellAction action="messages" context={context} />
        <ShellAction action="notifications" context={context} />
        <ShellAction action="account" context={context} />
      </div>
    </header>
  )
}
