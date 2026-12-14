import { Button } from '@base-ui/react/button'
import { Tabs } from '@base-ui/react/tabs'
import { IconPlus, type Icon } from '@tabler/icons-react'
import type { KeyboardEventHandler, ReactNode, Ref } from 'react'
import { Hint } from './Hint'
import { colorTransition } from './button-preview'

const underline = 'relative h-full shrink-0 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-(--shell-tab-line) motion-safe:after:transition-colors'
const hover = 'hover:text-content hover:after:bg-(--shell-tab-hover)'
export const viewTabIcon = 'size-(--shell-tab-icon) shrink-0'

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
  return (
    <div ref={ref} role="presentation" tabIndex={sortable ? -1 : undefined} onKeyDownCapture={onKeyDownCapture}
      className={`group/tab flex ${dragging ? 'bg-(--shell-tab-bg) shadow-sm' : ''} scroll-me-px items-center font-medium ${underline} ${colorTransition}
        ${active ? 'text-(color:--shell-tab-selected) after:bg-(--shell-tab-active)' : hover}`}>
      <Hint onlyOverflow hoverable={false} placement={{ side: 'bottom' }} content={name} trigger={
        <Tabs.Tab value={value} aria-label={name} aria-description={description}
          aria-keyshortcuts={sortable ? 'Shift+ArrowLeft Shift+ArrowRight' : undefined}
          onFocus={event => {
            // A pointer press may become a drag. Wait for the click to select.
            if (sortable && !event.currentTarget.matches(':focus-visible')) event.preventBaseUIHandler()
          }}
          className={`flex h-full cursor-pointer ${sortable ? 'active:cursor-grabbing' : ''} items-center gap-1.5 px-(--shell-tab-padding)
            focus-visible:inset-ring focus-visible:inset-ring-current`}>
          {Leading && <Leading aria-hidden stroke={1.75} className={viewTabIcon} />}
          <span className="max-w-[min(13rem,round(down,35cqw,1px))] truncate">{name}</span>
          {badge}
        </Tabs.Tab>
      } />
      {active && !dragging && actions}
    </div>
  )
}

export function ViewTabList({ ref, label, add, children, ...attributes }: {
  ref?: Ref<HTMLDivElement>
  label: string
  add?: { label: string; onClick: () => void }
  children: ReactNode
}) {
  return (
    <div {...attributes} className="flex h-(--shell-tab-height) shrink-0 items-center gap-(--shell-tab-gap)
      border-b border-divider bg-(--shell-tab-bg) px-[min(var(--shell-tab-gutter),6cqw)] text-sm text-(color:--shell-tab-text)">
      <Tabs.List ref={ref} activateOnFocus aria-label={label}
        className="flex h-full min-w-0 items-center gap-(--shell-tab-gap) overflow-x-auto">
        {children}
      </Tabs.List>
      {add && <Hint hoverable={false} placement={{ side: 'bottom' }} content={add.label} trigger={
        <Button aria-label={add.label} onClick={add.onClick}
          className={`grid cursor-pointer place-items-center ${underline} ${hover} ${colorTransition} w-[min(calc(var(--shell-tab-height)-0.5rem),2.5rem)]`}>
          <IconPlus aria-hidden className={viewTabIcon} />
        </Button>
      } />}
    </div>
  )
}
