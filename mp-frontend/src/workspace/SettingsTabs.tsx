import { Tabs } from '@base-ui/react/tabs'
import type { ComponentProps, ReactNode } from 'react'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import type { SettingsTab } from './settings-navigation'

type Props = {
  section?: { label: string; tabs: SettingsTab[] }
  current?: string
  dark: boolean
  go: (path: string) => void
  children: ReactNode
} & Pick<ComponentProps<typeof ViewTabList>, 'menu' | 'tools' | 'endActions'>

// The route selects the panel. A tab can open another object or a completely
// different administration screen without creating a saved record view.
export function SettingsTabs({ section, current, dark, go, children, ...controls }: Props) {
  if (!section || !current) return children
  return <Tabs.Root value={current} className="flex min-h-0 min-w-0 flex-1 flex-col" onValueChange={(id, { event }) => {
    // A route transition can outlast the pointer press. Keep focus activation
    // for keyboard users and let the ensuing click push a single history entry.
    if (event instanceof FocusEvent && event.target instanceof HTMLElement && !event.target.matches(':focus-visible')) return
    const target = section.tabs.find(tab => tab.id === id)
    if (target) go(target.path)
  }}>
    <ViewTabList label={section.label} dark={dark} variant="subtle-pill" reveal={current} {...controls}>
      {section.tabs.map(tab => <ViewTab key={tab.id} value={tab.id} name={tab.label} active={current === tab.id} />)}
    </ViewTabList>
    <Tabs.Panel className="flex min-h-0 min-w-0 flex-1 flex-col" value={current}>{children}</Tabs.Panel>
  </Tabs.Root>
}
