import { Tabs } from '@base-ui/react/tabs'
import { useQuery } from '@tanstack/react-query'
import { IconGripVertical, IconStarFilled } from '@tabler/icons-react'
import { useLayoutEffect, useState, type ReactNode } from 'react'
import { GridLayout, noCompactor, useContainerWidth } from 'react-grid-layout'
import 'react-grid-layout/css/styles.css'
import { z } from 'zod'
import { useDraftGuard } from '../unsaved'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { Modal } from '../ui/Modal'
import { MoreButton } from '../ui/MoreButton'
import { SortableViewTab, SortableViewTabs } from '../ui/SortableViewTab'
import { ViewTab, ViewTabList, viewTabButton } from '../ui/ViewTabs'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { TabSettings, useDashboardLabels, WidgetSettings } from './DashboardSettings'
import { DashboardWidget } from './DashboardWidget'
import { DatasetSubscriptions } from './DatasetSubscriptions'
import { VisibleColumns } from './RecordListDialogs'
import { titleKey } from './board-model'
import {
  dashboard, resolveDashboard, setWidget, updateGeometry,
  type DashboardDocument, type Widget,
} from './dashboard-model'
import type { WorkspaceSnapshot } from './preferences'
import type { WorkspacePreferences } from './record-view-settings'
import { schemaQuery, useSubject } from './runtime'
import { displayKeys, listFields, type CatalogItem, type Schema } from './schema'
import { useWorkspaceState } from './workspace-state'

type Props = {
  csrfToken: string; dark: boolean; items: CatalogItem[]; preferences: WorkspacePreferences
  open: (object: string, id: string) => void
  emptyActions?: ReactNode
}
type Editor = { layer: 'personal' | 'workspace'; base: WorkspaceSnapshot; value: DashboardDocument; picked?: string }
type Dialog = { kind: 'addTab' | 'rename' | 'removeTab' | 'reset' } |
  { kind: 'editWidget' | 'removeWidget' | 'expand'; widget: Widget } | { kind: 'addWidget' }

export function Dashboard(props: Props) {
  const { dark, preferences: { read, save, conflict }, items, csrfToken } = props
  const { d, t, action, problem, input, primary, i18n } = useDashboardLabels(dark)
  const [savedTab, rememberTab] = useWorkspaceState('dashboard.tab', z.string(), '')
  const [editor, edit] = useState<Editor>()
  const [dialog, show] = useState<Dialog>()
  const { containerRef, width, mounted, measureWidth } = useContainerWidth({ measureBeforeMount: true })
  useDraftGuard(!!editor || save.isPending)
  const data = read.data
  // Preferences can arrive after the initial mount. Measure before the first
  // paint so the grid never animates from its fallback width.
  useLayoutEffect(() => {
    if (data && !mounted) measureWidth()
  }, [data, mounted, measureWidth])
  const close = () => show(undefined)
  if (!data) return read.isPending ? <ShellLoading foreground>{t('loading')}</ShellLoading> : <>
    <Alert dark={dark} tone="error" title={problem(read.error)} />
    <ButtonControl label={t('retry')} appearance={input} onClick={() => void read.refetch()} />
  </>
  const shared = data.workspace.values.dashboard
  const personal = data.personal.values.dashboard
  const stored = resolveDashboard(shared, personal, d('main'))
  const defaults = resolveDashboard(shared, undefined, d('main'))
  const value = editor?.value ?? stored
  const picked = editor?.picked ?? savedTab
  // A new or removed tab exists only in the editor until the save succeeds.
  function pick(id: string) {
    if (editor) edit(current => current && { ...current, picked: id })
    else rememberTab(id)
  }
  const pending = save.isPending || read.isFetching
  const failed = save.isError && Object.hasOwn(save.variables.patch, 'dashboard')
  const persist = (draft?: Editor, base = draft?.base ?? data) => {
    if (save.isPending) return
    const next = draft && dashboard.parse(draft.value)
    save.mutate({ base, layer: draft?.layer ?? 'personal',
      patch: { dashboard: next && z.json().parse(next) } }, {
      onSuccess: () => {
        if (draft?.picked && (draft.layer === 'personal' || personal === undefined)) rememberTab(draft.picked)
        edit(undefined)
        close()
      },
    })
  }
  async function reload(reapply: boolean) {
    const fresh = await read.refetch()
    if (fresh.isError || !fresh.data) return
    if (reapply) persist(editor, fresh.data)
    else { save.reset(); edit(undefined) }
  }
  const reset = <MessageDialog open={dialog?.kind === 'reset'} dark={dark} tone="warning" size="md"
    title={d('reset')} description={d('title')} onClose={close} cancelLabel={t('cancel')}
    confirm={{ label: d('reset'), onClick: () => { close(); persist() } }} />
  const error = (failed || read.isError) && <div className="flex flex-wrap items-center gap-2">
    <Alert dark={dark} tone="error" title={conflict && failed && !read.isError ?
      i18n._('settings.workspaceConflict') : problem(read.error ?? save.error)} />
    <ButtonControl label={i18n._('settings.discard')} appearance={input} disabled={pending}
      onClick={() => void reload(false)} />
    {failed && <ButtonControl label={conflict ? i18n._('settings.retry') : t('retry')} appearance={input}
      disabled={pending || !!editor && !dashboard.safeParse(editor.value).success} onClick={() => void reload(true)} />}
  </div>
  if (!value) return <>
    <Alert dark={dark} tone="warning" title={d('invalid')} />
    {error}
    {personal !== undefined && defaults && <ButtonControl label={d('reset')} appearance={input}
      disabled={pending} onClick={() => show({ kind: 'reset' })} />}
    {reset}
  </>
  const { tabs, startTab } = value
  const tab = tabs.find(item => item.id === picked) ?? tabs.find(item => item.id === startTab)!
  const { widgets } = tab
  const update = (patch: Partial<DashboardDocument>, draft = editor) => {
    if (draft && !pending) edit({ ...draft, value: { ...draft.value, ...patch } })
  }
  const replace = (next: Widget[], draft = editor) => {
    if (next !== widgets) update({ tabs: tabs.map(item => item === tab ? { ...tab, widgets: next } : item) }, draft)
  }
  const columnOptions = (widget: Widget, schema?: Schema) => {
    if (!schema || (widget.kind !== 'table' && widget.kind !== 'list')) return []
    const available = listFields(schema)
    if (!available.length) return []
    const title = titleKey(schema)
    const fields = widget.fields?.length ? displayKeys(schema, widget.fields) : title ? [title] : []
    const content = <VisibleColumns dark={dark} schema={schema} available={available} fields={fields} disabled={pending}
      change={fields => {
        // A quick change outside the editor must never change the shared layout.
        const draft: Editor = editor ?? { layer: 'personal', base: data, value, picked: tab.id }
        replace(setWidget(widgets, { ...widget, fields }), draft)
      }} />
    return [{ id: 'fields', content }]
  }
  const moveTab = (id: string, index: number) => {
    const from = tabs.findIndex(item => item.id === id)
    if (from < 0 || from === index || index < 0 || index >= tabs.length) return
    const next = tabs.slice()
    next.splice(index, 0, ...next.splice(from, 1))
    update({ tabs: next })
  }
  const sources = items.filter(item => item.actions.includes('read'))
  const editing = !!editor && !pending
  const commands: Command[] = editor ? [
    { id: 'add', label: d('addWidget'), disabled: !sources.length || widgets.length >= 500, onClick: () => show({ kind: 'addWidget' }) },
    { id: 'rename', label: d('rename'), onClick: () => show({ kind: 'rename' }) },
    { id: 'first', label: d('startTab'), disabled: tab.id === startTab, onClick: () => update({ startTab: tab.id }) },
    { id: 'remove', label: d('removeTab'), tone: 'danger', disabled: tabs.length === 1, onClick: () => show({ kind: 'removeTab' }) },
  ] : [
    { id: 'personal', label: d('personal'), onClick: () => edit({ layer: 'personal', value, base: data }) },
  ]
  if (!editor && data.canManage && defaults) commands.push({ id: 'workspace', label: d('shared'),
    onClick: () => edit({ layer: 'workspace', value: defaults, base: data }) })
  if (!editor && personal !== undefined && defaults) commands.push({ id: 'reset', label: d('reset'), onClick: () => show({ kind: 'reset' }) })
  const menu = <ActionMenu label={t('viewOptions')} appearance={action} items={commands}
    trigger={<MoreButton {...viewTabButton} disabled={pending} aria-label={t('viewOptions')} />} />
  const compact = width <= 720
  const card = (widget: Widget) => {
    const options: Command[] = [{ id: 'expand', label: t('expand'), onClick: () => show({ kind: 'expand', widget }) }]
    if (editing) options.push(
      { id: 'settings', label: d('editWidget'), onClick: () => show({ kind: 'editWidget', widget }) },
      { id: 'remove', label: d('removeWidget'), tone: 'danger', onClick: () => show({ kind: 'removeWidget', widget }) },
    )
    const label = t('more') + ' · ' + widget.title
    // Keep the action menu beside a titleless widget. Editing still needs
    // the full-width drag handle, even when the heading is visually hidden.
    const sideMenu = widget.hideTitle && !editing
    return <div key={widget.id} className={`flex min-h-0 min-w-0 overflow-hidden rounded-lg border border-divider bg-surface ${sideMenu ? 'flex-row-reverse' : 'flex-col'}`}>
      <Source {...props} widget={widget} header={schema =>
        <header className={sideMenu ? 'flex shrink-0 items-start pe-1 pt-1' : 'flex shrink-0 items-center gap-1 px-2 py-1'}>
          <h2 className={editing && !compact ? 'dashboard-grip flex min-w-0 flex-1 cursor-move items-center gap-1 font-semibold' : 'min-w-0 flex-1 font-semibold'}>
            {editing && !compact && <IconGripVertical aria-hidden className="size-icon-sm shrink-0" />}
            <span className={widget.hideTitle ? 'sr-only' : 'truncate'}>{widget.title}</span>
          </h2>
          <ActionMenu label={label} appearance={action} items={[...columnOptions(widget, schema), ...options]}
            trigger={<MoreButton aria-label={label} />} />
        </header>} />
    </div>
  }
  const expanded = dialog?.kind === 'expand' ? widgets.find(widget => widget.id === dialog.widget.id) : undefined
  const headers = <ViewTabList label={d('title')} reveal={tab.id} data-shell="views"
    add={editing ? { label: d('addTab'), disabled: tabs.length >= 50, onClick: () => show({ kind: 'addTab' }) } : undefined}>
    {tabs.map((item, index) => {
      const props = { value: item.id, name: item.title, active: item === tab, actions: menu,
        badge: editing && item.id === startTab && <IconStarFilled aria-label={d('startTab')} className="size-icon-xs" /> }
      return editing ? <SortableViewTab {...props} key={item.id} index={index} moveTab={moveTab} /> :
        <ViewTab key={item.id} {...props} />
    })}
  </ViewTabList>
  return <Tabs.Root value={tab.id} onValueChange={key => pick(String(key))} className="@container flex min-h-0 flex-1 flex-col">
    {editing ? <SortableViewTabs moveTab={moveTab}>{headers}</SortableViewTabs> : headers}
    {editor && <div className="flex flex-wrap items-center justify-end gap-2 shell-inset-x py-1">
      <span className="me-auto text-sm text-muted">{editor.layer === 'workspace' && personal !== undefined ?
        d('personalHint') : d(editor.layer === 'workspace' ? 'shared' : 'personal')}</span>
      <ButtonControl appearance={input} label={t('cancel')} disabled={pending} onClick={() => { edit(undefined); save.reset() }} />
      <ButtonControl appearance={primary} label={d('save')} disabled={pending || failed || !dashboard.safeParse(value).success}
        onClick={() => persist(editor)} />
    </div>}
    {error}
    <DatasetSubscriptions csrfToken={csrfToken} mode="periodic">
      <section className="min-h-0 flex-1 overflow-auto shell-inset shell-inset-top">
        <div ref={containerRef}>
          {!widgets.length ? <>
            <p className="p-6 text-center text-muted">{d('empty')}</p>
            {!editor && props.emptyActions}
          </> : mounted && (compact ?
            <div className="grid gap-3" style={{ gridAutoRows: 'minmax(14rem, 40dvh)' }}>
              {[...widgets].sort((a, b) => a.y - b.y || a.x - b.x).map(card)}
            </div> :
            <GridLayout key={tab.id} width={width} compactor={noCompactor}
              layout={widgets.map(({ id, x, y, w, h }) => ({ i: id, x, y, w, h, minH: 2, maxH: 200 }))}
              gridConfig={{ cols: 12, rowHeight: 36, margin: [12, 12], containerPadding: [0, 0] }}
              dragConfig={{ enabled: editing, handle: '.dashboard-grip' }} resizeConfig={{ enabled: editing }}
              onLayoutChange={layout => { if (editing) replace(updateGeometry(widgets, layout)) }}>
              {widgets.map(card)}
            </GridLayout>)}
        </div>
      </section>
      {expanded && <Modal open onClose={close} title={expanded.title}>
        <div className="flex h-[92dvh] w-[94dvw] flex-col">
          <Source {...props} widget={expanded} header={schema => {
            const options = columnOptions(expanded, schema)
            const label = t('more') + ' · ' + expanded.title
            return <header className="flex items-center gap-1 p-2">
              <h2 className="flex-1 font-semibold"><span className={expanded.hideTitle ? 'sr-only' : undefined}>{expanded.title}</span></h2>
              {options.length > 0 && <ActionMenu label={label} appearance={action} items={options}
                trigger={<MoreButton aria-label={label} />} />}
              <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={close} />
            </header>
          }} />
        </div>
      </Modal>}
    </DatasetSubscriptions>
    {reset}
    {(dialog?.kind === 'addTab' || dialog?.kind === 'rename') &&
      <TabSettings dark={dark} close={close} title={dialog.kind === 'rename' ? tab.title : undefined}
        accept={title => {
          if (dialog.kind === 'rename') update({ tabs: tabs.map(item => item === tab ? { ...tab, title } : item) })
          else {
            const id = crypto.randomUUID()
            update({ tabs: [...tabs, { id, title, widgets: [] }] })
            pick(id)
          }
          close()
        }} />}
    {(dialog?.kind === 'addWidget' || dialog?.kind === 'editWidget') &&
      <WidgetSettings dark={dark} csrfToken={csrfToken} items={sources} close={close}
        widget={dialog.kind === 'editWidget' ? dialog.widget : undefined}
        accept={widget => { replace(setWidget(widgets, widget)); close() }} />}
    {(dialog?.kind === 'removeTab' || dialog?.kind === 'removeWidget') &&
      <MessageDialog open dark={dark} tone="error" size="md" title={d(dialog.kind)}
        description={dialog.kind === 'removeWidget' ? dialog.widget.title : tab.title} onClose={close} cancelLabel={t('cancel')}
        confirm={{ label: d(dialog.kind), onClick: () => {
          if (dialog.kind === 'removeWidget') replace(widgets.filter(item => item.id !== dialog.widget.id))
          else {
            const next = tabs.filter(item => item !== tab)
            update({ tabs: next, startTab: startTab === tab.id ? next[0].id : startTab })
            pick(next[0].id)
          }
          close()
        } }} />}
  </Tabs.Root>
}

function Source({ items, dark, csrfToken, widget, open, header }: Props & {
  widget: Widget
  header: (schema?: Schema) => ReactNode
}) {
  const { t, i18n, input, problem } = useDashboardLabels(dark)
  const allowed = items.some(item => item.object === widget.object && item.actions.includes('read'))
  const result = useQuery({ ...schemaQuery(useSubject(), widget.object, i18n.locale), enabled: allowed })
  return <>
    {header(allowed && result.isSuccess ? result.data : undefined)}
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto p-2">
      {!allowed ? <Alert dark={dark} tone="warning" title={t('denied')} /> :
        result.isError ? <>
          <Alert dark={dark} tone="warning" title={problem(result.error)} />
          <ButtonControl appearance={input} label={t('retry')} onClick={() => void result.refetch()} />
        </> : !result.data ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
        <DashboardWidget dark={dark} csrfToken={csrfToken} schema={result.data} widget={widget}
          criteria={{ filter: widget.filter, search: widget.search }} open={id => open(widget.object, id)} />}
    </div>
  </>
}
