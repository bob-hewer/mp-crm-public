import { Tabs } from '@base-ui/react/tabs'
import { DragDropProvider, PointerSensor } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import {
  IconCalendarMonth, IconLayoutKanban, IconList, IconTable, IconUsers,
} from '@tabler/icons-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Hint } from '../Hint'
import { MoreButton } from '../MoreButton'
import { ViewTab, ViewTabList, viewTabIcon } from '../ViewTabs'
import type { ShellContext } from './ShellChrome'
import { ViewEditor } from './ShellForms'
import type { ObjectKey } from './search-data'
import { newView, type ShellView, type useShellViews } from './shell-views'

const icons = { table: IconTable, list: IconList, kanban: IconLayoutKanban, calendar: IconCalendarMonth }
type Editor = { initial: ShellView; mode: 'add' | 'copy' | 'edit' }

// Only the label starts a pointer drag. Base UI retains arrow navigation,
// while Shift + Arrow moves the focused tab without changing the selection.
const tabSensors = [PointerSensor.configure({
  preventActivation: event => !(event.target instanceof Element && event.target.closest('[role=tab]')),
})]

function SortableViewTab({ context, item, index, active, moveTab, edit }: {
  context: ShellContext
  item: ShellView
  index: number
  active: boolean
  moveTab: (id: string, index: number) => void
  edit: () => void
}) {
  const { t, viewer } = context
  const drag = useSortable({ id: item.id, index, transition: { duration: 150 } })
  const Icon = icons[item.kind]
  const name = item.name ?? t(item.kind)
  const shared = item.scope === 'shared' || item.recipients.length > 0
  return (
    <ViewTab ref={drag.ref} value={item.id} name={name} icon={Icon} active={active} dragging={drag.isDragSource}
      badge={shared && <IconUsers aria-hidden className="size-icon-xs" />}
      description={shared ? t(item.owner !== viewer ? 'otherView' : item.scope === 'shared' ? 'sharedView' : 'shareWith') : undefined}
      onKeyDownCapture={event => {
        if (!event.shiftKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
        const tab = event.currentTarget.querySelector<HTMLElement>('[role=tab]')
        if (!tab || event.target !== tab) return
        event.preventDefault()
        event.stopPropagation()
        // Refresh Base UI's roving focus index after the DOM order changes.
        tab.blur()
        moveTab(item.id, index + (event.key === 'ArrowLeft' ? -1 : 1))
        requestAnimationFrame(() => tab.focus())
      }}
      actions={<Hint hoverable={false} placement={{ side: 'bottom' }} content={t('viewSettings')} trigger={
        <MoreButton aria-label={t('viewSettings')} onClick={edit}
          iconClassName={`${viewTabIcon} absolute end-0 translate-x-[calc(50%_-_--spacing(0.75))]`}
          className="absolute end-0 h-full max-w-(--shell-tab-padding) opacity-0 pointer-events-none
            group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100
            motion-safe:transition-opacity pointer-coarse:pointer-events-auto pointer-coarse:opacity-100" />
      } />} />
  )
}

export function ShellViews({ context, object, views, children }: {
  context: ShellContext
  object: ObjectKey
  views: ReturnType<typeof useShellViews>
  children: ReactNode
}) {
  const { t, viewer } = context
  const { view, tabs, select, canEdit } = views
  const [editor, setEditor] = useState<Editor>()
  const strip = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = strip.current
    const tab = list?.querySelector<HTMLElement>('[role=tab][aria-selected=true]')?.parentElement
    if (!tab || !list) return
    // Keep the settings button reachable after resizing the sidebar or renaming a tab.
    const reveal = () => tab.scrollIntoView({
      block: 'nearest', inline: tab.offsetWidth > list.clientWidth ? 'end' : 'nearest',
    })
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(tab)
    observer.observe(list)
    return () => observer.disconnect()
  }, [view.id, context.locale])

  function add() {
    const initial = newView(object, viewer, 'table', crypto.randomUUID())
    setEditor({ mode: 'add', initial: { ...initial, name: '' } })
  }

  function edit() {
    if (canEdit) setEditor({ mode: 'edit', initial: view })
    else setEditor({ mode: 'copy', initial: {
      ...view, id: crypto.randomUUID(), owner: viewer, scope: 'personal', recipients: [],
      name: (view.name ?? t(view.kind)) + ' · ' + t('privateCopy'),
    } })
  }

  return (
    <Tabs.Root value={view.id} onValueChange={id => { if (typeof id === 'string') select(id) }}
      className="flex min-h-0 flex-1 flex-col">
      <DragDropProvider sensors={tabSensors} onDragEnd={({ canceled, operation: { source } }) => {
        if (canceled || !isSortable(source)) return
        // dnd-kit calls onDragEnd in a transition. Commit the order before
        // a click on the moved tabs can persist the previous order again.
        flushSync(() => views.moveTab(String(source.id), source.index))
      }}>
        <ViewTabList ref={strip} data-shell="views" label={t('views')} add={{ label: t('addView'), onClick: add }}>
          {tabs.map((item, index) => (
            <SortableViewTab key={item.id} context={context} item={item} index={index} active={item.id === view.id}
              moveTab={views.moveTab} edit={edit} />
          ))}
        </ViewTabList>
      </DragDropProvider>
      {tabs.map(tab => (
        <Tabs.Panel key={tab.id} value={tab.id} className="flex min-h-0 flex-1 flex-col outline-none">
          {tab.id === view.id && children}
        </Tabs.Panel>
      ))}
      {editor && (
        <ViewEditor {...editor} context={context} object={object} onClose={() => setEditor(undefined)}
          onSave={next => { views.save(next); setEditor(undefined) }}
          onRemove={editor.mode === 'edit' && views.remove ? () => { views.remove?.(); setEditor(undefined) } : undefined} />
      )}
    </Tabs.Root>
  )
}
