import { Tabs } from '@base-ui/react/tabs'
import {
  IconCalendarMonth, IconCopy, IconLayoutKanban, IconList, IconPencil, IconPlus, IconSettings, IconTable, IconTrash,
} from '@tabler/icons-react'
import { useState, type ReactNode } from 'react'
import { ActionMenu, ActionSubmenu, commandGroups, type ActionMenuEntry } from '../ActionMenu'
import { defaultAppearance } from '../control-appearance'
import { MoreButton } from '../MoreButton'
import { useLabels as usePrimitiveLabels } from '../primitive-preview'
import { CalendarToolbarContext, nextViewName, useViewRename, ViewTabList, viewTabButton } from '../ViewTabs'
import { SortableViewTab, SortableViewTabs, viewTabLayout } from '../SortableViewTab'
import type { ShellContext } from './ShellChrome'
import { RemoveView, ViewEditor } from './ShellForms'
import { sectionOf } from './shell-labels'
import type { ObjectKey } from './search-data'
import { availableKinds, newView, type ShellView, type useShellViews } from './shell-views'

const icons = { table: IconTable, list: IconList, kanban: IconLayoutKanban, calendar: IconCalendarMonth }
type Editor = { initial: ShellView; mode: 'copy' | 'edit' } | { mode: 'remove' }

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
  const rename = useViewRename(view.id, t, canEdit ? views.rename : undefined)
  const [editor, setEditor] = useState<Editor>()
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const calendar = view.kind === 'calendar'
  const { visible, moveTab, overflow } = viewTabLayout({
    active: view.id, select, reorder: views.reorderTabs, overflowLabel: crm ? t('otherViews') : undefined,
    items: tabs.map(item => {
      const shared = item.scope === 'shared' || item.recipients.length > 0
      return {
        value: item.id, name: item.name ?? t(item.kind), icon: icons[item.kind],
        description: shared ? t(item.owner !== viewer ? 'otherView' : item.scope === 'shared' ? 'sharedView' : 'shareWith') : undefined,
      }
    }),
  })

  const items = availableKinds(object).map(kind => {
    const Icon = icons[kind]
    const label = t(kind)
    return { id: kind, label, icon: <Icon />, onClick: () => {
      const name = nextViewName(label, tabs.map(tab => tab.name ?? t(tab.kind)))
      views.save({ ...newView(object, viewer, kind, crypto.randomUUID()), name })
    } }
  })
  const commands = canEdit ? commandGroups([
    { id: 'rename', label: t('renameView'), icon: <IconPencil />, onClick: () => rename.start(view.name ?? t(view.kind)) },
    { id: 'edit', label: t('viewSettings'), icon: <IconSettings />, onClick: () => setEditor({ mode: 'edit', initial: view }) },
  ], remove ? [
    { id: 'remove', label: t('removeView'), tone: 'danger', icon: <IconTrash />, onClick: () => setEditor({ mode: 'remove' }) },
  ] : []) : [{
    id: 'copy', label: t('saveCopy'), icon: <IconCopy />, onClick: () => setEditor({ mode: 'copy', initial: {
      ...view, id: crypto.randomUUID(), owner: viewer, scope: 'personal', recipients: [],
      name: (view.name ?? t(view.kind)) + ' · ' + t('privateCopy'),
    } })
  }]
  const menu = crm ? {
    label: t('viewSettings'),
    finalFocus: rename.finalFocus,
    items: commandGroups<ActionMenuEntry>([{
      id: 'add', content: <ActionSubmenu label={primitive('add')} icon={<IconPlus />} dark={dark} items={items} />,
    }], commands),
  } : undefined
  const actions = !crm && <ActionMenu label={t('viewSettings')} items={commands} finalFocus={rename.finalFocus}
    appearance={{ ...defaultAppearance, variant: 'ghost', dark, size: 'sm' }}
    trigger={<MoreButton {...viewTabButton} aria-label={t('viewSettings')} />} />
  const close = () => setEditor(undefined)

  return (
    <Tabs.Root value={view.id} onValueChange={id => { if (typeof id === 'string') select(id) }}
      className="@container flex min-h-0 min-w-0 flex-1 flex-col">
      <SortableViewTabs moveTab={moveTab}>
        <ViewTabList reveal={view.id} data-shell="views" label={t('views')} endActions={createAction}
          variant={crm ? 'subtle-pill' : 'underline'} calendarRef={calendar ? setToolbar : undefined} dark={dark}
          menu={menu} overflow={overflow} add={crm ? undefined : { label: t('addView'), items }}>
          {visible.map((tab, index) => <SortableViewTab key={tab.value} {...tab}
            index={index} active={tab.value === view.id} moveTab={moveTab} actions={actions} editor={rename.editor} />)}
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
              views.save(next)
              close()
            }} />)}
    </Tabs.Root>
  )
}
