import { Button } from '@base-ui/react/button'
import { Popover } from '@base-ui/react/popover'
import {
  IconBell, IconCalendarMonth, IconChevronLeft, IconChevronRight, IconDownload, IconHelpCircle, IconLayoutDashboard,
  IconListCheck, IconMessages, IconSettings, IconTrash,
} from '@tabler/icons-react'
import { useContext } from 'react'
import { Breadcrumb, Breadcrumbs, Link } from 'react-aria-components/Breadcrumbs'
import { Hint } from '../Hint'
import { MoreButton } from '../MoreButton'
import { InterfaceSettings, type InterfaceLocale } from '../InterfaceSettings'
import { colorTransition } from '../button-preview'
import { ControlPortalContext, popupSurface } from '../control-portal'
import { PreviewUserChoice } from './ShellForms'
import type { PreviewUser } from './shell-views'
import { ShellActions, type ShellActionsProps } from './ShellActions'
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
  messages: IconMessages, notifications: IconBell }
type Action = keyof typeof actionIcons | 'account'

function ActionContent({ action, context }: { action: Action; context: ShellContext }) {
  const { t, viewer, setViewer, locale, dark, setLocale, setDark } = context
  switch (action) {
    case 'account':
    case 'settings':
      return <>
        {action === 'account' && <PreviewUserChoice context={context} value={viewer} change={setViewer} />}
        <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />
      </>
    case 'help': return t('customize')
    case 'trash': return t('emptyTrash')
    case 'messages': return t('emptyMessages')
    case 'notifications': return t('emptyInbox')
    case 'updates': return <div><p className="mb-1 font-semibold text-content">{t('newSearch')}</p>{t('newSearchDetail')}</div>
  }
}

function ShellAction({ action, context }: { action: Action; context: ShellContext }) {
  const portal = useContext(ControlPortalContext)
  const label = context.t(action)
  const rail = action !== 'account'
  const Icon = rail ? actionIcons[action] : undefined
  return (
    <Popover.Root>
      <Hint content={label} hoverable={false} placement={{ side: rail ? 'right' : 'bottom' }} trigger={Icon ?
        <Popover.Trigger aria-label={label} className={`relative ${colorTransition} ${railButton} ${railHover}`}>
          <Icon aria-hidden stroke={1.75} className="size-(--shell-rail-icon)" />
          {action === 'updates' && <span className="absolute end-1 top-1 size-2 rounded-full bg-(--shell-update-dot)" />}
        </Popover.Trigger> :
        <Popover.Trigger render={<MoreButton aria-label={label}
          className="h-[min(var(--shell-header-button),max(1.75rem,16cqw))]"
          iconClassName="size-[min(var(--shell-header-icon),max(1rem,10cqw))]" />} />
      } />
      <Popover.Portal container={portal}>
        <Popover.Positioner side={rail ? 'right' : 'bottom'} sideOffset={8} align="end" className="z-20">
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
        {updates && <ShellAction action="updates" context={context} />}
        <ShellAction action="messages" context={context} />
        <ShellAction action="notifications" context={context} />
        <ShellAction action="help" context={context} />
        <ShellAction action="trash" context={context} />
        <ShellAction action="settings" context={context} />
      </div>
    </nav>
  )
}

export type Crumb = { id: string; label: string; select?: () => void }

export function ShellHeader({ context, trail, onCreate, actions }: {
  context: ShellContext; trail: Crumb[]
} & ShellActionsProps) {
  return (
    <header data-shell="header" className="flex h-(--shell-header) shrink-0 items-center justify-between gap-2 border-b-(length:--shell-border) border-divider bg-(--shell-header-bg) px-(--shell-header-gutter) @max-sm:px-[min(var(--shell-header-gutter),6cqw)] text-(color:--shell-header-text)
      @max-[12rem]:flex-col-reverse @max-[12rem]:items-start @max-[12rem]:justify-center @max-[12rem]:gap-0">
      <Breadcrumbs aria-label={context.t('breadcrumbs')} items={trail}
        onAction={id => trail.find(crumb => crumb.id === id)?.select?.()}
        className="flex min-w-0 max-w-full items-center gap-2 [&>li]:min-w-0">
        {crumb => <Breadcrumb id={crumb.id}
          className={`flex items-center gap-2 ${crumb.id === 'section' ? '@max-sm:hidden' : crumb.select ? 'shrink-0' : ''}`}>
          {crumb.select ? <>
            <Link aria-label={crumb.label} className="inline-flex min-h-control-sm @max-[12rem]:min-h-5 cursor-pointer items-center truncate text-base font-medium opacity-70 hover:opacity-100 hover:underline decoration-(--shell-header-hover)">
              <IconChevronLeft aria-hidden className="size-icon-md shrink-0 @sm:hidden" />
              <span className="@max-sm:hidden">{crumb.label}</span>
            </Link>
            <IconChevronRight aria-hidden className="size-icon-sm shrink-0 opacity-50 @max-sm:hidden" />
          </> : <h1 aria-current="page" className="truncate text-base font-bold text-(color:--shell-crumb) leading-tight">{crumb.label}</h1>}
        </Breadcrumb>}
      </Breadcrumbs>
      {/* In the two-row layout, reserve a line for breadcrumbs within the configured height. */}
      <div className="flex min-w-0 shrink-0 items-center gap-0.5 @max-[12rem]:self-end @sm:max-w-3/5 @sm:gap-1
        @max-[12rem]:[&>button]:h-[min(1.75rem,calc(var(--shell-header)-var(--shell-border)-1.25rem))]
        @max-[12rem]:[&>button:not([data-more-button])]:w-[min(1.75rem,calc(var(--shell-header)-var(--shell-border)-1.25rem))]">
        <ShellActions context={context} onCreate={onCreate} actions={actions} />
        <ShellAction action="account" context={context} />
      </div>
    </header>
  )
}
