import { Button } from '@base-ui/react/button'
import { Tabs } from '@base-ui/react/tabs'
import { DragDropProvider, PointerSensor } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import {
  IconCalendarMonth, IconLayoutKanban, IconList, IconPlus, IconTable, IconUsers,
} from '@tabler/icons-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Hint } from '../Hint'
import { MoreButton } from '../MoreButton'
import { colorTransition } from '../button-preview'
import type { ShellContext } from './ShellChrome'
import { ViewEditor } from './ShellForms'
import type { ObjectKey } from './search-data'
import { newView, type ShellView, type useShellViews } from './shell-views'

const icons = { table: IconTable, list: IconList, kanban: IconLayoutKanban, calendar: IconCalendarMonth }
type Editor = { initial: ShellView; mode: 'add' | 'copy' | 'edit' }
const underline = 'relative h-full shrink-0 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-(--shell-tab-line) motion-safe:after:transition-colors'
const hover = 'hover:text-content hover:after:bg-(--shell-tab-hover)'
const icon = 'size-(--shell-tab-icon) shrink-0'

// Only the label starts a pointer drag. Base UI retains arrow navigation,
// while Shift + Arrow moves the focused tab without changing the selection.
const tabSensors = [PointerSensor.configure({
  preventActivation: event => !(event.target instanceof Element && event.target.closest('[role=tab]')),
})]

function ViewTab({ context, item, index, active, moveTab, edit }: {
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
    <div ref={drag.ref} role="presentation" tabIndex={-1}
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
      className={`group/tab flex ${drag.isDragSource ? 'bg-(--shell-tab-bg) shadow-sm' : ''} scroll-me-px items-center font-medium ${underline} ${colorTransition}
        ${active ? 'text-(color:--shell-tab-selected) after:bg-(--shell-tab-active)' : hover}`}>
      <Hint onlyOverflow hoverable={false} placement={{ side: 'bottom' }} content={name} trigger={
        <Tabs.Tab value={item.id} aria-label={name} aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight"
          onFocus={event => {
            // A pointer press may become a drag. Wait for the click to select.
            if (!event.currentTarget.matches(':focus-visible')) event.preventBaseUIHandler()
          }}
          aria-description={shared ? t(item.owner !== viewer ? 'otherView' : item.scope === 'shared' ? 'sharedView' : 'shareWith') : undefined}
          className="flex h-full cursor-pointer active:cursor-grabbing items-center gap-1.5 px-(--shell-tab-padding)
            focus-visible:inset-ring focus-visible:inset-ring-current">
          <Icon aria-hidden stroke={1.75} className={icon} />
          <span className="max-w-[min(13rem,round(down,35cqw,1px))] truncate">{name}</span>
          {shared && <IconUsers aria-hidden className="size-icon-xs" />}
        </Tabs.Tab>
      } />
      {active && !drag.isDragSource && <Hint hoverable={false} placement={{ side: 'bottom' }} content={t('viewSettings')} trigger={
        <MoreButton aria-label={t('viewSettings')} onClick={edit}
          iconClassName={`${icon} absolute end-0 translate-x-[calc(50%_-_--spacing(0.75))]`}
          className="absolute end-0 h-full max-w-(--shell-tab-padding) opacity-0 pointer-events-none
            group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100
            motion-safe:transition-opacity pointer-coarse:pointer-events-auto pointer-coarse:opacity-100" />
      } />}
    </div>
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
      <div data-shell="views" className="flex h-(--shell-tab-height) shrink-0 items-center gap-(--shell-tab-gap)
        border-b border-divider bg-(--shell-tab-bg) px-[min(var(--shell-tab-gutter),6cqw)] text-sm text-(color:--shell-tab-text)">
        <DragDropProvider sensors={tabSensors} onDragEnd={({ canceled, operation: { source } }) => {
          if (!canceled && isSortable(source)) views.moveTab(String(source.id), source.index)
        }}>
          <Tabs.List ref={strip} activateOnFocus aria-label={t('views')}
            className="flex h-full min-w-0 items-center gap-(--shell-tab-gap) overflow-x-auto">
            {tabs.map((item, index) => (
              <ViewTab key={item.id} context={context} item={item} index={index} active={item.id === view.id}
                moveTab={views.moveTab} edit={edit} />
            ))}
          </Tabs.List>
        </DragDropProvider>
        <Hint hoverable={false} placement={{ side: 'bottom' }} content={t('addView')} trigger={
          <Button aria-label={t('addView')} onClick={add}
            className={`grid cursor-pointer place-items-center ${underline} ${hover} ${colorTransition} w-[min(calc(var(--shell-tab-height)-0.5rem),2.5rem)]`}>
            <IconPlus aria-hidden className={icon} />
          </Button>
        } />
      </div>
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
