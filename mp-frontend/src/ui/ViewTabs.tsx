import { Tabs } from '@base-ui/react/tabs'
import { IconChevronDown, IconDotsVertical, IconPlus, type Icon } from '@tabler/icons-react'
import { createContext, useContext, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEventHandler, type ReactNode, type Ref } from 'react'
import { TabsList, TabsTrigger } from '../components/ui/tabs'
import { ButtonControl } from './ActionControls'
import { ActionMenu, commandGroups, darkEllipsisSurface, type ActionMenuEntry, type Command } from './ActionMenu'
import { pillCapsule, tabCapsule, tabFill, tabSlide } from './tab-appearance'
import { Hint } from './Hint'
import { colorTransition } from './button-preview'
import { defaultAppearance } from './control-appearance'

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
  // Only a rename explicitly takes focus. Other commands can open a dialog
  // before the closing animation of this menu finishes.
  return { start: (initial: string, value = initial) => setDraft({ key, initial, value }), finalFocus: draft ? input : undefined, editor }
}

type Variant = 'pill' | 'subtle-pill'
type Tone = 'primary' | 'neutral'
const TabTone = createContext<Tone>('neutral')
export const SortingTabsContext = createContext(false)

// Maia paints the active trigger. Share its surface with the sliding Base UI
// indicator so dragging can carry that same fill without leaving a copy behind.
const fills = {
  neutral: tabFill,
  primary: 'bg-primary',
}
const viewTabIcon = 'size-(--shell-tab-icon) shrink-0'
const commandSize = 'size-[calc(var(--shell-tab-height)-6px)]! [&_svg]:size-(--shell-tab-icon)!'

function commandAppearance(dark: boolean) {
  return { ...defaultAppearance, dark, radius: 'rounded-full', tone: 'content', variant: 'subtle', size: 'sm' } as const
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
  const tone = useContext(TabTone)
  const sorting = useContext(SortingTabsContext)
  const moving = sorting && active ? fills[tone] : dragging ? 'bg-(--pill-fill)' : ''
  const selected = tone === 'neutral' ? 'text-(color:--shell-tab-selected)' : 'text-primary-foreground'
  const idle = 'hover:text-foreground hover:bg-(--shell-tab-hover)'
  const editing = active && editor
  const layout = 'inline-flex h-full items-center justify-center gap-1.5 px-(--shell-tab-padding) whitespace-nowrap'
  const width = 'max-w-[min(13rem,60cqw)]'
  const icon = Leading && <Leading aria-hidden stroke={1.75} className={viewTabIcon} />
  return (
    <div ref={ref} role="presentation" tabIndex={sortable ? -1 : undefined} onKeyDownCapture={onKeyDownCapture}
      className={`relative flex h-full shrink-0 items-center rounded-full font-medium ${moving}
        ${active ? selected : sorting ? '' : idle + ' ' + colorTransition}`}>
      <Hint onlyOverflow hoverable={false} placement={{ side: 'bottom' }} content={name} trigger={
        <TabsTrigger sliding value={value} onClick={onClick} aria-label={name} aria-description={description}
          aria-keyshortcuts={sortable ? 'Shift+ArrowLeft Shift+ArrowRight' : undefined}
          onFocus={event => {
            // A pointer press may become a drag. Wait for the click to select.
            if (sortable && !event.currentTarget.matches(':focus-visible')) event.preventBaseUIHandler()
          }}
          className={`${layout} flex-none border-0 py-0 text-inherit dark:text-inherit ${editing ? 'pointer-events-none absolute inset-0 w-full opacity-0' : 'cursor-pointer'} motion-safe:transition-none
            focus-visible:inset-ring focus-visible:inset-ring-current`}>
          {!editing && <>{icon}<span className={`truncate ${width}`}>{name}</span>{badge}</>}
        </TabsTrigger>
      } />
      {/* Keep the input outside the tab button and its drag target. The
          button follows the editor's width for the selected indicator. */}
      {editing && <span className={layout}>{icon}<span className={`flex ${width}`}>{editor}</span>{badge}</span>}
      {active && !dragging && actions}
    </div>
  )
}

type TabMenu = { label: string; disabled?: boolean; items: readonly ActionMenuEntry[]; finalFocus?: ComponentProps<typeof ActionMenu>['finalFocus'] }

export function ViewTabMenu({ menu, dark }: { menu: TabMenu; dark: boolean }) {
  const appearance = commandAppearance(dark)
  return <ActionMenu label={menu.label} items={menu.items} finalFocus={menu.finalFocus}
    placement={{ side: 'bottom', align: 'start' }} appearance={appearance}
    ellipsis trigger={<ButtonControl label={menu.label} iconOnly leading={<IconDotsVertical stroke={1.75} />}
      appearance={appearance} className={`${commandSize} hover:bg-popover ${darkEllipsisSurface}`} disabled={menu.disabled} />} />
}

export function ViewTabList({
  ref, barRef, calendarRef, label, add, menu, menuRef, overflow, reveal, tools, endActions, adaptive, children,
  variant = 'subtle-pill', tone = 'neutral', dark = false, ...attributes
}: {
  ref?: Ref<HTMLDivElement>
  barRef?: Ref<HTMLDivElement>
  calendarRef?: Ref<HTMLDivElement>
  label: string
  variant?: Variant
  tone?: Tone
  dark?: boolean
  add?: { label: string; disabled?: boolean } & ({ onClick: () => void } | { items: readonly Command[] })
  menu?: TabMenu
  menuRef?: Ref<HTMLDivElement>
  overflow?: { label: string; items: readonly Command[] }
  tools?: ReactNode
  adaptive?: {
    label: string
    actions: { command: Command; control?: ReactNode }[]
    exchange?: { commands: Command[]; control: ReactNode }
  }
  endActions?: ReactNode
  reveal?: string
  children: ReactNode
}) {
  const group = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState({ count: Infinity, exchange: true })
  const slots = adaptive?.actions.filter(item => item.control) ?? []
  const slotIds = slots.map(item => item.command.id).join(' ')
  const hasExchange = !!adaptive?.exchange
  const responsive = !!adaptive
  useLayoutEffect(() => {
    const row = group.current
    const bar = row?.parentElement
    if (!row || !bar) return
    // Keep the tab strip and its menu usable next to a docked card.
    // Measure hidden controls too so expanding never depends on the last fit.
    const elements = Array.from(row.children) as HTMLElement[]
    const fixed = elements.pop()!
    const exchange = hasExchange ? elements.pop() : undefined
    const measure = () => {
      const style = getComputedStyle(bar)
      const width = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      if (!width) return
      const gap = parseFloat(getComputedStyle(row).columnGap) || 0
      let free = width - Math.min(224, width * .65) - (parseFloat(style.columnGap) || 0)
      if (fixed.offsetWidth) free -= fixed.offsetWidth + gap
      const showExchange = !!exchange && width >= 320 && exchange.offsetWidth <= free
      if (exchange && !showExchange) free = 0
      if (showExchange) free -= exchange.offsetWidth + gap
      let count = 0
      for (const item of elements) {
        if (item.offsetWidth > free) break
        free -= item.offsetWidth + gap
        count++
      }
      setFit(old => old.count === count && old.exchange === showExchange ? old : { count, exchange: showExchange })
    }
    const observer = new ResizeObserver(measure)
    for (const element of [bar, fixed, ...elements, exchange]) if (element) observer.observe(element)
    measure()
    return () => observer.disconnect()
  }, [slotIds, hasExchange, responsive])
  if (adaptive) {
    const collapsed = new Set(slots.slice(fit.count))
    const items = commandGroups<ActionMenuEntry>([...menu?.items ?? []],
      !fit.exchange && adaptive.exchange ? adaptive.exchange.commands : [],
      adaptive.actions.filter(item => !item.control || collapsed.has(item)).map(item => item.command))
    if (items.length) menu = { ...menu, label: menu?.label ?? adaptive.label, items }
  }
  const slot = (key: string, control: ReactNode, hidden: boolean) => <div key={key} inert={hidden}
    className={'flex w-max shrink-0 items-center gap-1 empty:hidden ' + (hidden ? 'invisible absolute end-0' : '')}>
    {control}
  </div>
  const subtle = variant === 'subtle-pill'
  const sorting = useContext(SortingTabsContext)
  const strip = useRef<HTMLDivElement>(null)
  useImperativeHandle(ref, () => strip.current!, [])
  useLayoutEffect(() => {
    const list = strip.current
    const tab = list?.querySelector<HTMLElement>('[role=tab][aria-selected=true]')?.parentElement
    // An empty string selects All in the relation picker.
    if (reveal === undefined || !tab || !list) return
    // Reveal the tab without scrolling an ancestor card or page.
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
  // Keep the add menu visible when a side card narrows the scrolling strip.
  const narrowBar = subtle
    ? '@max-[28rem]:h-auto @max-[28rem]:flex-wrap @max-[28rem]:gap-y-0'
    : '@max-[18rem]:h-auto @max-[18rem]:flex-wrap @max-[18rem]:gap-y-0'
  const narrowTabs = [
    endActions && !adaptive && (subtle
      ? '@max-[28rem]:h-(--shell-tab-height) @max-[28rem]:flex-1 @max-[28rem]:min-w-[min(9rem,100%)]'
      : '@max-[18rem]:h-(--shell-tab-height) @max-[18rem]:flex-1 @max-[18rem]:min-w-[min(6rem,45cqw)]'),
    calendarRef && '@max-[62rem]:h-(--shell-tab-height) @max-[62rem]:flex-1 @max-[62rem]:max-w-max',
    tools && '@max-2xl:h-(--shell-tab-height) @max-2xl:flex-1',
  ].filter(Boolean).join(' ')
  const appearance = commandAppearance(dark)
  const addButton = add && <ButtonControl label={add.label} iconOnly leading={<IconPlus />} appearance={appearance}
    onClick={'onClick' in add ? add.onClick : undefined} disabled={add.disabled} className={commandSize} />
  const tabs = (
    <TabsList ref={strip} activateOnFocus aria-label={label}
      className={`relative isolate flex h-full min-w-0 max-w-full justify-start gap-(--shell-tab-gap) overflow-x-auto [scrollbar-width:none] text-inherit group-data-horizontal/tabs:h-full
        ${subtle ? 'w-auto bg-transparent p-0' : pillCapsule + ' ' + narrowTabs}`}>
      {/* During a drag dnd-kit positions the tab outside its layout slot. Let
          the tab carry its fill, then measure the indicator in its new slot. */}
      {!sorting && <Tabs.Indicator data-tab-pill="" className={`pointer-events-none absolute top-(--active-tab-top) left-0
        h-(--active-tab-height) w-(--active-tab-width) translate-x-(--active-tab-left) rounded-full ${fills[tone]}
        ${tabSlide}`} />}
      <TabTone value={tone}>{children}</TabTone>
    </TabsList>
  )
  return (
    <div ref={barRef} {...attributes} className={`flex min-w-0 max-w-full shrink-0 items-center gap-(--shell-tab-gap) text-sm text-(color:--shell-tab-text)
      @max-[36rem]:has-[[data-shell=search]]:flex-wrap @max-[36rem]:has-[[data-shell=search]]:h-auto
      @max-[36rem]:has-[[data-shell=search]]:gap-y-0 @max-[36rem]:has-[[data-shell=search]]:[&>:first-child]:h-(--shell-tab-height)
      ${endActions && !adaptive ? narrowBar : ''}
      ${calendarRef ? '@max-[62rem]:h-auto @max-[62rem]:flex-wrap @max-[62rem]:gap-y-0' : ''}
      ${tools ? '@max-2xl:h-auto @max-2xl:flex-wrap @max-2xl:gap-y-0' : ''}
      ${variant === 'pill' ? 'h-control-lg' : 'h-(--shell-tab-height) px-[min(var(--shell-tab-gutter),6cqw)]'}`}>
      {/* Commands are siblings of the capsule and stay visible when names scroll. */}
      {subtle ? (
        <div className={`flex h-full min-w-0 max-w-max items-center gap-1 ${narrowTabs}`}>
          <div className={`h-[calc(100%-6px)] min-w-0 ${tabCapsule}`}>{tabs}</div>
          {overflow && <ActionMenu {...overflow} placement={{ side: 'bottom', align: 'start' }} appearance={appearance}
            trigger={<ButtonControl label={overflow.label} appearance={appearance} iconOnly leading={<IconChevronDown />}
              className={commandSize} />} />}
          {menu && <ViewTabMenu menu={menu} dark={dark} />}
          {menuRef && <div className="contents" ref={menuRef} />}
          {add && addButton && ('items' in add
            ? <ActionMenu label={add.label} trigger={addButton} items={add.items} placement={{ side: 'bottom', align: 'start' }}
                appearance={appearance} />
            : <Hint hoverable={false} placement={{ side: 'bottom' }} content={add.label} trigger={addButton} />)}
        </div>
      ) : tabs}
      {calendarRef && <div ref={calendarRef} data-calendar-toolbar=""
        className="me-1 flex min-w-[35rem] flex-1 items-center @max-[62rem]:me-0 @max-[62rem]:order-last @max-[62rem]:min-w-0 @max-[62rem]:basis-full @max-[62rem]:pb-1" />}
      {/* Keep the primary action outside the scrolling tablist. Secondary
          commands can wrap below it when a card narrows the available pane. */}
      {tools && <div className="ms-auto flex shrink-0 flex-wrap items-center gap-1 @max-2xl:order-last @max-2xl:basis-full @max-2xl:justify-end @max-2xl:pb-1">
        {tools}
      </div>}
      {adaptive && <div ref={group} role="group" aria-label={adaptive.label}
        className="relative ms-auto flex shrink-0 items-center gap-1">
        {slots.map(({ command, control }, i) => slot(command.id, control, i >= fit.count))}
        {adaptive.exchange && slot('exchange', adaptive.exchange.control, !fit.exchange)}
        {slot('primary', endActions, false)}
      </div>}
      {endActions && !adaptive && <div className={`flex shrink-0 items-center gap-1 empty:hidden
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
