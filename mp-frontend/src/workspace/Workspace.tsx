import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  IconActivity, IconAdjustments, IconHome, IconSitemap, IconArchive, IconHistory, IconServer, IconBook2, IconBriefcase2, IconDatabase, IconDatabaseExport, IconKey, IconLanguage, IconPlayerPlay, IconBuilding, IconCalendarEvent, IconFolderOpen, IconListCheck,
  IconBolt, IconLogout, IconPalette, IconSettings, IconShield, IconTable, IconUser, IconUserPlus, IconUsers, IconUsersGroup, type Icon,
} from '@tabler/icons-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { z } from 'zod'
import type { useEntryPreferences } from '../entry-preferences'
import type { BrowserSession } from '../iam'
import { request, recordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { InterfaceSettings } from '../ui/InterfaceSettings'
import { SectionRail, ShellAction, ShellHeader, type Crumb } from '../ui/shell/ShellChrome'
import { ShellLayout, useShellMenu, type ShellMenuGroup } from '../ui/shell/ShellSidebar'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useShellLabels, type Section } from '../ui/shell/shell-labels'
import { changeSize } from '../ui/shell/shell-theme'
import { resolveShell } from './appearance-model'
import { defaultCalendarSource, globalCalendar, type CalendarSource } from './calendar-model'
import { usePersonalDocument } from './record-view-settings'
import { catalog, translateCatalog, type CatalogItem } from './schema'
import { quiet, schemaQuery, useAccount, useLabels, useSessionCheck } from './runtime'
import { objectIcons } from './object-icons'
import { AccountDialog } from './Accounts'
import { cardEntry, PreferencesContext, recordOpening, useWorkspacePreferences, type ViewSource } from './preferences'
import { Profile } from './Profile'
import { NotificationBell } from './Personal'
import { Card } from './Card'
import { Tasks, useTaskLists } from './Tasks'
import { Trash } from './Trash'
import { useNavigation } from './navigation'
import { WorkspaceSearch } from './WorkspaceSearch'

const Dashboard = lazy(async () => ({ default: (await import('./Dashboard')).Dashboard }))
const WorkspaceCalendar = lazy(async () => ({ default: (await import('./Calendar')).WorkspaceCalendar }))
const RecordList = lazy(async () => ({ default: (await import('./RecordList')).RecordList }))
const Builder = lazy(async () => ({ default: (await import('./Builder')).Builder }))
const adminScreens = {
  storage: lazy(async () => ({ default: (await import('./Storage')).Storage })),
  integrations: lazy(async () => ({ default: (await import('./Integrations')).Integrations })),
  backup: lazy(async () => ({ default: (await import('./Backup')).Backup })),
  jobs: lazy(async () => ({ default: (await import('./Jobs')).Jobs })),
  audit: lazy(async () => ({ default: (await import('./Audit')).Audit })),
}
const Navigation = lazy(async () => ({ default: (await import('./Navigation')).Navigation }))
const Settings = lazy(async () => ({ default: (await import('./Settings')).Settings }))
const WorkflowActions = lazy(async () => ({ default: (await import('./Workflows')).WorkflowActions }))
const Workflows = lazy(async () => ({ default: (await import('./Workflows')).Workflows }))
type Props = { session: BrowserSession; appearance: ReturnType<typeof useEntryPreferences> }

const taskObjects = new Set(['Task', 'TaskBoard', 'TaskList', 'TaskTag', 'TaskFolder', 'TaskType'])
const defaultIcons = new Map<string, Icon>([
  ['Deal', IconBriefcase2], ['Contact', IconUsers], ['Company', IconBuilding], ['Project', IconFolderOpen],
  ['Task', IconListCheck], ['TaskList', IconUsersGroup], ['TaskFolder', IconFolderOpen],
  ['PlanningResource', IconCalendarEvent], ['ResourceSection', IconFolderOpen],
])
const iconFor = (item: CatalogItem) => objectIcons.get(item.icon ?? '') ?? defaultIcons.get(item.object) ?? IconTable
const pluralName = (item: CatalogItem) => item.pluralLabel || item.label || item.object

function AccountMenu({ appearance, account }: Pick<Props, 'appearance'> & { account: ReturnType<typeof useAccount> }) {
  const { dark } = appearance
  const { i18n, input } = useLabels(dark)
  const { profile, failed, logout } = account
  return <>
    {failed ? <>
      <Alert tone="error" dark={dark} title={i18n._('auth.profileFailed')} />
      <ButtonControl label={i18n._('auth.retry')} appearance={input} disabled={profile.isFetching || logout.isPending}
        onClick={() => void profile.refetch()} />
    </> : profile.data ? <span className="truncate font-semibold text-content">{profile.data.name || profile.data.login}</span>
      : <span role="status">{i18n._('auth.profileLoading')}</span>}
    <InterfaceSettings {...appearance} />
    <Link to="/crm/profile" className="flex items-center gap-2 font-semibold text-content hover:underline">
      <IconUser className="size-icon-md" />{i18n._('crm.profile')}
    </Link>
    {logout.isError && <Alert tone="error" dark={dark} title={i18n._('auth.signOutFailed')} />}
    <ButtonControl label={i18n._('auth.signOut')} leading={<IconLogout />} onClick={() => logout.mutate()}
      loading={logout.isPending ? 'left' : undefined} appearance={{ ...input, size: 'md', variant: 'outline' }} />
  </>
}

// Keep all query data, mutations and open sockets inside the authenticated route.
export default function Workspace({ session, appearance }: Props) {
  const { dark, admin, locale } = appearance
  const { csrfToken, subjectId } = session
  const { object, section } = useParams()
  const { pathname, search, hash } = useLocation()
  const navigate = useNavigate()
  const client = useQueryClient()
  const { i18n, t, action, problem } = useLabels(dark)
  const labels = useShellLabels(locale)
  const preferences = useWorkspacePreferences(subjectId, csrfToken)
  const { interfaceMode, accentColor, kanbanColumnWidth } = preferences.values
  const menu = useShellMenu(interfaceMode, preferences.values.sidebarCollapsed)
  const shell = useMemo(() => resolveShell(appearance.snapshot, accentColor), [appearance.snapshot, accentColor])
  const [menuWidth, setMenuWidth] = useState<number>()
  const calendarPreferences = usePersonalDocument('calendar', globalCalendar, preferences)
  const hidden = calendarPreferences.current?.hidden ?? []
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const [accounts, showAccounts] = useState(false)
  const openingKey = useRef<string>(undefined)
  const viewSource = useRef<ViewSource>('table')
  const account = useAccount(session)
  useSessionCheck()
  const { closeOverlay } = menu
  useEffect(() => {
    closeOverlay()
    showAccounts(false)
    setFailed(false)
    openingKey.current = undefined
  }, [pathname, closeOverlay])
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'catalog', subjectId],
    select: (data: z.infer<typeof catalog>) => translateCatalog(data, locale),
    queryFn: async ({ signal }) => catalog.parse(await request('records', { method: 'GET' }, signal)),
  })
  const items = result.data?.items ?? []
  const visible = items.filter(item => item.navigation)
  const current = items.find(item => item.object === object)
  const tasks = items.find(item => item.object === 'Task')
  const calendar = object === 'calendar'
  const AdminScreen = object && Object.hasOwn(adminScreens, object) ? adminScreens[object as keyof typeof adminScreens] : undefined
  const grants = preferences.read.data?.adminActions
  const allowed = (resource: 'jobs' | 'metadata' | 'storage' | 'apiKeys', action: 'read' | 'update') =>
    admin || grants?.[resource]?.includes(action) === true
  const canVisit = (id: string) => {
    switch (id) {
      case 'storage': case 'jobs': return allowed(id, 'read') || allowed(id, 'update')
      case 'integrations': return allowed('apiKeys', 'update')
      case 'settings': case 'catalogs': case 'metadata': case 'localization': return allowed('metadata', 'read')
      default: return admin
    }
  }
  const settings = !!AdminScreen || ['navigation', 'settings', 'general', 'profile', 'preferences', 'workflows', 'workflow-actions', 'User', 'Role', 'Group'].includes(object ?? '')
  const setting = (key: string) => i18n._('settings.' + key)
  const inTasks = object === 'tasks' || !!object && taskObjects.has(object)
  const selected: Section = calendar ? 'calendar' : inTasks ? 'tasks' : 'crm'
  const taskScope = section ?? 'inbox'
  const lists = useTaskLists(!!tasks && inTasks, csrfToken, items.some(item => item.object === 'TaskList'),
    items.some(item => item.object === 'TaskFolder'))
  const sources = useQueries({ queries: calendar ? visible.map(item => schemaQuery(subjectId, item.object, locale)) : [] })
  const calendars: CalendarSource[] = sources.flatMap(({ data }, index) => {
    if (!data || !defaultCalendarSource(data)) return []
    return [{ schema: data, label: visible[index].label || data.object, color: visible[index].color }]
  })
  const crm = visible.filter(item => !taskObjects.has(item.object))
  const navigation = useNavigation({ preferences, items: crm, current: object, go, iconFor, label: labels('objects'), admin })
  const first = !preferences.read.isPending && !result.error ? navigation.first : undefined

  function go(path: string, entry?: ReturnType<typeof cardEntry>) {
    closeOverlay()
    if ('/crm' + path !== pathname + search + hash) void navigate('/crm' + path, { state: entry })
  }
  function showSection(key: Section) {
    go(key === 'crm' ? first ? '/' + first.object : '' : '/' + key)
  }
  function open(name: string, id: string) {
    go('/' + name + '/record/' + id, cardEntry(calendar ? 'calendar' : object === 'tasks' ? 'taskList' : 'other'))
  }

  const groups: ShellMenuGroup[] = []
  if (settings) {
    groups.push({ label: labels('settings'), items: [
      { id: 'general', label: setting('general'), icon: IconSettings, select: () => go('/general') },
      { id: 'profile', label: t('profile'), icon: IconUser, select: () => go('/profile') },
      { id: 'preferences', label: setting('preferences'), icon: IconPalette, select: () => go('/preferences') },
      { id: 'workflows', label: i18n._('workflows.title'), icon: IconBolt, select: () => go('/workflows') },
    ] })
    if (admin || grants) {
      const users = [
        { id: 'User', label: setting('users'), icon: IconUser },
        { id: 'Group', label: setting('groups'), icon: IconUsersGroup },
        { id: 'Role', label: setting('roles'), icon: IconShield },
      ]
      const administration: ShellMenuGroup['items'] = [
        { id: 'navigation', label: i18n._('navigation.title'), icon: IconSitemap, select: () => go('/navigation') },
        { id: 'catalogs', label: setting('catalogs'), icon: IconBook2, select: () => go('/settings/catalogs') },
        { id: 'metadata', label: setting('metadata'), icon: IconDatabase, select: () => go('/settings/metadata') },
        { id: 'storage', label: setting('storage'), icon: IconServer, select: () => go('/storage') },
        { id: 'settings', label: t('builder'), icon: IconAdjustments, select: () => go('/settings') },
        { id: 'localization', label: setting('localization'), icon: IconLanguage, select: () => go('/settings/localization') },
        { id: 'backup', label: i18n._('backup.title'), icon: IconArchive, select: () => go('/backup') },
        { id: 'transfer', label: setting('transfer'), icon: IconDatabaseExport, select: () => go('/settings/transfer') },
        { id: 'integrations', label: i18n._('integrations.title'), icon: IconKey, select: () => go('/integrations') },
        { id: 'jobs', label: i18n._('operations.jobs'), icon: IconActivity, select: () => go('/jobs') },
        { id: 'audit', label: i18n._('operations.audit'), icon: IconHistory, select: () => go('/audit') },
        { id: 'workflow-actions', label: i18n._('workflows.actionSettings'), icon: IconPlayerPlay, select: () => go('/workflow-actions') },
        ...users.filter(entry => items.some(item => item.object === entry.id))
          .map(entry => ({ ...entry, select: () => go('/' + entry.id) })),
        ...(object === 'User' ? [{ id: 'invite', label: i18n._('accounts.invitation'), icon: IconUserPlus, select: () => showAccounts(true) }] : []),
        { id: 'accounts', label: i18n._('accounts.title'), icon: IconUsers, select: () => showAccounts(true) },
      ]
      const permitted = administration.filter(entry => canVisit(entry.id))
      if (permitted.length) groups.push({ label: setting('administration'), items: permitted })
    }
  } else if (calendar) {
    for (const isTask of [true, false]) {
      const entries = calendars.filter(source => taskObjects.has(source.schema.object) === isTask)
      if (entries.length) groups.push({
        label: labels(isTask ? 'lists' : 'objects'),
        items: entries.map(({ schema: { object }, label }) => ({
          id: object, label: label || object, icon: defaultIcons.get(object) ?? IconCalendarEvent,
          checked: !hidden.includes(object),
          select: () => calendarPreferences.setDraft({ ...calendarPreferences.current,
            hidden: hidden.includes(object) ? hidden.filter(key => key !== object) : [...hidden, object] }),
        })),
      })
    }
  } else {
    if (inTasks && tasks) for (const entries of lists.sections.values()) groups.push({
      label: entries[0]?.folderName || labels('lists'),
      items: entries.map(({ id, label }) => ({
        id, label, icon: id === 'inbox' ? IconUser : IconListCheck, select: () => go('/tasks/' + id),
      })),
    })
    if (!inTasks) groups.push({
      id: 'dashboard', label: labels('crm'),
      items: [{ id: 'dashboard', label: i18n._('dashboard.home'), icon: IconHome, select: () => go('/dashboard') }],
    }, ...navigation.groups)
    else groups.push({
      label: labels('objects'),
      items: visible.filter(item => taskObjects.has(item.object)).map(item => ({
        id: item.object, label: pluralName(item), icon: iconFor(item), color: item.color,
        select: () => go('/' + item.object),
      })),
    })
  }
  const trash = !!current && section === 'trash'
  const createItem = object === 'tasks' ? tasks : current
  async function create() {
    if (!createItem || opening) return
    const name = createItem.object
    const origin = object === 'tasks' ? 'taskList' : viewSource.current
    setFailed(false)
    setOpening(true)
    try {
      openingKey.current ??= crypto.randomUUID()
      const key = openingKey.current
      const { id } = recordRow.pick({ id: true }).parse(await request('records/' + name + '/drafts',
        { method: 'POST', csrfToken, idempotencyKey: key }))
      if (openingKey.current === key) go('/' + name + '/draft/' + id, cardEntry(origin))
    } catch { setFailed(true) } finally { setOpening(false) }
  }
  const trail: Crumb[] = []
  if (current || object === 'tasks' || settings) {
    trail.push({ id: 'section', label: labels(settings ? 'settings' : selected),
      select: () => settings ? go('/general') : showSection(selected) })
  }
  const currentPage = object === 'settings' && ['catalogs', 'transfer', 'metadata', 'localization'].includes(section ?? '') ? section : object
  const activeSetting = settings ? groups.flatMap(group => group.items).find(entry => entry.id === currentPage) : undefined
  trail.push({ id: 'object', label: activeSetting?.label || current && pluralName(current) ||
    (object === 'dashboard' ? i18n._('dashboard.title') : object === 'settings' ? t('builder') : object === 'tasks'
      ? lists.items.find(item => item.id === taskScope)?.label ?? labels('tasks') : labels(selected)),
    select: trash ? () => go('/' + object) : undefined })
  if (trash) trail.push({ id: 'trash', label: labels('trash') })
  const canCreate = !trash && !['record', 'draft'].includes(section ?? '') && createItem?.actions.includes('create')
  const rail = <SectionRail t={labels} section={settings ? undefined : selected} onSection={showSection}
    available={tasks ? undefined : ['crm', 'calendar']}>
    <NotificationBell dark={dark} csrfToken={csrfToken} labels={labels} ready={!!preferences.read.data} />
    <ShellAction action="help" t={labels}>{labels('customize')}</ShellAction>
    {current && <ShellAction action="trash" t={labels} onClick={() => go('/' + current.object + (trash ? '' : '/trash'))} />}
    <ShellAction action="settings" t={labels} active={settings} onClick={() => go('/general')} />
  </SectionRail>
  function selectObject(key?: string) { go('/settings' + (key ? '/' + key : '')) }
  const screen = { dark, csrfToken }
  function onRestored() {
    void preferences.read.refetch()
    void appearance.refresh()
  }
  const sourceErrors = sources.filter(item => item.isError)
  const shellSettings = appearance.preview?.shell ?? (menuWidth === undefined ? shell :
    { ...shell, sizes: changeSize(shell.sizes, 'menu', menuWidth) })
  async function setWidth(width: number) {
    if (appearance.preview) return appearance.preview.setWidth(width)
    const menu = changeSize(shell.sizes, 'menu', width).menu
    if (menu === shellSettings.sizes.menu) return
    setMenuWidth(menu)
    await appearance.apply({ layer: 'personal', patch: { 'sizes.menu': menu } })
    setMenuWidth(current => current === menu ? undefined : current)
  }
  return <PreferencesContext.Provider value={preferences.values}><FieldSet usage="admin" locale={locale}>
    <ShellLayout locale={locale} settings={shellSettings} dark={dark} menu={menu} rail={rail}
      sidebar={{
        t: labels, current: object === 'tasks' ? taskScope : currentPage, groups,
        setWidth,
        search: compact => <WorkspaceSearch {...screen} compact={compact} items={items} current={createItem?.object} />,
      }}>
      <ShellHeader context={{ t: labels, dark }} trail={trail} account={<AccountMenu account={account} appearance={appearance} />}
        onCreate={canCreate ? () => void create() : undefined} createLabel={t('new')} creating={opening} />
      {accounts && admin && <AccountDialog {...screen} close={() => showAccounts(false)} />}
      {!settings && !calendar && !inTasks && navigation.error && <Alert dark={dark} tone="error" title={navigation.error} />}
      {failed && <Alert dark={dark} tone="error" title={t('error')} />}
      {result.isError ? <><Alert dark={dark} tone="error" title={problem(result.error)} />
        <ButtonControl label={t('reload')} appearance={action} onClick={() => void result.refetch()} /></> :
        !result.data || (!object && preferences.read.isPending) ? <ShellLoading>{t('loading')}</ShellLoading> :
        !object && first ? <Navigate replace to={'/crm/' + first.object + search + hash} /> :
        object === 'dashboard' ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <Dashboard {...screen} preferences={preferences} items={items} open={open} />
        </Suspense> :
        object === 'profile' ? <Profile dark={dark} account={account} session={session} /> :
        object === 'workflows' && (!section || admin) ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <Workflows {...screen} admin={admin} items={items} workflowKey={section} />
        </Suspense> :
        object === 'navigation' && admin ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <Navigation dark={dark} preferences={preferences} items={crm} />
        </Suspense> :
        AdminScreen && object && canVisit(object) ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <AdminScreen {...screen} onRestored={onRestored} admin={admin} canRead={object === 'storage' || object === 'jobs' ? allowed(object, 'read') : admin}
            canManage={object === 'storage' || object === 'jobs' ? allowed(object, 'update') : admin} />
        </Suspense> :
        object === 'workflow-actions' && admin ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <WorkflowActions {...screen} admin={admin} items={items} />
        </Suspense> :
        object === 'general' || object === 'preferences' ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          <Settings key={object} csrfToken={csrfToken} general={object === 'general'} appearance={appearance} preferences={preferences} />
        </Suspense> :
        object === 'settings' && canVisit(currentPage ?? 'settings') ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}><div className="flex-1 overflow-auto p-3">
          <Builder key={section} {...screen} onRestored={onRestored} admin={admin} canManage={allowed('metadata', 'update')} object={section} onSelect={selectObject}
            onPublished={async key => {
              await client.invalidateQueries({ queryKey: ['crm'] })
              if (key) go('/' + key)
              else selectObject()
            }} /></div></Suspense> :
        object === 'tasks' && tasks ? <>
          {lists.isError && <><Alert dark={dark} tone="error" title={problem(lists.error)} />
            <ButtonControl label={t('retry')} appearance={action} onClick={() => void lists.refetch()} /></>}
          <Tasks key={taskScope} {...screen} scope={taskScope} open={id => open('Task', id)} catalog={items} />
        </> : calendar ? <>
          {!!sourceErrors.length && <><Alert dark={dark} tone="error" title={problem(sourceErrors[0].error)} />
            <ButtonControl label={t('retry')} appearance={action} onClick={() => sourceErrors.forEach(item => void item.refetch())} /></>}
          <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
            {preferences.read.isPending || sources.some(item => item.isPending) ? <ShellLoading>{t('loading')}</ShellLoading> :
              <WorkspaceCalendar {...screen} available={calendars} open={open} settings={calendarPreferences.current ?? {}}
                update={calendarPreferences.setDraft} failure={calendarPreferences.failure ?? preferences.read.error}
                reload={calendarPreferences.reload} />}
          </Suspense>
        </> :
        current ? <ObjectPage key={current.object + result.data.revision} {...screen} viewSource={viewSource}
          preferences={preferences} kanbanWidth={kanbanColumnWidth} subjectId={subjectId} admin={admin} item={current} /> :
        <div className="m-auto grid justify-items-center gap-3 text-muted">
          <p>{object || section ? t('denied') : t('noObjects')}</p>
          {!object && canVisit('settings') && <ButtonControl label={t('builder')} appearance={action} onClick={() => selectObject()} />}
        </div>}
    </ShellLayout>
  </FieldSet></PreferencesContext.Provider>
}

function ObjectPage({ preferences, kanbanWidth, subjectId, csrfToken, item, admin, dark, viewSource }: {
  preferences: ReturnType<typeof useWorkspacePreferences>
  viewSource: RefObject<ViewSource>
  kanbanWidth: number; subjectId: string; csrfToken: string; item: CatalogItem; admin: boolean; dark: boolean
}) {
  const { section, key } = useParams()
  const { state } = useLocation()
  const { object } = item
  const path = '/crm/' + object
  const navigate = useNavigate()
  const client = useQueryClient()
  const { t, i18n, action, problem } = useLabels(dark)
  const data = useQuery(schemaQuery(subjectId, object, i18n.locale))
  const requestLeave = useRef<(proceed: () => void) => void>(null)
  const [order, setOrder] = useState<string[]>([])
  const visibleOrder = useCallback((ids: string[]) => {
    setOrder(current => current.length === ids.length && current.every((item, index) => ids[index] === item) ? current : ids)
  }, [])
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['web', 'iam', 'auth'] })
    void client.invalidateQueries({ queryKey: ['crm'] })
  }
  if (data.isError) return <><Alert dark={dark} tone="error" title={problem(data.error)} />
    <ButtonControl label={t('reload')} appearance={action} onClick={refresh} /></>
  const trash = section === 'trash'
  const card = (section === 'record' || section === 'draft') && z.guid().safeParse(key).success
  const index = section === 'record' && key ? order.indexOf(key) : -1
  if (section && !card && !trash) return <Navigate replace to={path} />
  if (trash) return data.data ? <Trash dark={dark} csrfToken={csrfToken} schema={data.data} /> : <ShellLoading>{t('loading')}</ShellLoading>
  // Only a list route may start loading views before the schema arrives.
  // Opening a card from a loaded list keeps that list mounted.
  if (card && (!data.data || preferences.read.isPending)) return <ShellLoading>{t('loading')}</ShellLoading>
  const draft = section === 'draft'
  const opening = card ? recordOpening(preferences.read.data, object, state, draft) : undefined
  function open(id: string) {
    if (section === 'record' && id === key) return
    const entry = cardEntry(viewSource.current, !card)
    const show = () => void navigate(path + '/record/' + id, { replace: card, state: entry })
    if (requestLeave.current) requestLeave.current(show)
    else show()
  }
  return <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
    {/* Preserve the live window for card navigation but exclude a zero-width view from the tab order. */}
    <div className="@container/pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @max-[1px]/pane:*:invisible">
      <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
        <RecordList dark={dark} csrfToken={csrfToken} schema={data.data} preferences={preferences} kanbanWidth={kanbanWidth} item={item} refresh={refresh} admin={admin} viewSource={viewSource}
          onConfigure={admin ? () => void navigate('/crm/settings/' + object) : undefined}
          onVisibleOrder={section === 'record' ? visibleOrder : undefined} open={open} />
      </Suspense>
    </div>
    {opening && key && data.data && <Card key={section + ':' + opening.origin} opening={opening}
      requestLeave={requestLeave} dark={dark} csrfToken={csrfToken} schema={data.data} id={key} admin={admin} draft={draft}
      previous={index > 0 ? order[index - 1] : undefined} next={index >= 0 ? order[index + 1] : undefined}
      refresh={refresh} onClose={() => void navigate(path, { replace: true })} />}
  </div>
}
