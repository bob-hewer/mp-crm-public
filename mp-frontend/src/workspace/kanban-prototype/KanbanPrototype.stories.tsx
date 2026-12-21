// Compare three header treatments on the same board. All demo edits stay in this story.
import { Tabs } from '@base-ui/react/tabs'
import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Meta, StoryObj } from '@storybook/react-vite'
import {
  IconAdjustments, IconArrowLeft, IconArrowRight, IconCalendarMonth,
  IconGitBranch, IconLayoutKanban, IconListCheck, IconPencil,
  IconPlus, IconSearch, IconSettings, IconUsers,
} from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import { ButtonControl, InputControl } from '../../ui/ActionControls'
import { ActionSubmenu, commandGroups, type ActionMenuEntry } from '../../ui/ActionMenu'
import { CrmField } from '../../ui/CrmField'
import { defaultAppearance } from '../../ui/control-appearance'
import { NotificationProvider, useNotification } from '../../ui/feedback/Feedback'
import { RecordDetails } from '../../ui/records/RecordCard'
import { SettingsDialog } from '../../ui/SettingsDialog'
import { ShellActions } from '../../ui/shell/ShellActions'
import { ShellCalendar } from '../../ui/shell/ShellCalendar'
import { SectionRail, ShellAction } from '../../ui/shell/ShellChrome'
import { useShellLabels } from '../../ui/shell/shell-labels'
import { initialShell } from '../../ui/shell/shell-theme'
import { ShellLayout, useShellMenu } from '../../ui/shell/ShellSidebar'
import { CalendarToolbarContext, nextViewName, useViewRename, ViewTab, ViewTabList } from '../../ui/ViewTabs'
import { useListActions } from '../Actions'
import { initialBoard, Kanban } from './Board'
import { FieldPicker, initialTags, sampleRows, schedule, type Row } from './Cards'
import { CheckItem, ColumnDialog, primary, type LaneAction } from './Columns'
import { Filters, matches } from './Filters'
import { recordPredicate, ViewFilter } from './ViewFilter'
import { BoardSettings } from './Settings'
import { dark, i18n, isStart, t, type Board, type Edit, type Kind, type Variant } from './model'

const variants = { A: t('Точка'), B: t('Метка'), C: t('Фон') }
const keys: Variant[] = ['A', 'B', 'C']
const glyphs = { board: IconLayoutKanban, tasks: IconListCheck, pipeline: IconGitBranch, calendar: IconCalendarMonth }
function sharingLabel(type: Kind | 'calendar' | 'list' | 'gallery' | 'table') {
  if (type === 'pipeline') return ''
  return type === 'tasks' || type === 'table' || type === 'gallery' ? t('Общая') : t('Общий')
}
const today = new Date(2026, 11, 21)
type View = Board & { id: string; calendar?: boolean; search: string }
function view(kind: Kind): View {
  return { ...initialBoard(kind), id: kind, search: '' }
}
const initialViews: View[] = [view('pipeline'), view('board'), view('tasks'),
  { ...view('pipeline'), calendar: true, shared: false, id: 'calendar', name: t('Календарь') }]
type Dialog = 'settings' | { action: 'create'; lane: string } |
  { action: 'copy'; source: View } | { action: 'open'; row: Row } | LaneAction

function Switcher({ variant, choose }: { variant: Variant; choose: (v: Variant) => void }) {
  const step = (n: number) => choose(keys[(keys.indexOf(variant) + n + keys.length) % keys.length])
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey ||
        !(event.target instanceof HTMLElement) || event.target.closest('input,textarea,select,[contenteditable],[role=tablist],[role=menu],[role=listbox],[role=combobox],[data-record]')) return
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault()
        step(event.key === 'ArrowRight' ? 1 : -1)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })
  const button = 'grid size-7 cursor-pointer place-items-center rounded-full hover:bg-white/20'
  return <div className="flex w-fit items-center gap-1 rounded-full bg-slate-900 p-1 text-xs font-semibold text-white shadow-lg ring-1 ring-white/20">
    <button type="button" aria-label={t('Предыдущий вариант')} className={button} onClick={() => step(-1)}><IconArrowLeft size={16} /></button>
    <button type="button" className="flex cursor-pointer items-center gap-2 whitespace-nowrap hover:text-blue-200"
      onClick={() => step(1)} title={t('Сменить вариант')}>
      {t('Заголовки')}
      <span aria-live="polite">{variant} · {variants[variant]}</span>
    </button>
    <button type="button" aria-label={t('Следующий вариант')} className={button} onClick={() => step(1)}><IconArrowRight size={16} /></button>
  </div>
}

function NameDialog({ title, initial, apply, close }: {
  title: string; initial: string; apply: (name: string) => void; close: () => void
}) {
  const [name, set] = useState(initial)
  return <SettingsDialog title={title} dark={dark} onClose={close} cancelLabel={t('Отмена')}
    onSubmit={() => { if (name.trim()) { apply(name.trim()); close() } }}
    actions={<ButtonControl type="submit" label={t('Сохранить')} appearance={primary} disabled={!name.trim()} />}>
    <CrmField fieldType="text" widthUnits="full" dark={dark} label={t('Название')}>
      {control => <InputControl {...control} autoFocus value={name} onValueChange={set} />}
    </CrmField>
  </SettingsDialog>
}

// A saved copy can have its own display order and hidden columns. Pipeline rules,
// stage definitions and card positions still refer to the same underlying board.
function updateView(current: View, active: View, patch: Partial<View>): View {
  if (current === active) return { ...current, ...patch }
  if (current.kind !== active.kind || current.calendar) return current
  const result = { ...current }
  if (current.kind !== 'board') {
    result.limit = patch.limit ?? current.limit
    result.personal = patch.personal ?? current.personal
  }
  if (patch.lanes) {
    const grouping = patch.group ?? active.group
    const other = grouping !== current.group
    const previous = other ? current.alternate : current.lanes
    const lanes = patch.lanes
    const order = current.kind === 'tasks' ? lanes : [...previous]
    lanes.forEach((lane, index) => {
      if (!order.some(other => other.id === lane.id)) order.splice(index, 0, lane)
    })
    result[other ? 'alternate' : 'lanes'] = order.map(lane => ({
      ...(lanes.find(other => other.id === lane.id) ?? lane),
      hidden: previous.find(other => other.id === lane.id)?.hidden,
    }))
  }
  return result
}

function Workspace() {
  const [params] = useState(() => new URLSearchParams(location.search))
  const [variant, choose] = useState<Variant>(() => keys.find(k => params.get('variant') === k) ?? 'C')
  const [active, select] = useState(() => initialViews.find(tab => tab.id === params.get('board'))?.id ?? 'pipeline')
  const [views, setViews] = useState(initialViews)
  const [tags, setTags] = useState(initialTags)
  function addTag(name: string) {
    const tag = { id: name, name }
    setTags(items => [...items, tag])
    return tag
  }
  const [records, setRecords] = useState(() => ({ pipeline: sampleRows('pipeline'), board: sampleRows('board'),
    payment: sampleRows('board').map(row => row.id === '2047' ? { ...row, lane: 'done' } : row), tasks: sampleRows('tasks') }))
  const [dialog, show] = useState<Dialog>()
  // A direct link must wait for the themed portal in ShellLayout.
  useEffect(() => {
    if (params.get('settings') === '1') show('settings')
  }, [params])
  const [filters, filter] = useState<{ crm: string[]; tasks: string[] }>({ crm: [], tasks: [] })
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const labels = useShellLabels('ru')
  const menu = useShellMenu('auto', true)
  const [width, setWidth] = useState(225)
  const [find, search] = useState('')
  const board = views.find(item => item.id === active)!
  const { kind, calendar } = board
  const source = board.group === 'payment' ? 'payment' : kind
  const rows = records[source]
  const context = { t: labels, dark, locale: 'ru' } as const
  const pipeline = kind === 'pipeline' && !calendar
  const area = kind === 'tasks' ? 'tasks' : 'crm'
  const query = { filters: filters[area], search: board.search }
  const accepts = recordPredicate(board)
  const filtered = rows.filter(row => matches(row, query) && accepts(row))
  const actions = useListActions({ dark, csrfToken: '', ready: true,
    schema: { object: kind === 'tasks' ? 'Task' : 'Order', revision: 'demo', maxHops: 0, fields: {} } })
  const update = (patch: Partial<View>) => setViews(views.map(view => updateView(view, board, patch)))
  const change: Edit = update
  const replace = (next: Row[]) => setRecords({ ...records, [source]: next })
  const close = () => show(undefined)
  const rename = useViewRename(active, labels, name => change({ name }))
  const notification = useNotification()
  const notify = (title: string) => notification({ tone: 'info', title })
  const open = (row: Row) => show({ action: 'open', row })
  const create = (lane: string) => show({ action: 'create', lane })
  const firstLane = pipeline ? board.lanes.find(isStart)?.id : board.creation[0]
  const copy = (source: View) => show({ action: 'copy', source })
  const outside = () => notify(t('В прототипе доступны только доски и панель представлений'))
  const configure = () => show('settings')
  useEffect(() => {
    const url = new URL(location.href)
    url.searchParams.set('variant', variant)
    url.searchParams.set('board', initialViews.some(view => view.id === active) ? active : kind)
    if (dialog === 'settings') url.searchParams.set('settings', '1')
    else url.searchParams.delete('settings')
    history.replaceState(history.state, '', url)
  }, [variant, active, kind, dialog])
  const entries = commandGroups<ActionMenuEntry>([
    { id: 'add', content: <ActionSubmenu label={t('Добавить')} icon={<IconPlus size={16} />} dark={dark}
      items={initialViews.filter(tab => tab.id !== 'pipeline').map(tab => {
        const Icon = glyphs[tab.calendar ? 'calendar' : tab.kind]
        return { id: tab.id, label: tab.name, icon: <Icon size={16} />, onClick: () => copy(views.find(v => v.id === tab.id)!) }
      })} /> },
  ], [
    { id: 'rename', label: t('Переименовать'), icon: <IconPencil size={16} />, onClick: () => rename.start(board.name) },
  ], [
    ...calendar ? [] : [{ id: 'fields', content: <FieldPicker inMenu kind={kind} fields={board.fields} change={fields => change({ fields })} /> }],
    { id: 'edit', label: t('Настроить'), icon: <IconSettings size={16} />, onClick: configure },
  ], pipeline ? [] : [
    { id: 'share', content: <CheckItem label={sharingLabel(calendar ? 'calendar' : kind)} checked={board.shared} onChange={shared => change({ shared })} /> },
  ], [
    { id: 'object', label: t('Настройки объектов'), icon: <IconAdjustments size={16} />, onClick: outside },
  ])
  const tabs = views.map(tab => ({
    id: tab.id, label: tab.name, shared: tab.shared,
    badge: tab.shared && sharingLabel(tab.calendar ? 'calendar' : tab.kind),
    icon: glyphs[tab.calendar ? 'calendar' : tab.kind], select: () => { select(tab.id); menu.closeOverlay() },
  }))
  const content = <Tabs.Root value={active} onValueChange={id => select(String(id))} className="@container flex min-h-0 flex-1 flex-col">
    <ViewTabList label={labels('views')} variant="subtle-pill" reveal={active}
      menu={{ label: t('Меню представления'), items: entries, finalFocus: rename.finalFocus }}
      tools={actions.buttons}
      endActions={<ShellActions context={context} onCreate={() => create(firstLane ?? 'new')} />}>
      {tabs.map(tab => <ViewTab key={tab.id} value={tab.id} name={tab.label} icon={tab.icon}
        badge={tab.badge && <IconUsers size={14} aria-label={tab.badge} />}
        active={tab.id === active} editor={tab.id === active ? rename.editor : undefined} />)}
    </ViewTabList>
    {actions.controls}
    <Filters base={board.base} configure={configure} calendar={!!calendar} toolbarRef={setToolbar} query={query}
      update={value => { filter({ ...filters, [area]: value.filters }); update({ search: value.search }) }} />
    <Tabs.Panel key={active} value={active} className="kanban-prototype shell-inset shell-inset-top flex min-h-0 min-w-0 flex-1 flex-col outline-none
      [&_.record-board>section.bg-elevated]:inset-ring [&_.record-board>section.bg-elevated]:inset-ring-divider/60">
      {calendar ? <CalendarToolbarContext value={toolbar}>
        <ShellCalendar context={context} today={today} open={record => open(record.row)}
          records={filtered.filter(row => row.date || row.start).map(row => ({
            row, id: row.id, title: row.title, date: new Date((row.start || row.date) + 'T10:00'), end: new Date((row.date || row.start) + 'T12:00'), allDay: false,
          }))} />
      </CalendarToolbarContext> : <Kanban board={board} variant={variant} tags={tags} addTag={addTag} rows={rows} filtered={filtered} change={change} replace={replace}
        open={open} create={create} select={show} notify={notify} />}
    </Tabs.Panel>
  </Tabs.Root>
  return <ShellLayout locale="ru" dark={dark} settings={{ ...initialShell, sizes: { ...initialShell.sizes, menu: width } }} menu={menu}
    rail={<SectionRail t={labels} section={calendar ? 'calendar' : area}
      onSection={key => select(key === 'crm' ? 'pipeline' : key)}>
      <ShellAction t={labels} action="help">{t('Варианты заголовков переключаются стрелками. Изменения доступны до перезагрузки.')}</ShellAction>
    </SectionRail>}
    sidebar={{ t: labels, current: active, setWidth,
      search: { label: t('Поиск представлений'), open: () => menu.setCollapsed(false), field: <InputControl
        label={t('Поиск представлений')} leading={<IconSearch />} placeholder={t('Поиск')} appearance={{ ...defaultAppearance, dark }}
        value={find} onValueChange={search} /> },
      groups: [{ label: t('Заказы'), items: tabs.filter(tab => tab.label.toLowerCase().includes(find.trim().toLowerCase())) }],
      account: { name: t('Анна Орлова'), avatar: { initials: 'АО' }, content: () => t('Демонстрационные данные') },
    }}>
    {content}
    {import.meta.env.DEV && !dialog && !calendar && <div className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2">
      <Switcher variant={variant} choose={choose} />
    </div>}
    {dialog === 'settings' && (calendar
      ? <SettingsDialog dark={dark} title={t('Настроить') + ' · ' + board.name} onClose={close}>
          <ViewFilter board={board} change={change} />
        </SettingsDialog>
      : <BoardSettings board={board} change={change} close={close} />)}
    {typeof dialog === 'object' && (dialog.action === 'open'
      ? <SettingsDialog title={dialog.row.title} dark={dark} onClose={close}>
          <RecordDetails fields={[
            { key: 'owner', label: t('Ответственный'), value: dialog.row.owner },
            { key: 'tags', label: t('Теги'), value: dialog.row.tags.join(', ') },
            { key: 'date', label: t('Сроки'), value: schedule(dialog.row) },
            { key: 'project', label: t('Проект'), value: dialog.row.project },
          ]} />
        </SettingsDialog>
      : dialog.action === 'copy' ? <NameDialog title={t('Добавить представление')} close={close}
          initial={nextViewName(dialog.source.name, views.map(view => view.name))} apply={name => {
            const id = crypto.randomUUID()
            setViews([...views, { ...dialog.source, id, name, shared: false, search: '', base: undefined }])
            select(id)
          }} />
      : dialog.action === 'create' ? <NameDialog title={kind === 'tasks' ? t('Новая задача') : t('Новый заказ')} initial="" close={close}
          apply={title => replace([{ title, lane: dialog.lane, id: crypto.randomUUID(), owner: '', date: '',
            amount: 0, duration: 0, tags: [], priority: 'normal' }, ...rows])} />
      : <ColumnDialog board={board} change={change} selection={dialog} close={close} />)}
  </ShellLayout>
}

function KanbanPrototype() {
  const [client] = useState(() => {
    const demo = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } })
    for (const object of ['Order', 'Task']) {
      demo.setQueryData(['crm', 'views', undefined, object], { items: [], preferences: { version: 1, favorites: [] } })
    }
    demo.setQueryData(['crm', 'actions', undefined], [])
    demo.setQueryData(['crm', 'expressions', 'functions'], { functions: [] })
    return demo
  })
  return <I18nProvider i18n={i18n}><QueryClientProvider client={client}>
    <NotificationProvider label={t('Уведомления')} closeLabel={t('Закрыть')} dark={dark}><Workspace /></NotificationProvider>
  </QueryClientProvider></I18nProvider>
}

const meta = { title: 'Workspace/Kanban Prototype', component: KanbanPrototype } satisfies Meta<typeof KanbanPrototype>
export default meta
export const Boards: StoryObj<typeof meta> = {}
