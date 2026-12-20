import { Tabs } from '@base-ui/react/tabs'
import { createContext, useState, type ComponentProps, type ReactNode } from 'react'
import type { LiveQuery } from '../record-live'
import type { Preset } from './filter-model'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import type { SettingsTab } from './settings-navigation'

type Props = {
  section?: { label: string; tabs: SettingsTab[] }
  current?: string
  directory?: boolean
  dark: boolean
  go: (path: string) => void
  children: ReactNode
} & Pick<ComponentProps<typeof ViewTabList>, 'menu' | 'tools' | 'endActions'>

// Keep the route tabs mounted across object loads. The active table owns
// its commands and places them here for the lifetime of that table only.
type DirectoryQuery = {
  revision: string
  filters: { filter?: object; quick?: Preset[] }
  tags: Record<string, Preset[]>
  sort?: { key: string; order?: LiveQuery['sort'] }
}
export const DirectoryToolbar = createContext<{
  menu: HTMLDivElement | null
  actions: HTMLDivElement | null
  queries: Map<string, DirectoryQuery>
} | null>(null)

// The route selects the panel. A tab can open another object or a completely
// different administration screen without creating a saved record view.
export function SettingsTabs({ section, current, dark, go, children, directory, endActions, ...controls }: Props) {
  const [menu, setMenu] = useState<HTMLDivElement | null>(null)
  const [actions, setActions] = useState<HTMLDivElement | null>(null)
  const [queries] = useState(() => new Map<string, DirectoryQuery>())
  if (!section || !current) return children
  return <Tabs.Root value={current} className={`flex min-h-0 min-w-0 flex-1 flex-col ${directory ? '@container' : ''}`} onValueChange={(id, { event }) => {
    // A route transition can outlast the pointer press. Keep focus activation
    // for keyboard users and let the ensuing click push a single history entry.
    if (event instanceof FocusEvent && event.target instanceof HTMLElement && !event.target.matches(':focus-visible')) return
    const target = section.tabs.find(tab => tab.id === id)
    if (target) go(target.path)
  }}>
    <ViewTabList label={section.label} dark={dark} variant="subtle-pill" reveal={current} {...controls}
      menuRef={directory ? setMenu : undefined} endActions={directory ? <>
        <div className="contents" ref={setActions} />
        {endActions}
      </> : endActions}>
      {section.tabs.map(tab => <ViewTab key={tab.id} value={tab.id} name={tab.label} active={current === tab.id} />)}
    </ViewTabList>
    <Tabs.Panel className="flex min-h-0 min-w-0 flex-1 flex-col" value={current}>
      {directory ? <DirectoryToolbar value={{ menu, actions, queries }}>{children}</DirectoryToolbar> : children}
    </Tabs.Panel>
  </Tabs.Root>
}
