import { Tabs } from '@base-ui/react/tabs'
import {
  IconCalendarMonth, IconLayoutKanban, IconList, IconTable, IconUsers,
} from '@tabler/icons-react'
import { useState, type ReactNode } from 'react'
import { Hint } from '../Hint'
import { MoreButton } from '../MoreButton'
import { ViewTabList, viewTabButton } from '../ViewTabs'
import { SortableViewTab, SortableViewTabs } from '../SortableViewTab'
import type { ShellContext } from './ShellChrome'
import { ViewEditor } from './ShellForms'
import type { ObjectKey } from './search-data'
import { newView, type ShellView, type useShellViews } from './shell-views'

const icons = { table: IconTable, list: IconList, kanban: IconLayoutKanban, calendar: IconCalendarMonth }
type Editor = { initial: ShellView; mode: 'add' | 'copy' | 'edit' }

function ShellTab({ context, item, index, active, moveTab, edit }: {
  context: ShellContext
  item: ShellView
  index: number
  active: boolean
  moveTab: (id: string, index: number) => void
  edit: () => void
}) {
  const { t, viewer } = context
  const Icon = icons[item.kind]
  const name = item.name ?? t(item.kind)
  const shared = item.scope === 'shared' || item.recipients.length > 0
  return (
    <SortableViewTab index={index} moveTab={moveTab} value={item.id} name={name} icon={Icon} active={active}
      badge={shared && <IconUsers aria-hidden className="size-icon-xs" />}
      description={shared ? t(item.owner !== viewer ? 'otherView' : item.scope === 'shared' ? 'sharedView' : 'shareWith') : undefined}
      actions={<Hint hoverable={false} placement={{ side: 'bottom' }} content={t('viewSettings')} trigger={
        <MoreButton {...viewTabButton} aria-label={t('viewSettings')} onClick={edit} />
      } />} />
  )
}

export function ShellViews({ context, object, views, createAction, children }: {
  context: ShellContext
  object: ObjectKey
  views: ReturnType<typeof useShellViews>
  createAction?: ReactNode
  children: ReactNode
}) {
  const { t, viewer } = context
  const { view, tabs, select, canEdit } = views
  const [editor, setEditor] = useState<Editor>()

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
      className="@container flex min-h-0 min-w-0 flex-1 flex-col">
      <SortableViewTabs moveTab={views.moveTab}>
        <ViewTabList reveal={view.id} data-shell="views" label={t('views')} endActions={createAction}
          add={{ label: t('addView'), onClick: add }}>
          {tabs.map((item, index) => (
            <ShellTab key={item.id} context={context} item={item} index={index} active={item.id === view.id}
              moveTab={views.moveTab} edit={edit} />
          ))}
        </ViewTabList>
      </SortableViewTabs>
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
