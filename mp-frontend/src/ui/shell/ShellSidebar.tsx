import { Button } from '@base-ui/react/button'
import { Checkbox } from '@base-ui/react/checkbox'
import { IconCheck, IconChevronDown, IconLayoutSidebarLeftCollapse, IconMenu2, IconPlus, IconSearch, type Icon } from '@tabler/icons-react'
import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type Ref, type KeyboardEvent } from 'react'
import { Resizable } from 'react-resizable'
import { IconPickerButton } from '../ColorIconField'
import { Hint } from '../Hint'
import { FeedbackLayer, SaveFeedbackLayer } from '../feedback/FeedbackLayer'
import { ButtonControl } from '../ActionControls'
import { CheckboxControl } from '../ValueControls'
import type { AvatarValue } from '../ControlAvatar'
import { colorTransition } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import type { InterfaceLocale } from '../InterfaceSettings'
import type { ShellLabels } from './shell-labels'
import { menuBounds, shellVariables, type ShellSettingsValue } from './shell-theme'
import { MenuDrag, MenuSlot } from './ShellMenuDrag'
import { ShellAction } from './ShellChrome'

export type ShellMenuItem = {
  id: string
  label: string
  icon: Icon
  iconAction?: { label: string; value: string; select: (next?: string) => void }
  color?: string
  ref?: Ref<HTMLButtonElement>
  select: () => void
  checked?: boolean
  expanded?: boolean
  nested?: boolean
  parentId?: string | null
  layoutId?: string
  separator?: boolean
  draggable?: boolean
  disabled?: boolean
  editor?: ReactNode
  actions?: ReactNode
}
export type ShellMenuGroup = {
  id?: string; label: string; items: readonly ShellMenuItem[]
  editor?: ReactNode
  actions?: ReactNode
  fixed?: boolean
  disclosure?: { expanded: boolean; toggle: () => void }
  place?: (id: string, parent: string | null, before?: string) => void
  add?: { label: string; onClick: () => void }
}

type Props = {
  t: ShellLabels
  dark: boolean
  current?: string
  groups: readonly ShellMenuGroup[]
  search: { label: string; open: () => void; field: ReactNode }
  account: {
    name: string
    avatar?: AvatarValue
    content: (close: () => void) => ReactNode
    toolbar?: ReactNode
  }
  sizes: ShellSettingsValue['sizes']
  collapsed: boolean
  setCollapsed: (collapsed: boolean) => void
  setWidth: (width: number) => void
}

export function ShellSidebar({
  t, dark, current, groups, search, account, sizes, collapsed, setCollapsed, setWidth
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
  const heading = 'min-w-0 truncate px-2 text-xs font-semibold text-muted'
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
        className={`group/sidebar relative z-10 flex h-full max-w-[calc(100dvw-var(--shell-rail))] shrink-0 flex-col bg-(--shell-menu-bg) text-(color:--shell-menu-text)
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
        <div className={`mt-2 flex shrink-0 items-center justify-center gap-1 ${compact ? 'px-1' : 'px-3'}`}>
          {compact ? <Hint content={search.label} placement={{ side: 'right' }} trigger={
            <Button aria-label={search.label} aria-haspopup="dialog" onClick={search.open}
              className={`flex cursor-pointer items-center rounded-md text-base hover:bg-(--shell-menu-hover) ${itemSize} ${colorTransition}`}>
              <IconSearch aria-hidden className={menuIcon} stroke={1.75} />
            </Button>
          } /> : search.field}
        </div>
        {/* Let the last menu item scroll clear of the floating actions. */}
        <MenuDrag groups={groups} compact={compact} label={t('sidebar')}
          className={`mt-3 min-h-0 flex-1 overflow-y-auto pb-5 ${compact
            ? 'px-1 group-has-[[data-shell=toolbar]:not(:empty)]/sidebar:pb-20 group-has-[[data-shell=toolbar]:not(:empty)]/sidebar:scroll-pb-20'
            : 'px-3 group-has-[[data-shell=toolbar]:not(:empty)]/sidebar:pb-12 group-has-[[data-shell=toolbar]:not(:empty)]/sidebar:scroll-pb-12'}`}>
          {groups.map(group => <div key={group.id ?? group.label} role="group" aria-label={group.label} className="mb-5 last:mb-0">
            {!compact && <MenuSlot group={group} compact={compact} className="group/section mb-1 flex min-h-6 items-center justify-between gap-1"
              preview={<span className={heading}>{group.label}</span>}>
              <h2 tabIndex={group.place && !group.fixed ? 0 : undefined} className={`${heading} ${group.actions || group.add
                ? 'me-8 menu-idle:me-0' : ''} ${group.editor ? 'flex-1' : ''}`}>
                {group.editor ?? group.label}
                {group.disclosure && <Button aria-label={group.label} aria-expanded={group.disclosure.expanded}
                  className="absolute inset-y-0 -start-2.5 end-8 flex cursor-pointer items-center"
                  onClick={group.disclosure.toggle}>
                  <IconChevronDown aria-hidden className={`size-icon-sm opacity-0 group-hover/section:opacity-100 ${group.disclosure.expanded ? '' : '-rotate-90'}`} />
                </Button>}
              </h2>
              {(group.actions || group.add) && <div data-menu-actions="" className="absolute inset-y-0 end-1 flex items-center menu-idle:opacity-0">
                {group.actions}
                {group.add && <Hint content={group.add.label} trigger={
                  <ButtonControl label={group.add.label} onClick={group.add.onClick} iconOnly leading={<IconPlus />}
                    appearance={{ ...defaultAppearance, dark, size: 'xs', variant: 'ghost', tone: 'content' }} />
                } />}
              </div>}
            </MenuSlot>}
            <div className={itemGroup}>
              {(compact || group.disclosure?.expanded !== false) && group.items.map((row, index) => {
                const { id: key, label, icon: Icon, color, select, checked, expanded, nested, disabled, actions } = row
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
                const movable = !compact && row.draggable !== false && group.place
                const picker = !compact && !row.editor && row.iconAction
                const glyph = <Icon aria-hidden stroke={1.75} className={menuIcon} color={color} />
                const active = key === current ? 'bg-(--shell-menu-active) font-semibold text-(color:--shell-menu-selected)' : ''
                const padding = nested && !compact ? 'ps-7!' : ''
                const rowStyle = `relative flex shrink-0 cursor-pointer items-center rounded-md text-base disabled:cursor-wait
                  ${padding} ${itemSize} ${actions && !compact && !row.layoutId ? 'pe-7!' : ''} ${active || 'group-hover/menu-row:bg-(--shell-menu-hover)'}`
                const content = <>
                  {!compact && <span className={`truncate ${actions && row.layoutId && expanded === undefined
                    ? 'me-7 menu-idle:me-0' : ''}`}>{label}</span>}
                  {expanded !== undefined && <IconChevronDown aria-hidden
                    className={`shrink-0 motion-safe:transition-transform ${compact ? 'absolute end-0 bottom-0 size-3' : 'ms-auto size-icon-sm'}
                      ${actions && !compact ? 'invisible menu-idle:visible' : ''} ${expanded ? '' : '-rotate-90'}`} />}
                </>
                const item = row.editor && !compact ? (
                  <div data-menu-actions="" className={`flex min-h-(--shell-menu-button) items-center gap-2.5 rounded-md px-2.5 text-base ${active} ${padding}`}>
                    {glyph}{row.editor}
                  </div>
                ) : row.separator ? <div role="separator" aria-label={label} tabIndex={group.place && !compact ? 0 : undefined}
                  className={`flex h-6 w-full items-center px-2 ${nested && !compact ? 'ps-7' : ''}`}>
                  <div className="w-full border-t border-current/20" />
                </div> : (
                  <Hint key={key} content={label} onlyOverflow={!compact} placement={{ side: 'right' }} trigger={
                    <Button ref={row.ref} aria-label={label} aria-current={current === key ? 'page' : undefined} aria-expanded={expanded}
                      disabled={disabled}
                      aria-keyshortcuts={movable ? 'Shift+ArrowUp Shift+ArrowDown' + (expanded === undefined
                        ? ' Shift+ArrowLeft Shift+ArrowRight' : '') : undefined}
                      className={rowStyle} onClick={select}>
                      {picker ? <span aria-hidden className={menuIcon} /> : glyph}
                      {content}
                    </Button>
                  } />
                )
                return <MenuSlot group={group} item={row} compact={compact} key={key} className={compact ? 'group/menu-row w-(--shell-menu-button) self-center' : 'group/menu-row'}
                  preview={row.separator ? item : <div className={rowStyle}>{glyph}{content}</div>}>
                  {item}
                  {picker && <div data-menu-actions="" className="absolute inset-y-0 start-2.5 flex items-center">
                    <IconPickerButton {...picker} dark={dark} disabled={disabled}
                      trigger={<Button className="grid size-(--shell-menu-icon) cursor-pointer place-items-center rounded-sm hover:bg-(--shell-menu-hover)">
                        {glyph}
                      </Button>} />
                  </div>}
                  {actions && !compact && <div data-menu-actions="" className="absolute inset-y-0 end-1.5 flex items-center menu-idle:opacity-0">
                    {actions}
                  </div>}
                </MenuSlot>
              })}
            </div>
          </div>)}
        </MenuDrag>
        <div className="@container relative flex shrink-0 flex-col">
          <div data-shell="toolbar" className={`absolute bottom-full z-10 mb-2 w-fit empty:hidden ${compact ? 'self-center' : 'start-3'}`}>
            {account.toolbar}
          </div>
          <ShellAction action="account" t={t} avatar={account.avatar} sidebar={{ name: account.name, compact }}>
            {account.content}
          </ShellAction>
        </div>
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
  sidebar: Pick<Props, 't' | 'groups' | 'search' | 'account' | 'current' | 'setWidth'>
  tools?: ReactNode
  children: ReactNode
}) {
  const portal = useRef<HTMLDivElement>(null)
  const { style } = shellVariables(settings, dark ? 'dark' : 'light')
  return (
    <ControlPortalContext.Provider value={portal}>
      <div lang={locale} style={style}
        className={`relative isolate flex h-dvh overflow-hidden bg-page font-sans text-content ${dark ? 'scheme-dark' : 'scheme-light'}`}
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
          <SaveFeedbackLayer>{children}</SaveFeedbackLayer>
        </main>
        {tools}
        <div className="absolute inset-x-0 top-0" ref={portal} />
        </FeedbackLayer>
      </div>
    </ControlPortalContext.Provider>
  )
}
