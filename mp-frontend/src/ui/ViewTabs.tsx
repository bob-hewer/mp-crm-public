import { Button } from '@base-ui/react/button'
import { Tabs } from '@base-ui/react/tabs'
import { IconChevronDown, IconPlus, type Icon } from '@tabler/icons-react'
import { createContext, useContext, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEventHandler, type ReactNode, type Ref } from 'react'
import { ActionMenu, type ActionMenuEntry, type Command } from './ActionMenu'
import { Hint } from './Hint'
import { MoreButton } from './MoreButton'
import { colorTransition, stateClasses } from './button-preview'
import { controlFrame, defaultAppearance } from './control-appearance'

// Undefined keeps standalone calendars inline. Null waits for the tab bar to mount.
export const CalendarToolbarContext = createContext<HTMLDivElement | null | undefined>(undefined)
export function useCalendarToolbar() {
  return useContext(CalendarToolbarContext)
}

export function nextViewName(label: string, names: string[]) {
  const used = new Set(names.map(name => name.trim().toLowerCase()))
  let name = label
  for (let suffix = 2; used.has(name.toLowerCase()); suffix++) name = `${label} ${suffix}`
  return name
}

// Choose from the full order before deletion. A hidden tab may currently
// occupy the fifth slot, and its actual neighbour can be hidden too.
export function viewAfterRemoval(order: readonly string[], active: string) {
  const index = order.indexOf(active)
  return order[index - 1] ?? order[index + 1]
}

// Only the active view's menu owns the editor. A permission or version change
// invalidates the edit instead of applying an old name to a different view.
export function useViewRename(key: string, t: (key: 'viewName' | 'requiredName' | 'longName') => string, save?: (name: string) => void) {
  const input = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<{ key: string; initial: string; value: string }>()
  if (draft && (draft.key !== key || !save)) setDraft(undefined)
  const editor = draft && save && <input ref={input} aria-label={t('viewName')} defaultValue={draft.value}
    className="field-sizing-content min-w-[1ch] max-w-full bg-transparent outline-none"
    onFocus={event => event.currentTarget.select()}
    onChange={event => {
      const name = event.currentTarget.value.trim()
      event.currentTarget.setCustomValidity(!name ? t('requiredName') : Array.from(name).length > 128 ? t('longName') : '')
    }}
    onBlur={event => {
      const name = event.currentTarget.value.trim()
      setDraft(undefined)
      if (name && name !== draft.initial && event.currentTarget.validity.valid) save(name)
    }}
    onKeyDown={event => {
      event.stopPropagation()
      if (event.nativeEvent.isComposing || !['Enter', 'Escape'].includes(event.key)) return
      event.preventDefault()
      if (event.key === 'Escape') event.currentTarget.value = draft.initial
      else if (!event.currentTarget.reportValidity()) return
      // Move focus back to the same tab. Blur is the single commit path.
      event.currentTarget.closest('[role=presentation]')?.querySelector<HTMLElement>('[role=tab]')?.focus({ preventScroll: true })
    }} />
  return { start: (initial: string, value = initial) => setDraft({ key, initial, value }), finalFocus: () => input.current ?? true, editor }
}

type Variant = 'underline' | 'pill' | 'subtle-pill'
const TabVariant = createContext<Variant>('underline')
export const SortingTabsContext = createContext(false)

const underline = 'after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-(--shell-tab-line)'
const hover = 'hover:text-content hover:after:bg-(--shell-tab-hover)'
const subtleHover = 'hover:text-content hover:bg-(--shell-tab-hover) hover:inset-ring hover:inset-ring-(--color-control-border)'
const subtleFill = `inset-ring-(length:--shell-tab-line) ${stateClasses.normal}`
const solidFill = 'bg-action-normal-fill shadow-sm'
const addWidth = 'w-[min(calc(var(--shell-tab-height)-0.5rem),2.5rem)]'
export const viewTabIcon = 'size-(--shell-tab-icon) shrink-0'
export const viewTabButton = {
  iconClassName: `${viewTabIcon} absolute end-0 translate-x-[calc(50%_-_--spacing(0.75))]`,
  className: `absolute end-0 h-full max-w-(--shell-tab-padding) opacity-0 pointer-events-none
    group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100
    data-popup-open:opacity-100 motion-safe:transition-opacity pointer-coarse:pointer-events-auto pointer-coarse:opacity-100`,
}

type ViewTabProps = {
  ref?: Ref<HTMLDivElement>
  value: string
  name: string
  active: boolean
  icon?: Icon
  badge?: ReactNode
  description?: string
  actions?: ReactNode
  editor?: ReactNode
  dragging?: boolean
  onClick?: () => void
  onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>
}

export function ViewTab({ ref, value, name, active, icon: Leading, badge, description, actions, editor, dragging, onClick, onKeyDownCapture }: ViewTabProps) {
  const sortable = dragging !== undefined
  const variant = useContext(TabVariant)
  const pill = variant !== 'underline'
  const subtle = variant === 'subtle-pill'
  const sorting = useContext(SortingTabsContext)
  // Stop painting the hover fill on selection. Only the sliding indicator
  // should occupy the destination while it travels from the previous tab.
  const mode = !pill ? underline : sorting || (subtle && active) ? '' : colorTransition
  const moving = pill && sorting && active ? (subtle ? subtleFill : solidFill)
    : dragging && pill ? 'bg-(--pill-fill) shadow-sm'
      : dragging ? 'bg-(--shell-tab-bg) shadow-sm' : ''
  const selected = pill ? 'text-action-normal-ink' : 'text-(color:--shell-tab-selected) after:bg-(--shell-tab-active)'
  const idle = subtle ? subtleHover : pill ? 'hover:text-content' : hover
  const editing = active && editor
  const layout = 'flex h-full items-center gap-1.5 px-(--shell-tab-padding)'
  const width = pill ? 'max-w-[min(13rem,60cqw)]' : 'max-w-[min(13rem,round(down,35cqw,1px))]'
  const icon = Leading && <Leading aria-hidden stroke={1.75} className={viewTabIcon} />
  return (
    <div ref={ref} role="presentation" tabIndex={sortable ? -1 : undefined} onKeyDownCapture={onKeyDownCapture}
      className={`group/tab relative flex h-full shrink-0 items-center font-medium ${pill ? 'rounded-md' : ''} ${mode}
        ${moving} ${active ? selected : idle}`}>
      <Hint onlyOverflow hoverable={false} placement={{ side: 'bottom' }} content={name} trigger={
        <Tabs.Tab value={value} onClick={onClick} aria-label={name} aria-description={description}
          aria-keyshortcuts={sortable ? 'Shift+ArrowLeft Shift+ArrowRight' : undefined}
          onFocus={event => {
            // A pointer press may become a drag. Wait for the click to select.
            if (sortable && !event.currentTarget.matches(':focus-visible')) event.preventBaseUIHandler()
          }}
          className={`${layout} ${editing ? 'pointer-events-none absolute inset-0 w-full opacity-0' : 'cursor-pointer'} ${pill ? 'rounded-md' : ''}
            focus-visible:inset-ring focus-visible:inset-ring-current`}>
          {!editing && <>{icon}<span className={`truncate ${width}`}>{name}</span>{badge}</>}
        </Tabs.Tab>
      } />
      {/* Keep the input outside the tab button and its drag target. The
          button follows the editor's width for the selected indicator. */}
      {editing && <span className={layout}>{icon}<span className={`flex ${width}`}>{editor}</span>{badge}</span>}
      {active && !dragging && actions}
    </div>
  )
}

type TabMenu = { label: string; items: readonly ActionMenuEntry[]; finalFocus?: ComponentProps<typeof ActionMenu>['finalFocus'] }

export function ViewTabMenu({ menu, dark }: { menu: TabMenu; dark: boolean }) {
  return <ActionMenu {...menu} placement={{ side: 'bottom', align: 'start' }}
    appearance={{ ...defaultAppearance, dark, variant: 'ghost', size: 'sm' }}
    trigger={<MoreButton aria-label={menu.label} iconClassName={viewTabIcon} className="h-full w-[23px]" />} />
}

export function ViewTabList({
  ref, barRef, calendarRef, label, add, menu, menuRef, overflow, reveal, tools, endActions, children,
  variant = 'underline', tone = variant === 'subtle-pill' ? 'neutral' : 'primary', dark = false, ...attributes
}: {
  ref?: Ref<HTMLDivElement>
  barRef?: Ref<HTMLDivElement>
  calendarRef?: Ref<HTMLDivElement>
  label: string
  variant?: Variant
  tone?: 'primary' | 'neutral'
  dark?: boolean
  add?: { label: string; disabled?: boolean } & ({ onClick: () => void } | { items: readonly Command[] })
  menu?: TabMenu
  menuRef?: Ref<HTMLDivElement>
  overflow?: { label: string; items: readonly Command[] }
  tools?: ReactNode
  endActions?: ReactNode
  reveal?: string
  children: ReactNode
}) {
  const pill = variant !== 'underline'
  const subtle = variant === 'subtle-pill'
  const sorting = useContext(SortingTabsContext)
  const strip = useRef<HTMLDivElement>(null)
  useImperativeHandle(ref, () => strip.current!, [])
  useLayoutEffect(() => {
    const list = strip.current
    const tab = list?.querySelector<HTMLElement>('[role=tab][aria-selected=true]')?.parentElement
    if (!reveal || !tab || !list) return
    // Reveal the tab and its menu without scrolling an ancestor card or page.
    const scroll = () => {
      if (list.scrollWidth <= list.clientWidth) return
      const strip = list.getBoundingClientRect()
      const item = tab.getBoundingClientRect()
      if (item.right > strip.right || item.width > strip.width) list.scrollLeft += item.right - strip.right
      else if (item.left < strip.left) list.scrollLeft -= strip.left - item.left
    }
    scroll()
    const observer = new ResizeObserver(scroll)
    observer.observe(tab)
    observer.observe(list)
    return () => observer.disconnect()
  }, [reveal, label])
  const colors = pill && controlFrame({
    ...defaultAppearance, variant: subtle ? 'subtle' : 'solid', dark, tone: tone === 'neutral' ? 'content' : 'accent',
  }, 'button')
  // Keep the selected pill close to its resting fill in either palette.
  const pillHover = tone !== 'neutral'
    ? 'group-has-[[aria-selected=true]:hover]/views:bg-action-hover-fill/(--opacity-action-hover-fill)'
    : dark
      ? 'group-has-[[aria-selected=true]:hover]/views:bg-[color-mix(in_srgb,var(--color-action-normal-fill)_70%,var(--color-action-hover-fill))]'
      : 'group-has-[[aria-selected=true]:hover]/views:bg-[color-mix(in_srgb,var(--color-action-normal-fill)_70%,var(--color-surface))]'
  // Keep the add menu visible when a side card narrows the scrolling strip.
  const narrowBar = subtle
    ? '@max-[28rem]:h-auto @max-[28rem]:flex-wrap @max-[28rem]:gap-y-0'
    : '@max-[18rem]:h-auto @max-[18rem]:flex-wrap @max-[18rem]:gap-y-0'
  const narrowTabs = [
    endActions && (subtle
      ? '@max-[28rem]:h-(--shell-tab-height) @max-[28rem]:flex-1 @max-[28rem]:min-w-[min(9rem,100%)]'
      : '@max-[18rem]:h-(--shell-tab-height) @max-[18rem]:flex-1 @max-[18rem]:min-w-[min(6rem,45cqw)]'),
    calendarRef && '@max-[62rem]:h-(--shell-tab-height) @max-[62rem]:flex-1 @max-[62rem]:max-w-max',
    tools && '@max-2xl:h-(--shell-tab-height) @max-2xl:flex-1',
  ].filter(Boolean).join(' ')
  const addButton = add && <Button aria-label={add.label} onClick={'onClick' in add ? add.onClick : undefined} disabled={add.disabled}
    className={`relative grid h-full shrink-0 cursor-pointer place-items-center disabled:cursor-default disabled:opacity-50
      ${pill ? 'hover:text-content' : underline + ' ' + hover} ${colorTransition} ${addWidth}
      ${endActions ? '@max-[18rem]:h-(--shell-tab-height)' : ''} ${calendarRef ? '@max-[62rem]:h-(--shell-tab-height)' : ''}`}>
    <IconPlus aria-hidden className={viewTabIcon} />
  </Button>
  const stripStyle = variant === 'pill'
    ? `rounded-lg bg-(--pill-fill) gap-1 p-1 ${dark
      ? '[--pill-fill:color-mix(in_srgb,var(--color-page),white_10%)]'
      : '[--pill-fill:color-mix(in_srgb,var(--color-page),black_6%)]'}`
    : 'gap-(--shell-tab-gap)'
  const tabs = (
    <Tabs.List ref={strip} activateOnFocus aria-label={label} style={colors ? colors.style : undefined}
      className={`flex h-full min-w-0 items-center overflow-x-auto ${stripStyle} ${pill ? 'relative isolate' : ''}
        ${subtle ? 'group/views' : narrowTabs}`}>
      {/* During a drag dnd-kit positions the tab outside its layout slot. Let
          the tab carry its fill, then measure the indicator in its new slot. */}
      {pill && !sorting && <Tabs.Indicator data-tab-pill="" className={`pointer-events-none absolute top-(--active-tab-top) left-0
        h-(--active-tab-height) w-(--active-tab-width) translate-x-(--active-tab-left) rounded-md
        ${subtle ? subtleFill + ' ' + pillHover : solidFill}
        motion-safe:transition-[translate,width,background-color] motion-safe:duration-200 motion-safe:ease-out`} />}
      <TabVariant value={variant}>{children}</TabVariant>
    </Tabs.List>
  )
  return (
    <div ref={barRef} {...attributes} className={`flex shrink-0 items-center gap-(--shell-tab-gap) text-sm text-(color:--shell-tab-text)
      @max-[36rem]:has-[[data-shell=search]]:flex-wrap @max-[36rem]:has-[[data-shell=search]]:h-auto
      @max-[36rem]:has-[[data-shell=search]]:gap-y-0 @max-[36rem]:has-[[data-shell=search]]:[&>:first-child]:h-(--shell-tab-height)
      ${endActions ? narrowBar : ''}
      ${calendarRef ? '@max-[62rem]:h-auto @max-[62rem]:flex-wrap @max-[62rem]:gap-y-0' : ''}
      ${tools ? '@max-2xl:h-auto @max-2xl:flex-wrap @max-2xl:gap-y-0' : ''}
      ${variant === 'pill' ? 'h-control-lg bg-page' : 'h-(--shell-tab-height) bg-(--shell-tab-bg) px-[min(var(--shell-tab-gutter),6cqw)]'}
      ${variant === 'underline' ? 'border-b border-divider' : ''}`}>
      {subtle ? (
        // Both menus stay reachable while names scroll. They are outside the
        // tablist so neither participates in selection or sorting.
        <div className={`flex h-full min-w-0 max-w-max items-center rounded-lg border-y-3 border-transparent
          bg-(--pill-fill) bg-clip-padding p-0.5
          [--pill-fill:color-mix(in_srgb,var(--shell-tab-bg),var(--color-content)_6%)] ${narrowTabs}`}>
          {tabs}
          {overflow && <ActionMenu {...overflow} placement={{ side: 'bottom', align: 'start' }}
            appearance={{ ...defaultAppearance, dark, variant: 'ghost', size: 'sm' }}
            trigger={<Button aria-label={overflow.label}
              className="grid h-full w-[23px] shrink-0 cursor-pointer place-items-center opacity-60 motion-safe:transition-opacity
                hover:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100">
              <IconChevronDown aria-hidden stroke={1.75} className={viewTabIcon} />
            </Button>} />}
          {menu && <ViewTabMenu menu={menu} dark={dark} />}
          {menuRef && <div className="contents" ref={menuRef} />}
        </div>
      ) : tabs}
      {add && addButton && ('items' in add
        ? <ActionMenu label={add.label} trigger={addButton} items={add.items} placement={{ side: 'bottom', align: 'start' }}
            appearance={{ ...defaultAppearance, dark, variant: 'ghost', size: 'sm' }} />
        : <Hint hoverable={false} placement={{ side: 'bottom' }} content={add.label} trigger={addButton} />)}
      {calendarRef && <div ref={calendarRef} data-calendar-toolbar=""
        className="me-1 flex min-w-[35rem] flex-1 items-center @max-[62rem]:me-0 @max-[62rem]:order-last @max-[62rem]:min-w-0 @max-[62rem]:basis-full @max-[62rem]:pb-1" />}
      {/* Keep the primary action outside the scrolling tablist. Secondary
          commands can wrap below it when a card narrows the available pane. */}
      {tools && <div className="ms-auto flex shrink-0 flex-wrap items-center gap-1 @max-2xl:order-last @max-2xl:basis-full @max-2xl:justify-end @max-2xl:pb-1">
        {tools}
      </div>}
      {endActions && <div className={`flex shrink-0 items-center gap-1 empty:hidden
        has-[[data-shell=search]]:shrink has-[[data-shell=search]]:[&>button]:shrink-0
        @max-[36rem]:has-[[data-shell=search]]:basis-full @max-[36rem]:has-[[data-shell=search]]:flex-wrap
        @max-[36rem]:has-[[data-shell=search]]:justify-end @max-[36rem]:has-[[data-shell=search]]:py-1 ${tools ? 'ms-1 @max-2xl:ms-auto' : 'ms-auto'}
        ${subtle ? '@max-[28rem]:max-w-full @max-[28rem]:flex-wrap @max-[28rem]:justify-end @max-[28rem]:py-1'
          : '@max-[18rem]:h-(--shell-tab-height) @max-[18rem]:max-w-full @max-[18rem]:overflow-x-auto @max-[18rem]:[&>button]:shrink-0'}`}>
        {endActions}
      </div>}
    </div>
  )
}
