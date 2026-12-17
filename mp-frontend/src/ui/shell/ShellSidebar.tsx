import { Button } from '@base-ui/react/button'
import { Checkbox } from '@base-ui/react/checkbox'
import { IconCheck, IconChevronDown, IconLayoutSidebarLeftCollapse, IconMenu2, IconPlus, type Icon } from '@tabler/icons-react'
import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type KeyboardEvent } from 'react'
import { Resizable } from 'react-resizable'
import { Hint } from '../Hint'
import { FeedbackLayer } from '../feedback/FeedbackLayer'
import { CheckboxControl } from '../ValueControls'
import type { AvatarValue } from '../ControlAvatar'
import { colorTransition } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import type { InterfaceLocale } from '../InterfaceSettings'
import type { ShellLabels } from './shell-labels'
import { menuBounds, shellVariables, type ShellSettingsValue } from './shell-theme'
import { ShellAction } from './ShellChrome'

export type ShellMenuItem = {
  id: string
  label: string
  icon: Icon
  color?: string
  select: () => void
  checked?: boolean
  expanded?: boolean
  nested?: boolean
  disabled?: boolean
  actions?: ReactNode
}
export type ShellMenuGroup = {
  id?: string; label: string; items: readonly ShellMenuItem[]
  add?: { label: string; onClick: () => void }
}

type Props = {
  t: ShellLabels
  dark: boolean
  current?: string
  groups: readonly ShellMenuGroup[]
  account: { name: string; avatar?: AvatarValue; content: (close: () => void) => ReactNode }
  sizes: ShellSettingsValue['sizes']
  collapsed: boolean
  setCollapsed: (collapsed: boolean) => void
  setWidth: (width: number) => void
}

export function ShellSidebar({
  t, dark, current, groups, account, sizes, collapsed, setCollapsed, setWidth
}: Props) {
  const menuId = useId()
  const [drag, setDrag] = useState<number>()
  // A drag previews the compact rail without overwriting the width restored by the burger.
  const threshold = (menuBounds.min + sizes.compact) / 2
  const compact = drag === undefined ? collapsed : drag < threshold
  const width = compact ? sizes.compact : Math.max(menuBounds.min, drag ?? sizes.menu)
  const toggleLabel = t(compact ? 'expand' : 'collapse')
  const ToggleIcon = compact ? IconMenu2 : IconLayoutSidebarLeftCollapse
  const [brand] = t('brand').split(' ')
  const itemGroup = 'flex flex-col gap-(--shell-menu-gap)'
  const menuIcon = 'size-(--shell-menu-icon) shrink-0'
  const itemSize = compact ? 'size-(--shell-menu-button) justify-center self-center' : 'h-(--shell-menu-button) w-full gap-2.5 px-2.5'

  function resize(next: number) {
    setCollapsed(next < threshold)
    if (next >= threshold) setWidth(next)
  }

  function keyboard(event: KeyboardEvent) {
    switch (event.key) {
      case 'Enter': setCollapsed(!compact); break
      case 'Home': setCollapsed(true); break
      case 'End': resize(menuBounds.max); break
      case 'ArrowLeft': resize(width <= menuBounds.min ? sizes.compact : width - 8); break
      case 'ArrowRight': resize(compact ? menuBounds.min : width + 8); break
      default: return
    }
    event.preventDefault()
  }

  return (
    <Resizable axis="x" width={width} height={0} minConstraints={[sizes.compact, 0]}
      maxConstraints={[menuBounds.max, 0]} resizeHandles={['e']}
      onResize={(_, { size }) => setDrag(Math.round(size.width))}
      onResizeStop={(_, { size }) => {
        if (drag !== undefined) resize(size.width)
        setDrag(undefined)
      }}
      handle={<div role="separator" aria-controls={menuId} aria-label={t('resize')} aria-orientation="vertical"
        aria-valuenow={width} aria-valuemin={sizes.compact} aria-valuemax={menuBounds.max}
        tabIndex={0} onDoubleClick={() => setCollapsed(!compact)} onKeyDown={keyboard}
        className="absolute inset-y-0 -end-1 z-10 w-2 cursor-col-resize touch-none" />}>
      <aside data-shell="menu" id={menuId} aria-label={t('sidebar')}
        style={drag === undefined ? undefined : { width }}
        className={`relative z-10 flex h-full max-w-[calc(100dvw-var(--shell-rail))] shrink-0 flex-col bg-(--shell-menu-bg) text-(color:--shell-menu-text)
          shadow-[4px_0_8px_-4px] ${dark ? 'shadow-black/25' : 'shadow-black/15'}
          ${compact ? 'w-(--shell-compact)' : 'w-(--shell-menu)'}`}>
        <div data-shell="logo" className={`@container flex h-(--shell-rail) shrink-0 items-center ${compact ? 'flex-col justify-center' : 'justify-between gap-2 ps-5 pe-3'}`}>
          <p className={`truncate leading-none font-extrabold tracking-tighter ${compact
            ? 'text-[length:min(var(--shell-logo-size),45cqw,calc(var(--shell-rail)-var(--shell-menu-button)-0.25rem))]'
            : 'text-[length:min(var(--shell-logo-size),calc((100cqw-var(--shell-menu-button)-0.5rem)/4))]'}`}>
            <span className="text-(color:--shell-logo)">{brand}</span><span className={compact ? 'sr-only' : undefined}>{t('brand').slice(brand.length)}</span>
          </p>
          <Hint content={toggleLabel} trigger={
            <Button aria-label={toggleLabel} aria-expanded={!compact} aria-controls={menuId}
              className={`grid size-(--shell-menu-button) shrink-0 cursor-pointer place-items-center rounded-md hover:bg-(--shell-menu-hover) ${colorTransition}`}
              onClick={() => setCollapsed(!compact)}>
              <ToggleIcon aria-hidden className={menuIcon} />
            </Button>
          } />
        </div>
        <nav className={`mt-5 min-h-0 flex-1 overflow-y-auto pb-5 ${compact ? 'px-1' : 'px-3'}`} aria-label={t('sidebar')}>
          {groups.map(group => <div key={group.id ?? group.label} role="group" aria-label={group.label} className="mb-5 last:mb-0">
            {!compact && <div className="group/section mb-1 flex min-h-6 items-center justify-between gap-1">
              <h2 className="truncate px-2 text-xs font-semibold text-muted">{group.label}</h2>
              {group.add && <Hint content={group.add.label} trigger={
                <Button aria-label={group.add.label} onClick={group.add.onClick}
                  className="grid size-6 shrink-0 cursor-pointer place-items-center rounded text-muted opacity-0 hover:bg-(--shell-menu-hover)
                    hover:text-content group-hover/section:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100">
                  <IconPlus className="size-icon-sm" aria-hidden />
                </Button>
              } />}
            </div>}
            <div className={itemGroup}>
              {group.items.map(({ id: key, label, icon: Icon, color, select, checked, expanded, nested, disabled, actions }) => {
                if (checked !== undefined) {
                  const check = { checked, onCheckedChange: select }
                  // The expanded wrapper and compact checkbox have different trigger nodes.
                  return <Hint key={compact ? 'icon-' + key : key} content={label} onlyOverflow={!compact} placement={{ side: 'right' }}
                    trigger={compact ? (
                      <Checkbox.Root nativeButton render={<button type="button" />} aria-label={label} {...check}
                        className={`relative flex cursor-pointer items-center rounded-md hover:bg-(--shell-menu-hover)
                          data-checked:bg-(--shell-menu-active) data-checked:text-(color:--shell-menu-selected) ${itemSize} ${colorTransition}`}>
                        <Icon aria-hidden stroke={1.75} className={menuIcon} />
                        <Checkbox.Indicator className="absolute end-0 bottom-0 rounded-full bg-(--shell-menu-active)">
                          <IconCheck aria-hidden className="size-3" stroke={3} />
                        </Checkbox.Indicator>
                      </Checkbox.Root>
                    ) : (
                      <div className={`flex items-center rounded-md hover:bg-(--shell-menu-hover) ${itemSize}`}>
                        <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', dark }}
                          label={label} {...check}>
                          <span className="truncate text-(color:--shell-menu-text)">{label}</span>
                        </CheckboxControl>
                      </div>
                    )} />
                }
                const item = (
                  <Hint key={key} content={label} onlyOverflow={!compact} placement={{ side: 'right' }} trigger={
                    <Button aria-label={label} aria-current={current === key ? 'page' : undefined} aria-expanded={expanded}
                      disabled={disabled}
                      className={`relative flex shrink-0 cursor-pointer items-center rounded-md text-base disabled:cursor-wait
                        ${nested && !compact ? 'ps-7!' : ''} ${itemSize} ${actions && !compact ? 'pe-7!' : ''} ${key === current
                        ? 'bg-(--shell-menu-active) font-semibold text-(color:--shell-menu-selected)' : 'hover:bg-(--shell-menu-hover)'}`}
                      onClick={select}>
                      <Icon aria-hidden stroke={1.75} className={menuIcon} color={color} />
                      {!compact && <span className="truncate">{label}</span>}
                      {expanded !== undefined && <IconChevronDown aria-hidden
                        className={`shrink-0 motion-safe:transition-transform ${compact ? 'absolute end-0 bottom-0 size-3' : 'ms-auto size-icon-sm'}
                          ${expanded ? '' : '-rotate-90'}`} />}
                    </Button>
                  } />
                )
                return !actions || compact ? item : <div key={key} className="group/item relative min-w-0">
                  {item}
                  <div className="absolute inset-y-0 end-1.5 flex items-center opacity-0 group-hover/item:opacity-100
                    group-focus-within/item:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
                    {actions}
                  </div>
                </div>
              })}
            </div>
          </div>)}
        </nav>
        <ShellAction action="account" t={t} avatar={account.avatar} sidebar={{ name: account.name, compact }}>
          {account.content}
        </ShellAction>
      </aside>
    </Resizable>
  )
}

const narrow = '(width < 48rem)'

export function useShellMenu(mode: 'auto' | 'desktop' | 'mobile' = 'auto', initiallyCollapsed = false) {
  const [small, setSmall] = useState(() => matchMedia(narrow).matches)
  const overlay = mode === 'auto' ? small : mode === 'mobile'
  const [collapsed, setCollapsed] = useState(overlay || initiallyCollapsed)
  useEffect(() => {
    const media = matchMedia(narrow)
    const adapt = () => setSmall(media.matches)
    media.addEventListener('change', adapt)
    return () => media.removeEventListener('change', adapt)
  }, [])
  useEffect(() => { setCollapsed(overlay || initiallyCollapsed) }, [overlay, initiallyCollapsed])
  const closeOverlay = useCallback(() => {
    if (overlay) setCollapsed(true)
  }, [overlay])
  return { collapsed, setCollapsed, closeOverlay, overlay }
}

export function ShellLayout({ locale, settings, dark, menu, rail, sidebar, tools, children }: {
  locale: InterfaceLocale
  settings: ShellSettingsValue
  dark: boolean
  menu: ReturnType<typeof useShellMenu>
  rail: ReactNode
  sidebar: Pick<Props, 't' | 'groups' | 'account' | 'current' | 'setWidth'>
  tools?: ReactNode
  children: ReactNode
}) {
  const portal = useRef<HTMLDivElement>(null)
  const { style } = shellVariables(settings, dark ? 'dark' : 'light')
  return (
    <ControlPortalContext.Provider value={portal}>
      <div lang={locale} style={style}
        className="relative isolate flex h-dvh overflow-hidden bg-page font-sans text-content"
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.defaultPrevented) menu.closeOverlay()
        }}>
        <FeedbackLayer locale={locale}>
        {rail}
        <div className={'relative z-10 h-full shrink-0 ' + (menu.overlay ? 'w-(--shell-compact)' : '')}>
          {menu.overlay && !menu.collapsed && <div aria-hidden className="fixed inset-y-0 start-(--shell-rail) end-0 bg-neutral-ink/15"
            onClick={menu.closeOverlay} />}
          <ShellSidebar {...sidebar} dark={dark} sizes={settings.sizes}
            collapsed={menu.collapsed} setCollapsed={menu.setCollapsed} />
        </div>
        <main data-testid="work-area" className="@container relative flex min-w-0 flex-1 flex-col [&_table]:border-t-0">
          {children}
        </main>
        {tools}
        <div className="absolute inset-x-0 top-0" ref={portal} />
        </FeedbackLayer>
      </div>
    </ControlPortalContext.Provider>
  )
}
