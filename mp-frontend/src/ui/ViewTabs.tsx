import { Button } from '@base-ui/react/button'
import { Tabs } from '@base-ui/react/tabs'
import { IconPlus, type Icon } from '@tabler/icons-react'
import { createContext, useContext, useImperativeHandle, useLayoutEffect, useRef, type KeyboardEventHandler, type ReactNode, type Ref } from 'react'
import { ActionMenu, type Command } from './ActionMenu'
import { Hint } from './Hint'
import { colorTransition } from './button-preview'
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

type Variant = 'underline' | 'pill'
const TabVariant = createContext<Variant>('underline')
export const SortingTabsContext = createContext(false)

const underline = 'after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-(--shell-tab-line)'
const hover = 'hover:text-content hover:after:bg-(--shell-tab-hover)'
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
  dragging?: boolean
  onKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>
}

export function ViewTab({ ref, value, name, active, icon: Leading, badge, description, actions, dragging, onKeyDownCapture }: ViewTabProps) {
  const sortable = dragging !== undefined
  const pill = useContext(TabVariant) === 'pill'
  const sorting = useContext(SortingTabsContext)
  const mode = !pill ? underline : sorting ? '' : colorTransition
  const moving = pill && sorting && active ? 'rounded-md bg-action-normal-fill shadow-sm'
    : dragging && pill ? 'rounded-md bg-(--pill-fill) shadow-sm'
      : dragging ? 'bg-(--shell-tab-bg) shadow-sm' : ''
  const selected = pill ? 'text-action-normal-ink' : 'text-(color:--shell-tab-selected) after:bg-(--shell-tab-active)'
  const idle = pill ? 'hover:text-content' : hover
  return (
    <div ref={ref} role="presentation" tabIndex={sortable ? -1 : undefined} onKeyDownCapture={onKeyDownCapture}
      className={`group/tab relative flex h-full shrink-0 items-center font-medium ${mode}
        ${moving} ${active ? selected : idle}`}>
      <Hint onlyOverflow hoverable={false} placement={{ side: 'bottom' }} content={name} trigger={
        <Tabs.Tab value={value} aria-label={name} aria-description={description}
          aria-keyshortcuts={sortable ? 'Shift+ArrowLeft Shift+ArrowRight' : undefined}
          onFocus={event => {
            // A pointer press may become a drag. Wait for the click to select.
            if (sortable && !event.currentTarget.matches(':focus-visible')) event.preventBaseUIHandler()
          }}
          className={`flex h-full cursor-pointer items-center gap-1.5 px-(--shell-tab-padding) ${pill ? 'rounded-md' : ''}
            focus-visible:inset-ring focus-visible:inset-ring-current`}>
          {Leading && <Leading aria-hidden stroke={1.75} className={viewTabIcon} />}
          <span className={`truncate ${pill ? 'max-w-[min(13rem,60cqw)]' : 'max-w-[min(13rem,round(down,35cqw,1px))]'}`}>{name}</span>
          {badge}
        </Tabs.Tab>
      } />
      {active && !dragging && actions}
    </div>
  )
}

export function ViewTabList({ ref, barRef, calendarRef, label, add, reserveAdd, reveal, tools, endActions, children, variant = 'underline', tone = 'primary', dark = false, ...attributes }: {
  ref?: Ref<HTMLDivElement>
  barRef?: Ref<HTMLDivElement>
  calendarRef?: Ref<HTMLDivElement>
  label: string
  variant?: Variant
  tone?: 'primary' | 'neutral'
  dark?: boolean
  add?: { label: string; disabled?: boolean } & ({ onClick: () => void } | { items: readonly Command[] })
  reserveAdd?: boolean
  tools?: ReactNode
  endActions?: ReactNode
  reveal?: string
  children: ReactNode
}) {
  const pill = variant === 'pill'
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
    ...defaultAppearance, variant: 'solid', dark, tone: tone === 'primary' ? 'accent' : 'content',
  }, 'button')
  // Reserve space for the active tab when a side card leaves a narrow pane.
  // Let the action group move as a unit if it no longer fits beside the tabs.
  const narrowBar = endActions ? '@max-[18rem]:h-auto @max-[18rem]:flex-wrap @max-[18rem]:gap-y-0' : ''
  const narrowTabs = endActions ? '@max-[18rem]:h-(--shell-tab-height) @max-[18rem]:flex-1 @max-[18rem]:min-w-[min(6rem,45cqw)]' : ''
  const addButton = add && <Button aria-label={add.label} onClick={'onClick' in add ? add.onClick : undefined} disabled={add.disabled}
    className={`relative grid h-full shrink-0 cursor-pointer place-items-center disabled:cursor-default disabled:opacity-50
      ${pill ? 'hover:text-content' : underline + ' ' + hover} ${colorTransition} ${addWidth}
      ${endActions ? '@max-[18rem]:h-(--shell-tab-height)' : ''} ${calendarRef ? '@max-[62rem]:h-(--shell-tab-height)' : ''}`}>
    <IconPlus aria-hidden className={viewTabIcon} />
  </Button>
  return (
    <div ref={barRef} {...attributes} className={`flex shrink-0 items-center gap-(--shell-tab-gap) text-sm text-(color:--shell-tab-text) ${narrowBar}
      ${calendarRef ? '@max-[62rem]:h-auto @max-[62rem]:flex-wrap @max-[62rem]:gap-y-0' : ''}
      ${tools ? '@max-2xl:h-auto @max-2xl:flex-wrap @max-2xl:gap-y-0' : ''}
      ${pill ? 'h-control-lg bg-page' : 'h-(--shell-tab-height) border-b border-divider bg-(--shell-tab-bg) px-[min(var(--shell-tab-gutter),6cqw)]'}`}>
      <Tabs.List ref={strip} activateOnFocus aria-label={label} style={colors ? colors.style : undefined}
        className={`flex h-full min-w-0 items-center overflow-x-auto ${narrowTabs}
          ${calendarRef ? '@max-[62rem]:h-(--shell-tab-height) @max-[62rem]:flex-1 @max-[62rem]:max-w-max' : ''} ${tools ? '@max-2xl:h-(--shell-tab-height) @max-2xl:flex-1' : ''} ${pill
          ? `relative isolate gap-1 rounded-lg bg-(--pill-fill) p-1 ${dark
            ? '[--pill-fill:color-mix(in_srgb,var(--color-page),white_10%)]'
            : '[--pill-fill:color-mix(in_srgb,var(--color-page),black_6%)]'}`
          : 'gap-(--shell-tab-gap)'}`}>
        {/* During a drag dnd-kit positions the tab outside its layout slot. Let
            the tab carry its fill, then measure the indicator in its new slot. */}
        {pill && !sorting && <Tabs.Indicator data-tab-pill="" className="pointer-events-none absolute top-(--active-tab-top) left-0
          h-(--active-tab-height) w-(--active-tab-width) translate-x-(--active-tab-left) rounded-md bg-action-normal-fill shadow-sm
          motion-safe:transition-[translate,width,background-color] motion-safe:duration-200 motion-safe:ease-out" />}
        <TabVariant value={variant}>{children}</TabVariant>
      </Tabs.List>
      {reserveAdd && !add && <span aria-hidden className={`shrink-0 ${addWidth}`} />}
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
      {endActions && <div className={`flex shrink-0 items-center gap-1 empty:hidden @max-[18rem]:h-(--shell-tab-height)
        @max-[18rem]:max-w-full @max-[18rem]:overflow-x-auto @max-[18rem]:[&>button]:shrink-0 ${tools ? 'ms-1 @max-2xl:ms-auto' : 'ms-auto'}`}>
        {endActions}
      </div>}
    </div>
  )
}
