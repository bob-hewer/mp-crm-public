import { Tabs } from '@base-ui/react/tabs'
import {
  IconCalendarMonth, IconCopy, IconLayoutKanban, IconList, IconPencil, IconPlus, IconSettings, IconTable, IconTrash,
} from '@tabler/icons-react'
import { useState, type ReactNode } from 'react'
import { ActionMenu, ActionSubmenu, commandGroups, type ActionMenuEntry } from '../ActionMenu'
import { defaultAppearance } from '../control-appearance'
import { MoreButton } from '../MoreButton'
import { useLabels as usePrimitiveLabels } from '../primitive-preview'
import { CalendarToolbarContext, nextViewName, ViewTabList, viewTabButton } from '../ViewTabs'
import { SortableViewTab, SortableViewTabs } from '../SortableViewTab'
import type { ShellContext } from './ShellChrome'
import { RemoveView, ViewEditor } from './ShellForms'
import { sectionOf } from './shell-labels'
import type { ObjectKey } from './search-data'
import { availableKinds, newView, type ShellView, type useShellViews } from './shell-views'

const icons = { table: IconTable, list: IconList, kanban: IconLayoutKanban, calendar: IconCalendarMonth }
type Editor = { initial: ShellView; mode: 'rename' | 'copy' | 'edit' } | { mode: 'remove' }

function ShellTab({ context, item, index, active, moveTab, actions }: {
  context: ShellContext
  item: ShellView
  index: number
  active: boolean
  moveTab: (id: string, index: number) => void
  actions: ReactNode
}) {
  const { t, viewer } = context
  const Icon = icons[item.kind]
  const name = item.name ?? t(item.kind)
  const shared = item.scope === 'shared' || item.recipients.length > 0
  return (
    <SortableViewTab index={index} moveTab={moveTab} value={item.id} name={name} icon={Icon} active={active}
      description={shared ? t(item.owner !== viewer ? 'otherView' : item.scope === 'shared' ? 'sharedView' : 'shareWith') : undefined}
      actions={actions} />
  )
}

export function ShellViews({ context, object, views, createAction, children }: {
  context: ShellContext
  object: ObjectKey
  views: ReturnType<typeof useShellViews>
  createAction?: ReactNode
  children: ReactNode
}) {
  const { t, viewer, dark } = context
  const primitive = usePrimitiveLabels(context.locale)
  const crm = sectionOf(object) === 'crm'
  const { view, tabs, select, canEdit, remove } = views
  const [editor, setEditor] = useState<Editor>()
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const calendar = view.kind === 'calendar'

  const items = availableKinds(object).map(kind => {
    const Icon = icons[kind]
    const label = t(kind)
    return { id: kind, label, icon: <Icon />, onClick: () => {
      const name = nextViewName(label, tabs.map(tab => tab.name ?? t(tab.kind)))
      views.save({ ...newView(object, viewer, kind, crypto.randomUUID()), name })
    } }
  })
  const commands = canEdit ? commandGroups([
    { id: 'rename', label: t('renameView'), icon: <IconPencil />, onClick: () => setEditor({ mode: 'rename', initial: view }) },
    { id: 'edit', label: t('viewSettings'), icon: <IconSettings />, onClick: () => setEditor({ mode: 'edit', initial: view }) },
  ], remove ? [
    { id: 'remove', label: t('removeView'), icon: <IconTrash />, onClick: () => setEditor({ mode: 'remove' }) },
  ] : []) : [{
    id: 'copy', label: t('saveCopy'), icon: <IconCopy />, onClick: () => setEditor({ mode: 'copy', initial: {
      ...view, id: crypto.randomUUID(), owner: viewer, scope: 'personal', recipients: [],
      name: (view.name ?? t(view.kind)) + ' · ' + t('privateCopy'),
    } })
  }]
  const menu = crm ? {
    label: t('viewSettings'),
    items: commandGroups<ActionMenuEntry>([{
      id: 'add', content: <ActionSubmenu label={primitive('add')} icon={<IconPlus />} dark={dark} items={items} />,
    }], commands),
  } : undefined
  const actions = !crm && <ActionMenu label={t('viewSettings')} items={commands}
    appearance={{ ...defaultAppearance, variant: 'ghost', dark, size: 'sm' }}
    trigger={<MoreButton {...viewTabButton} aria-label={t('viewSettings')} />} />
  const close = () => setEditor(undefined)

  return (
    <Tabs.Root value={view.id} onValueChange={id => { if (typeof id === 'string') select(id) }}
      className="@container flex min-h-0 min-w-0 flex-1 flex-col">
      <SortableViewTabs moveTab={views.moveTab}>
        <ViewTabList reveal={view.id} data-shell="views" label={t('views')} endActions={createAction}
          variant={crm ? 'subtle-pill' : 'underline'} calendarRef={calendar ? setToolbar : undefined} dark={dark}
          menu={menu} add={crm ? undefined : { label: t('addView'), items }}>
          {tabs.map((item, index) => (
            <ShellTab key={item.id} context={context} item={item} index={index} active={item.id === view.id}
              moveTab={views.moveTab} actions={actions} />
          ))}
        </ViewTabList>
      </SortableViewTabs>
      {tabs.map(tab => (
        <Tabs.Panel key={tab.id} value={tab.id} className="flex min-h-0 flex-1 flex-col outline-none">
          {tab.id === view.id && <CalendarToolbarContext value={calendar ? toolbar : undefined}>{children}</CalendarToolbarContext>}
        </Tabs.Panel>
      ))}
      {editor && (editor.mode === 'remove'
        ? remove && <RemoveView context={context} name={view.name ?? t(view.kind)} onClose={close} onRemove={() => { remove(); close() }} />
        : <ViewEditor {...editor} context={context} object={object} onClose={close} canPublish={views.canPublish}
            onSave={next => {
              if (editor.mode === 'rename') views.rename(next.name)
              else views.save(next)
              close()
            }} />)}
    </Tabs.Root>
  )
}
