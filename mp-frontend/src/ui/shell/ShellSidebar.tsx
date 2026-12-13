import { Button } from '@base-ui/react/button'
import { Checkbox } from '@base-ui/react/checkbox'
import {
  IconBriefcase2, IconBuilding, IconCalendarEvent, IconCheck, IconFolderOpen, IconHeadphones, IconLayoutSidebarLeftCollapse,
  IconMenu2, IconUser, IconUsers, IconUsersGroup,
} from '@tabler/icons-react'
import { useId, useState, type ComponentProps, type KeyboardEvent } from 'react'
import { Resizable } from 'react-resizable'
import { Hint } from '../Hint'
import { CheckboxControl } from '../ValueControls'
import { colorTransition } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { ShellSearch } from './ShellSearch'
import { lists, objects, sectionOf, type CalendarSource, type ShellLabels } from './shell-labels'
import { menuBounds, type ShellSettingsValue } from './shell-theme'
import type { ObjectKey } from './search-data'

const icons = {
  deals: IconBriefcase2, contacts: IconUsers, companies: IconBuilding, projects: IconFolderOpen,
  personal: IconUser, team: IconUsersGroup, production: IconHeadphones, externalCalendar: IconCalendarEvent,
}
const sourceGroups = [
  { title: 'lists', items: lists }, { title: 'objects', items: objects },
  { title: 'external', items: ['externalCalendar'] },
] as const

type Props = Omit<ComponentProps<typeof ShellSearch>, 'compact' | 'objectLabel'> & {
  t: ShellLabels
  current: ObjectKey
  showObject: (key: ObjectKey) => void
  enabled: readonly CalendarSource[]
  toggleSource: (source: CalendarSource) => void
  sizes: ShellSettingsValue['sizes']
  collapsed: boolean
  setCollapsed: (collapsed: boolean) => void
  setWidth: (width: number) => void
}

export function ShellSidebar({
  t, current, showObject, enabled, toggleSource, sizes, collapsed, setCollapsed, setWidth, ...search
}: Props) {
  const menuId = useId()
  const section = sectionOf(current)
  const [drag, setDrag] = useState<number>()
  // A drag previews the compact rail without overwriting the width restored by the burger.
  const threshold = (menuBounds.min + sizes.compact) / 2
  const compact = drag === undefined ? collapsed : drag < threshold
  const width = compact ? sizes.compact : Math.max(menuBounds.min, drag ?? sizes.menu)
  const toggleLabel = t(compact ? 'expand' : 'collapse')
  const ToggleIcon = compact ? IconMenu2 : IconLayoutSidebarLeftCollapse
  const [brand] = t('brand').split(' ')
  const groupTitle = 'mb-2 truncate px-2 text-xs font-semibold text-muted'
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
        className={`absolute inset-y-0 -end-1 z-10 grid w-2 cursor-col-resize touch-none place-items-center
          after:h-full after:w-0.5 hover:after:bg-accent focus-visible:after:bg-accent ${drag !== undefined ? 'after:bg-accent' : ''}`} />}>
      <aside data-shell="menu" id={menuId} aria-label={t('sidebar')}
        style={drag === undefined ? undefined : { width }}
        className={`relative z-10 flex h-full max-w-[calc(100dvw-var(--shell-rail))] shrink-0 flex-col bg-(--shell-menu-bg) text-(color:--shell-menu-text)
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
        <div className={`flex shrink-0 justify-center ${compact ? '' : 'px-3'}`}>
          <ShellSearch {...search} current={current} compact={compact} objectLabel={t} />
        </div>
        <nav className={`mt-5 min-h-0 flex-1 overflow-y-auto pb-5 ${compact ? 'px-1' : 'px-3'}`} aria-label={t('sidebar')}>
          {section === 'calendar' ? sourceGroups.map(({ title, items }) => (
            <div key={title} role="group" aria-label={t(title)} className="mb-5 last:mb-0">
              {!compact && <h2 className={groupTitle}>{t(title)}</h2>}
              <div className={itemGroup}>
                {items.map(source => {
                  const Icon = icons[source]
                  const check = { checked: enabled.includes(source), onCheckedChange: () => toggleSource(source) }
                  // The expanded wrapper and compact checkbox have different trigger nodes.
                  return <Hint key={compact ? 'icon-' + source : source} content={t(source)} onlyOverflow={!compact} placement={{ side: 'right' }}
                    trigger={compact ? (
                      <Checkbox.Root nativeButton render={<button type="button" />} aria-label={t(source)} {...check}
                        className={`relative flex cursor-pointer items-center rounded-md hover:bg-(--shell-menu-hover)
                          data-checked:bg-(--shell-menu-active) data-checked:text-(color:--shell-menu-selected) ${itemSize} ${colorTransition}`}>
                        <Icon aria-hidden stroke={1.75} className={menuIcon} />
                        <Checkbox.Indicator className="absolute end-0 bottom-0 rounded-full bg-(--shell-menu-active)">
                          <IconCheck aria-hidden className="size-3" stroke={3} />
                        </Checkbox.Indicator>
                      </Checkbox.Root>
                    ) : (
                      <div className={`flex items-center rounded-md hover:bg-(--shell-menu-hover) ${itemSize}`}>
                        <CheckboxControl appearance={{ ...defaultAppearance, variant: 'none', dark: search.dark }}
                          label={t(source)} {...check}>
                          <span className="truncate text-(color:--shell-menu-text)">{t(source)}</span>
                        </CheckboxControl>
                      </div>
                    )} />
                })}
              </div>
            </div>
          )) : <>
            {!compact && <h2 className={groupTitle}>{t(section === 'crm' ? 'objects' : 'lists')}</h2>}
            <div className={itemGroup}>
              {(section === 'crm' ? objects : lists).map(key => {
                const Icon = icons[key]
                return (
                  <Hint key={key} content={t(key)} onlyOverflow={!compact} placement={{ side: 'right' }} trigger={
                    <Button aria-label={t(key)} aria-current={current === key ? 'page' : undefined}
                      className={`flex shrink-0 cursor-pointer items-center rounded-md text-base ${colorTransition} ${itemSize} ${key === current
                        ? 'bg-(--shell-menu-active) font-semibold text-(color:--shell-menu-selected)' : 'hover:bg-(--shell-menu-hover)'}`}
                      onClick={() => showObject(key)}>
                      <Icon aria-hidden stroke={1.75} className={menuIcon} />
                      {!compact && <span className="truncate">{t(key)}</span>}
                    </Button>
                  } />
                )
              })}
            </div>
          </>}
        </nav>
      </aside>
    </Resizable>
  )
}
