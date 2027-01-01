import { IconPencil, IconPlus } from '@tabler/icons-react'
import { useCallback, useRef, useState } from 'react'
import { InputControl } from '../ActionControls'
import { ActionSubmenu, commandGroups, type ActionMenuEntry, type Command } from '../ActionMenu'
import type { InterfaceLocale } from '../InterfaceSettings'
import { SortableViewTab, SortableViewTabs, viewTabLayout } from '../SortableViewTab'
import { ViewTab, ViewTabList } from '../ViewTabs'
import { defaultAppearance } from '../control-appearance'
import { useLabels } from '../primitive-preview'
import { frameLabels } from './card-frame-labels'
import type { CardLayout } from './card-layout'

export type CardTabMenu = {
  add?: Command[]
  rename?: (name: string) => void
  commands?: Command[]
}

export type CardTab = {
  id: string
  name: string
  // Null reserves a digit while loading. An unavailable count has no badge.
  count?: number | string | null
}

export type CardTabControls = {
  dark: boolean
  locale: InterfaceLocale
  label: string
  active: string
  select: (id: string) => void
  tabMenu?: CardTabMenu
  reorderTabs?: (ids: string[]) => void
}

export function CardTabs({ dark, locale, label, active, tabs, select, reveal, tone, tabMenu, reorderTabs }: CardTabControls & {
  reveal: () => void
  tabs: CardTab[]
  tone: CardLayout['tabTone']
}) {
  const t = frameLabels[locale]
  const primitive = useLabels(locale)
  const offset = useRef(0)
  // Mounting the sort provider replaces the tab list. Keep the viewport of
  // an overflowing strip, including partially visible neighbouring tabs.
  const keepScroll = useCallback((list: HTMLDivElement | null) => {
    if (!list) return
    list.scrollLeft = offset.current
    return () => { offset.current = list.scrollLeft }
  }, [])
  const editor = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<{ id: string; name: string }>()
  const selected = tabs.find(tab => tab.id === active)
  const { visible, moveTab, overflow } = viewTabLayout({
    active, select: id => { select(id); reveal() }, reorder: reorderTabs, overflowLabel: t('otherTabs'),
    items: tabs.map(({ id, name, count }) => ({
      value: id, name, description: count == null ? undefined : String(count),
      badge: count === undefined ? undefined : <span aria-hidden className="min-w-[1ch] tabular-nums">{count}</span>,
    })),
  })
  const items = commandGroups<ActionMenuEntry>(
    tabMenu?.add?.length ? [{ id: 'add', content: <ActionSubmenu label={primitive('add')} dark={dark}
      icon={<IconPlus />} items={tabMenu.add} /> }] : [],
    [
      ...tabMenu?.rename && selected ? [{ id: 'rename', label: t('renameTab'), icon: <IconPencil />,
        onClick: () => setDraft({ id: active, name: selected.name }) }] : [],
      ...tabMenu?.commands ?? [],
    ],
  )
  function finish() {
    const name = draft?.name.trim()
    if (name && name !== selected?.name && draft?.id === active) tabMenu?.rename?.(name)
    setDraft(undefined)
  }
  const editing = draft?.id === active && tabMenu?.rename && <div className="absolute inset-0 z-10 rounded-full bg-surface">
    <InputControl ref={editor} label={t('tabName')} appearance={{ ...defaultAppearance, dark, radius: 'rounded-full', size: 'sm', fontSize: 'sm' }}
      value={draft.name} onValueChange={name => setDraft({ id: active, name })}
      onFocus={event => event.currentTarget.select()} onBlur={finish}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing || !['Enter', 'Escape'].includes(event.key)) return
        event.preventDefault()
        if (event.key === 'Enter') finish()
        else setDraft(undefined)
      }} />
  </div>
  const headers = <ViewTabList ref={keepScroll} label={label} variant="subtle-pill" tone={tone} dark={dark}
    menu={items.length ? { label: t('tabOptions'), items, finalFocus: () => editor.current ?? true } : undefined}
    reveal={active} overflow={overflow}>
    {visible.map((tab, index) => reorderTabs
      ? <SortableViewTab key={tab.value} {...tab} onClick={reveal} active={active === tab.value} actions={editing}
          index={index} moveTab={moveTab} />
      : <ViewTab key={tab.value} {...tab} onClick={reveal} active={active === tab.value} actions={editing} />)}
  </ViewTabList>
  return <div className="min-w-0 [--shell-tab-gutter:0px] [--shell-tab-bg:var(--color-page)]">
    {reorderTabs ? <SortableViewTabs moveTab={moveTab}>{headers}</SortableViewTabs> : headers}
  </div>
}
