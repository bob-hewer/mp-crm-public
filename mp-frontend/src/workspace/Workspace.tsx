import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { AnimatePresence } from 'motion/react'
import {
  IconActivity, IconAdjustments, IconHome, IconArchive, IconHistory, IconServer, IconBook2, IconBriefcase2, IconDatabase, IconDatabaseExport, IconKey, IconLanguage, IconPlayerPlay, IconBuilding, IconCalendarEvent, IconFolderOpen, IconListCheck,
  IconBolt, IconInbox, IconPalette, IconSettings, IconShield, IconTable, IconUser, IconUserPlus, IconUsers, IconUsersGroup, type Icon,
} from '@tabler/icons-react'
import { Activity, lazy, startTransition, Suspense, useCallback, useEffect, useImperativeHandle, useMemo, useOptimistic, useRef, useState, useTransition, type ReactNode, type RefObject } from 'react'
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router'
import { z } from 'zod'
import type { useEntryPreferences } from '../entry-preferences'
import type { BrowserSession } from '../iam'
import { request, recordDraft, recordRow, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { InterfaceSettings } from '../ui/InterfaceSettings'
import { avatarInitials } from '../record-images'
import { ShellActions } from '../ui/shell/ShellActions'
import { AccountActions, profileAction, SectionRail, ShellAction } from '../ui/shell/ShellChrome'
import { ShellLayout, useShellMenu, type ShellMenuGroup } from '../ui/shell/ShellSidebar'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useShellLabels, type Section } from '../ui/shell/shell-labels'
import { changeSize } from '../ui/shell/shell-theme'
import { resolveShell } from './appearance-model'
import { calendarSourceKey, defaultCalendarSource, taskCalendarSource, type CalendarSource } from './calendar-model'
import { useCalendarFilters } from './useCalendarFilters'
import { WorkspaceStorageContext, useWorkspaceStorage, workspaceStorage } from './workspace-state'
import { destination, sectionPath, type Area } from './section-destinations'
import { cardRoutes, linkedCard, type WorkspaceAddress } from './card-navigation'
import { usePersonalDocument } from './record-view-settings'
import type { CatalogItem } from './schema'
import { catalogQuery, schemaQuery, useAccount, useLabels, useSessionCheck } from './runtime'
import { catalogGlyph } from '../ui/CatalogIcon'
import { colorAccent } from '../ui/catalog-colors'
import { AccountDialog } from './Accounts'
import { cardEntry, PreferencesContext, recordOpening, useWorkspacePreferences, type ViewSource } from './preferences'
import { ListDimensionsProvider, PendingRecordList } from './PendingRecordList'
import { Profile, useProfileAvatar } from './Profile'
import { NotificationBell } from './Personal'
import { Card } from './Card'
import { cardSections, CardSectionsContext } from './card-layout-model'
import { LayoutSettings, LayoutToolbar, WorkspaceLayouts } from './layout-commands'
import { categoryName, useResourceSections } from './useResourceSections'
import { usePlanningLabels } from './planning-labels'
import { NewResourceCategory } from './NewResourceCategory'
import { Tasks } from './Tasks'
import { useAssignmentList, WorkflowAssignmentCard, WorkflowAssignments } from './WorkflowAssignments'
import { useTaskLists } from './task-lists'
import { useTaskMenu } from './TaskListMenu'
import { taskObjects as taskCatalogs } from './task-model'
import { Trash } from './Trash'
import { TrashOverview } from './TrashOverview'
import { useNavigation } from './navigation'
import { SearchProvider } from './WorkspaceSearch'
import { useCatalogUpdates } from './catalog-updates'
import { TagCatalogAdmin } from './tag-catalog'

const Dashboard = lazy(async () => ({ default: (await import('./Dashboard')).Dashboard }))
const WorkspaceCalendar = lazy(async () => ({ default: (await import('./Calendar')).WorkspaceCalendar }))
const ResourceCategoryView = lazy(() => import('./ResourceCategoryView'))
const RecordList = lazy(async () => ({ default: (await import('./RecordList')).RecordList }))
const Builder = lazy(async () => ({ default: (await import('./Builder')).Builder }))
const adminScreens = {
  storage: lazy(async () => ({ default: (await import('./Storage')).Storage })),
  integrations: lazy(async () => ({ default: (await import('./Integrations')).Integrations })),
  backup: lazy(async () => ({ default: (await import('./Backup')).Backup })),
  jobs: lazy(async () => ({ default: (await import('./Jobs')).Jobs })),
  audit: lazy(async () => ({ default: (await import('./Audit')).Audit })),
}
const Settings = lazy(async () => ({ default: (await import('./Settings')).Settings }))
const WorkflowActions = lazy(async () => ({ default: (await import('./Workflows')).WorkflowActions }))
const Workflows = lazy(async () => ({ default: (await import('./Workflows')).Workflows }))
type Props = { session: BrowserSession; appearance: ReturnType<typeof useEntryPreferences> }

const taskObjects = new Set<string>(['Task', ...taskCatalogs])
const planningObjects = new Set(['PlanningResource', 'ResourceSection', 'ResourceWorkingHours', 'Booking', 'Occupancy'])
const identityObjects = new Set(['User', 'Role', 'Group'])
const defaultIcons = new Map<string, Icon>([
  ['Deal', IconBriefcase2], ['Contact', IconUsers], ['Company', IconBuilding], ['Project', IconFolderOpen],
  ['Task', IconListCheck], ['TaskList', IconUsersGroup], ['TaskFolder', IconFolderOpen],
  ['PlanningResource', IconCalendarEvent], ['ResourceSection', IconFolderOpen],
])
const iconFor = (item: CatalogItem) => catalogGlyph(item.icon) ?? defaultIcons.get(item.object) ?? IconTable
const pluralName = (item: CatalogItem) => item.pluralLabel || item.label || item.object

function AccountMenu({ appearance, account, close, onSignOut }: Pick<Props, 'appearance'> & {
  account: ReturnType<typeof useAccount>; close: () => void; onSignOut: () => void
}) {
  const { dark } = appearance
  const { i18n, input } = useLabels(dark)
  const labels = useShellLabels(appearance.locale)
  const { profile, failed, logout } = account
  return <>
    {failed ? <>
      <Alert tone="error" dark={dark} title={i18n._('auth.profileFailed')} />
      <ButtonControl label={i18n._('auth.retry')} appearance={input} disabled={profile.isFetching || logout.isPending}
        onClick={() => void profile.refetch()} />
    </> : profile.data ? <span className="truncate font-semibold text-content">{profile.data.name || profile.data.login}</span>
      : <ShellLoading>{i18n._('auth.profileLoading')}</ShellLoading>}
    <AccountActions t={labels} dark={dark} profile={<>
      <Link to="/crm/profile" className={profileAction} onClick={close}>
        <IconUser className="size-icon-md" />{labels('profile')}
      </Link>
      <LayoutSettings close={close} />
    </>} preferences={<InterfaceSettings {...appearance} />}
      error={logout.isError && <Alert tone="error" dark={dark} title={i18n._('auth.signOutFailed')} />}
      pending={logout.isPending} onSignOut={onSignOut} />
  </>
}

export default function Workspace(props: Props) {
  const { subjectId } = props.session
  const storage = useMemo(() => workspaceStorage(subjectId), [subjectId])
  return <WorkspaceStorageContext.Provider value={storage}><WorkspaceContent {...props} /></WorkspaceStorageContext.Provider>
}

// Keep all query data, mutations and open sockets inside the authenticated route.
// Keep disclosure drafts alive across cards without rendering the entire shell
// on every click, while the panel is animating.
function CardSectionsProvider({ preferences, children }: {
  preferences: ReturnType<typeof useWorkspacePreferences>; children: React.ReactNode
}) {
  const sections = usePersonalDocument('cardSections', cardSections, preferences)
  return <CardSectionsContext value={sections}>{children}</CardSectionsContext>
}

function WorkspaceContent({ session, appearance }: Props) {
  const { dark, locale } = appearance
  const { csrfToken, subjectId } = session
  useCatalogUpdates(subjectId)
  const route = useParams<'object' | 'section' | 'key'>()
  const location = useLocation()
  const { pathname, search, hash, state } = location
  const storage = useWorkspaceStorage()
  const navigate = useNavigate()
  const [switching, switchPage] = useTransition()
  const client = useQueryClient()
  const { i18n, t, action, problem } = useLabels(dark)
  const labels = useShellLabels(locale)
  const preferences = useWorkspacePreferences(subjectId, csrfToken)
  // The workspace can arrive before the independently loaded theme.
  const admin = preferences.read.data?.canManage === true || appearance.admin
  const { interfaceMode, accentColor, kanbanColumnWidth } = preferences.values
  const menu = useShellMenu(interfaceMode, preferences.values.sidebarCollapsed)
  const shell = useMemo(() => resolveShell(appearance.snapshot, accentColor), [appearance.snapshot, accentColor])
  const [menuWidth, setMenuWidth] = useState<number>()
  const calendarPreferences = useCalendarFilters(preferences)
  // Keep the write queue alive across row, layout and object changes.
  const hidden = calendarPreferences.current?.hidden ?? []
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const [accounts, showAccounts] = useState(false)
  const openingKey = useRef<string>(undefined)
  const viewSource = useRef<ViewSource>('table')
  const account = useAccount(session)
  const profile = account.failed ? undefined : account.profile.data
  const avatar = useProfileAvatar(subjectId, !!profile)
  const accountAvatar = { src: profile && avatar.data?.value?.image.small, initials: profile ? avatarInitials(profile.name || profile.login) : '' }
  const requestLeave = useRef<(proceed: () => void) => void>(null)
  const backgroundLeave = useRef<(proceed: () => void) => void>(null)
  useSessionCheck()
  const { closeOverlay } = menu
  useEffect(() => {
    closeOverlay()
    showAccounts(false)
    setFailed(false)
    openingKey.current = undefined
  }, [pathname, closeOverlay])
  const result = useQuery(catalogQuery(subjectId, locale))
  const grants = preferences.read.data?.adminActions
  const allowed = (resource: keyof NonNullable<typeof grants>, action: 'read' | 'create' | 'update') =>
    admin || grants?.[resource]?.includes(action) === true
  // The server also filters the object catalog. Older workspace snapshots have
  // no module hints, so use only modules represented in the returned catalog.
  const crmEnabled = allowed('crm', 'read') || !grants && !!result.data?.items.some(item =>
    !taskObjects.has(item.object) && !planningObjects.has(item.object) && !identityObjects.has(item.object))
  const tasksEnabled = allowed('tasks', 'read') || !grants && !!result.data?.items.some(item =>
    taskObjects.has(item.object) || planningObjects.has(item.object))
  const items = useMemo(() => (result.data?.items ?? []).filter(({ object }) =>
    identityObjects.has(object) || (taskObjects.has(object) || planningObjects.has(object) ? tasksEnabled : crmEnabled)),
  [result.data, crmEnabled, tasksEnabled])
  const taskMenu = (key: string) => taskObjects.has(key) || planningObjects.has(key)
  const service = (object: string) => items.some(item => item.object === object && item.serviceOnly)
  const { page, cards } = cardRoutes(route, state, service, items.some(item => item.object === 'Task'))
  const { object, section, key: routeKey } = page
  // Keep the most recent docked card in place under a dialog. Hiding it
  // would resize the source list and make it reflow on every relation click.
  const panelIndex = cards.reduce((panel, address, index) => {
    const entry = index === cards.length - 1 ? state : address
    const opening = recordOpening(preferences.read.data, address.object, entry, address.section === 'draft')
    return opening.mode === 'dialog' ? panel : index
  }, -1)
  // Specialized task and resource screens still need the authorized catalog.
  // A personal menu or a saved display cannot turn a service into a directory.
  const standalone = useMemo(() => items.filter(item => !item.serviceOnly), [items])
  const visible = standalone.filter(item => item.navigation)
  const trash = object === 'trash'
  // Trash is a recovery surface. A service object can be restored without
  // making its standalone directory available in the workspace.
  const canBrowseTrash = (item: CatalogItem) => item.object !== 'User' && item.actions.includes('read')
  const trashItems = trash ? items.filter(canBrowseTrash) : []
  const current = trash ? trashItems.find(item => item.object === section) : items.find(item => item.object === object)
  const tasks = items.find(item => item.object === 'Task')
  const taskScope = section === 'digest' ? 'inbox' : section ?? 'inbox'
  const inInbox = object === 'tasks' && taskScope === 'inbox'
  const assignmentID = inInbox && z.guid().safeParse(routeKey).data
  // Assignment access follows the workflow. It does not grant list, calendar or Task record access.
  const assignments = useAssignmentList(result.isSuccess && (inInbox || !tasks && preferences.read.isSuccess), !inInbox)
  const hasAssignments = !!assignments.rows.length || assignments.query.hasNextPage
  const taskDirectory = visible.find(item => taskMenu(item.object))?.object
  const taskHome = tasks || hasAssignments ? 'tasks' : taskDirectory
  const available: Section[] = []
  if (crmEnabled) available.push('crm')
  if (taskHome) available.push('tasks')
  if (crmEnabled || tasks || taskDirectory) available.push('calendar')
  const calendar = object === 'calendar' && available.includes('calendar')
  const AdminScreen = object && Object.hasOwn(adminScreens, object) ? adminScreens[object as keyof typeof adminScreens] : undefined
  const canVisit = (id: string) => {
    switch (id) {
      case 'User': return allowed('users', 'read')
      case 'Role': case 'Group': return allowed('roles', 'read')
      case 'audit': return allowed('audit', 'read')
      case 'storage': return allowed('storage', 'read') || allowed('storage', 'update')
      case 'jobs': return allowed('jobs', 'read') || allowed('jobs', 'create') || allowed('jobs', 'update')
      case 'integrations': return allowed('apiKeys', 'read') || allowed('apiKeys', 'create')
      case 'workflow-actions': return allowed('actions', 'read') || allowed('actions', 'create')
      case 'settings': case 'catalogs': case 'metadata': case 'localization': return allowed('metadata', 'read')
      default: return admin
    }
  }
  const isSetting = (key: string) => Object.hasOwn(adminScreens, key) ||
    ['settings', 'general', 'profile', 'preferences', 'workflows', 'workflow-actions', 'User', 'Role', 'Group'].includes(key)
  const settings = isSetting(object ?? '')
  const setting = (key: string) => i18n._('settings.' + key)
  const inTasks = object === 'tasks' || !!object && taskMenu(object)
  const selected: Section = calendar ? 'calendar' : inTasks ? 'tasks' : 'crm'
  const taskNavigation = useTaskMenu({ dark, csrfToken, preferences, catalog: items, go })
  const lists = useTaskLists(!!tasks && (inTasks || calendar), csrfToken,
    items.some(item => item.object === 'TaskList'), items, taskNavigation.crm, inTasks)
  const { t: planning } = usePlanningLabels(dark)
  const [creatingCategory, setCreatingCategory] = useState(false)
  const categoryItem = items.find(item => item.object === 'ResourceSection' && (item.navigation || item.serviceOnly))
  const resourceItem = items.find(item => item.object === 'PlanningResource')
  const categories = useResourceSections(csrfToken, inTasks && !!categoryItem && !!resourceItem)
  const categoryRoute = object === 'ResourceSection' && section === 'category' && !!routeKey && !!resourceItem && !!categoryItem
  const category = categoryRoute && !categories.isError ? categories.data?.get(routeKey) : undefined
  const categoryPath = (id: string) => '/ResourceSection/category/' + id
  // The Task schema supplies the fields, but a list is the actual source.
  // CRM lists can have scheduled tasks even when the owner has no date field.
  const calendarItems = items.filter(item => item === tasks || !item.serviceOnly && !taskMenu(item.object) && !identityObjects.has(item.object))
  const sources = useQueries({ queries: calendar ? calendarItems.map(item => schemaQuery(subjectId, item.object, locale)) : [] })
  const calendars: CalendarSource[] = sources.flatMap(({ data }, index): CalendarSource[] => {
    if (!data) return []
    const item = calendarItems[index]
    if (item === tasks) return lists.lists.flatMap(({ id, label, color, icon }) =>
      taskCalendarSource(data, id) ? [{ schema: data, label, color, icon, taskScope: id }] : [])
    if (!defaultCalendarSource(data)) return []
    return [{ schema: data, label: pluralName(item), color: item.color, icon: item.icon }]
  })
  const crm = crmEnabled ? visible.filter(item => !taskMenu(item.object)) : []
  const navigation = useNavigation({ preferences, items: crm, current: object, go, iconFor, label: labels('objects'),
    enabled: crmEnabled && !inTasks && !settings && !calendar && !trash, dark })
  const first = !preferences.read.isPending && !result.error ? navigation.first : undefined
  const home = crmEnabled ? first?.object ?? 'dashboard' : taskHome

  function leaveCard(proceed: () => void) {
    if (requestLeave.current) requestLeave.current(proceed)
    else proceed()
  }
  function visit(path: string, entry?: ReturnType<typeof cardEntry>) {
    closeOverlay()
    switchPage(() => navigate('/crm' + path, { state: entry }))
  }
  function go(path: string, entry?: ReturnType<typeof cardEntry>) {
    if ('/crm' + path === pathname + search + hash) closeOverlay()
    else leaveCard(() => visit(path, entry))
  }
  const area: Area = settings ? 'settings' : trash ? 'trash' : selected
  function resolve(area: Area, target: z.infer<typeof destination>) {
    return sectionPath(area, target, {
      objectArea: name => {
        if (!standalone.some(item => item.object === name) && !(name === categoryItem?.object && target.section === 'category')) return
        if (identityObjects.has(name)) return canVisit(name) ? 'settings' : undefined
        return taskMenu(name) ? 'tasks' : 'crm'
      },
      setting: id => isSetting(id) && (['general', 'preferences', 'profile', 'workflows'].includes(id) || canVisit(id)),
      trash: id => items.some(item => item.object === id && canBrowseTrash(item)),
      tasks: !!tasks, taskSource: id => standalone.some(item => item.object === id && item.tasksEnabled),
    })
  }
  const ready = !!result.data && !!preferences.read.data
  useEffect(() => {
    if (!object || !ready || cards.length || section === 'draft' || section === 'trash') return
    // A card reached from a calendar, task inbox or related record must not
    // replace the last independently visited screen in another section.
    if (section === 'record' && ['taskList', 'calendar', 'relation', 'notification', 'search'].includes(state?.cardSource)) return
    const params = new URLSearchParams(search)
    const target = destination.safeParse({ object, section, key: routeKey,
      edit: object === 'workflow-actions' ? params.get('edit') ?? undefined : undefined,
      pipelineObject: object === 'workflows' ? params.get('pipelineObject') ?? undefined : undefined })
    if (target.success && resolve(area, target.data)) storage.write('section.' + area, target.data)
  }, [storage, area, object, section, routeKey, search, state, ready, result.data, grants, admin, cards.length])
  function showSection(key: Area) {
    const target = key === 'crm' ? home : key === 'tasks' ? taskHome : key === 'settings' ? 'general' : key
    const previous = key !== area && storage.read('section.' + key, destination)
    const path = previous && resolve(key, previous)
    if (path) go(path)
    else if (target) go('/' + target)
  }
  function open(name: string, id: string) {
    go('/' + name + '/record/' + id, linkedCard(category ? 'relation' : calendar ? 'calendar' : object === 'tasks' ? 'taskList' : 'other', location))
  }

  const groups: ShellMenuGroup[] = []
  if (trash) {
    for (const [label, entries] of [
      [labels('crm'), trashItems.filter(item => !taskMenu(item.object) && !identityObjects.has(item.object))],
      [labels('tasks'), trashItems.filter(item => taskMenu(item.object))],
      [labels('settings'), trashItems.filter(item => identityObjects.has(item.object))],
    ] as const) {
      if (entries.length) groups.push({ label, items: entries.map(item => ({
        id: item.object, label: pluralName(item), icon: iconFor(item), color: colorAccent(item.color), select: () => go('/trash/' + item.object),
      })) })
    }
  } else if (settings) {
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
    for (const isTask of [false, true]) {
      const entries = preferences.read.isPending ? [] : calendars.filter(source => !!source.taskScope === isTask)
      if (entries.length) groups.push({
        label: labels(isTask ? 'lists' : 'objects'),
        items: entries.map(source => {
          const id = calendarSourceKey(source)
          return { id, label: source.label, icon: catalogGlyph(source.icon) ?? defaultIcons.get(source.schema.object) ?? IconCalendarEvent,
            color: colorAccent(source.color), checked: !hidden.includes(id),
            select: () => calendarPreferences.setDraft({ ...calendarPreferences.current,
              hidden: hidden.includes(id) ? hidden.filter(key => key !== id) : [...hidden, id] }),
          }
        }),
      })
    }
  } else {
    if (inTasks && tasks) groups.push(...taskNavigation.groups(lists))
    else if (inInbox || inTasks && hasAssignments) groups.push({
      id: 'task-filters', label: i18n._('tasks.Task'),
      items: [{ id: 'inbox', label: i18n._('tasks.inbox'), icon: IconInbox, select: () => go('/tasks/inbox') }],
    })
    if (inTasks && categoryItem && resourceItem) {
      const entries: ShellMenuGroup['items'] = [...(categories.data?.values() ?? [])].map(row => ({
        id: categoryPath(row.id), label: categoryName(row), icon: IconFolderOpen, select: () => go(categoryPath(row.id)),
      }))
      groups.push({
        id: 'resourceCategories', label: planning('resources'), items: entries,
        add: categoryItem.actions.includes('create') ?
          { label: planning('newCategory'), onClick: () => setCreatingCategory(true) } : undefined,
      })
    }
    if (!inTasks && crmEnabled) groups.push({
      id: 'dashboard', label: labels('crm'),
      items: [{ id: 'dashboard', label: i18n._('dashboard.home'), icon: IconHome, select: () => go('/dashboard') }],
    }, ...navigation.groups)
    else if (inTasks && tasksEnabled && visible.some(item => taskMenu(item.object))) groups.push({
      label: labels('objects'),
      items: visible.filter(item => taskMenu(item.object)).map(item => ({
        id: item.object, label: pluralName(item), icon: iconFor(item), color: colorAccent(item.color),
        select: () => go('/' + item.object),
      })),
    })
  }
  const createItem = categoryRoute ? category && resourceItem : object === 'tasks' ? tasks : current
  async function create(values?: RecordValues) {
    if (!createItem || opening) return
    const name = createItem.object
    const origin = category ? 'relation' : object === 'tasks' ? 'taskList' : viewSource.current
    setFailed(false)
    setOpening(true)
    try {
      openingKey.current ??= crypto.randomUUID()
      const key = openingKey.current
      const path = 'records/' + name + '/drafts'
      const preset: RecordValues = { ...values }
      if (category) {
        const { fields } = await client.fetchQuery(schemaQuery(subjectId, name, locale))
        if (!fields.section?.create) throw new Error()
        preset.sectionId = category.id
        if (fields.kind?.create && category.ruleStates?.kind?.visible !== false && typeof category.values.kind === 'string') {
          preset.kind = category.values.kind
        }
        if (fields.capacity?.create) preset.capacity = 1
        if (fields.timeZone?.create && preferences.values.timeZone) preset.timeZone = preferences.values.timeZone
        if (fields.showInCalendar?.create && category.ruleStates?.requiresPresence?.visible !== false) {
          preset.showInCalendar = category.values.requiresPresence !== false
        }
      }
      const result = await request(path, { method: 'POST', csrfToken, idempotencyKey: key })
      const { id } = recordRow.pick({ id: true }).parse(result)
      if (category || values) {
        const { revision } = recordDraft.parse(result)
        recordDraft.parse(await request(path + '/' + id, { method: 'PATCH', csrfToken, body: { revision, values: preset } }))
      }
      if (openingKey.current === key) visit('/' + name + '/draft/' + id,
        category || object === 'tasks' || cards.length ? linkedCard(origin, location) : cardEntry(origin))
    } catch { setFailed(true) } finally { setOpening(false) }
  }
  const nestedSetting = object === 'settings' && ['catalogs', 'transfer', 'metadata', 'localization'].includes(section ?? '')
  const currentPage = trash || nestedSetting ? section : object
  const directory = current && identityObjects.has(current.object)
  const showList = !current?.serviceOnly && (!directory || canVisit(current.object))
  const activeSetting = settings ? groups.flatMap(group => group.items).find(entry => entry.id === currentPage) : undefined
  const pageTitle = category ? categoryName(category) : activeSetting?.label || current && pluralName(current) ||
    (object === 'dashboard' ? i18n._('dashboard.title') : object === 'settings' ? t('builder') : object === 'tasks'
      ? lists.items.find(item => item.id === taskScope)?.label ?? labels('tasks') : labels(trash ? 'trash' : selected))
  const canCreate = !trash && createItem?.actions.includes('create')
  function startCreate(preset?: RecordValues) {
    leaveCard(() => void create(preset))
  }
  const createAction = canCreate ? <ShellActions context={{ t: labels, dark }} creating={opening}
    createLabel={category ? planning('newResource') : t('new')}
    onCreate={() => startCreate()} /> : undefined
  const screen = { dark, csrfToken }
  const assigned = inInbox && (hasAssignments || assignments.query.isError)
    ? <WorkflowAssignments dark={dark} list={assignments} open={id => go('/tasks/inbox/' + id)} /> : undefined
  const rail = <SectionRail t={labels} section={settings || trash ? undefined : selected} onSection={showSection}
    available={available}>
    <NotificationBell {...screen} labels={labels} ready={!!preferences.read.data} />
    <ShellAction action="help" t={labels}>{labels('customize')}</ShellAction>
    <ShellAction action="trash" t={labels} active={trash} onClick={() => showSection('trash')} />
    <ShellAction action="settings" t={labels} active={settings} onClick={() => showSection('settings')} />
  </SectionRail>
  function selectObject(key?: string) { go('/settings' + (key ? '/' + key : '')) }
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
    <WorkspaceLayouts csrfToken={csrfToken} admin={admin} avatar={accountAvatar} suspended={switching} navigation={navigation.commands}>
    <CardSectionsProvider preferences={preferences}>
    <SearchProvider dark={dark} csrfToken={csrfToken} items={items} requestLeave={leaveCard}>
    <TagCatalogAdmin value={admin}>
    <ShellLayout locale={locale} settings={shellSettings} dark={dark} menu={menu} rail={rail}
      sidebar={{
        t: labels, current: category ? categoryPath(category.id) : object === 'tasks' ? taskScope : currentPage, groups,
        setWidth,
        account: { name: profile?.name || profile?.login || labels('account'), avatar: accountAvatar,
          toolbar: <LayoutToolbar dark={dark} />,
          content: close => <AccountMenu account={account} appearance={appearance} close={close}
            onSignOut={() => leaveCard(() => account.logout.mutate())} /> },
      }}>
      <h1 className="sr-only" aria-current="page">{pageTitle}</h1>
      {inTasks && taskNavigation.content}
      {calendar && lists.isError && <Alert dark={dark} tone="error" title={problem(lists.error)} onClick={() => void lists.refetch()} />}
      {creatingCategory && inTasks && categoryItem?.actions.includes('create') &&
        <NewResourceCategory {...screen} close={() => setCreatingCategory(false)} done={id => {
          setCreatingCategory(false)
          go(categoryPath(id))
        }} />}
      {accounts && admin && <AccountDialog {...screen} close={() => showAccounts(false)} />}
      {(navigation.commands?.editing || !settings && !calendar && !inTasks && !trash) && navigation.error && <>
        <Alert dark={dark} tone="error" title={navigation.error} />
        {navigation.reload && <ButtonControl label={i18n._('navigation.reload')} appearance={action}
          disabled={preferences.read.isFetching} onClick={navigation.reload} />}
      </>}
      {failed && <Alert dark={dark} tone="error" title={t('error')} />}
      {/* The router can keep the previous page painted while its replacement
          loads. Only the shell should accept input during that interval. */}
      <div className="workspace-content relative flex min-h-0 min-w-0 flex-1 overflow-hidden" inert={switching} aria-busy={switching}>
        <div aria-hidden className="workspace-progress pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 overflow-hidden">
          <div className="h-full w-1/4 rounded-full bg-accent" />
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          {result.isError ? <><Alert dark={dark} tone="error" title={problem(result.error)} />
            <ButtonControl label={t('reload')} appearance={action} onClick={() => void result.refetch()} /></> :
            !result.data || (!object && preferences.read.isPending) ? <ShellLoading>{t('loading')}</ShellLoading> :
            !object && home ? <Navigate replace to={'/crm/' + home + search + hash} /> :
            current && !trash && section === 'trash' ? <Navigate replace to={'/crm/trash/' + current.object + search + hash} /> :
            trash && !section ? <TrashOverview dark={dark} items={trashItems} labels={labels} /> :
            object === 'dashboard' && crmEnabled ?
              <Dashboard {...screen} preferences={preferences} items={standalone} open={open}
                emptyActions={!first && canVisit('settings') && <div className="flex flex-wrap justify-center gap-2">
                  <ButtonControl label={t('builder')} appearance={action} onClick={() => selectObject()} />
                  {admin && <ButtonControl label={i18n._('backup.title')} appearance={action} onClick={() => go('/backup')} />}
                </div>} /> :
            object === 'profile' ? <Profile dark={dark} account={account} session={session} /> :
            object === 'workflows' && (!section || allowed('automations', 'read')) ?
              <Workflows {...screen} admin={admin} items={standalone} workflowKey={section}
                canRead={allowed('automations', 'read')} canCreate={allowed('automations', 'create')}
                canUpdate={allowed('automations', 'update')} canPublish={allowed('triggers', 'update')}
                canWebhook={allowed('webhooks', 'update')} canAddAction={allowed('actions', 'create')}
                canEditAction={allowed('actions', 'update')} /> :
            object === 'navigation' ? <Navigate replace to="/crm" /> :
            AdminScreen && object && canVisit(object) ?
              <AdminScreen {...screen} onRestored={onRestored} admin={admin}
                canCreate={allowed(object === 'jobs' ? 'jobs' : 'apiKeys', 'create')}
                canRead={object === 'storage' || object === 'jobs' ? allowed(object, 'read') :
                  object === 'integrations' ? allowed('apiKeys', 'read') : admin}
                canManage={object === 'storage' || object === 'jobs' ? allowed(object, 'update') :
                  object === 'integrations' ? allowed('apiKeys', 'update') : admin} /> :
            object === 'workflow-actions' && canVisit(object) ?
              <WorkflowActions {...screen} admin={admin} items={standalone} canRead={allowed('actions', 'read')}
                canReadGraph={allowed('automations', 'read')}
                canCreate={allowed('actions', 'create')} canUpdate={allowed('actions', 'update')} /> :
            object === 'general' || object === 'preferences' ?
              <Settings key={object} csrfToken={csrfToken} general={object === 'general'} appearance={appearance} preferences={preferences} /> :
            object === 'settings' && canVisit(currentPage ?? 'settings') ? <div className="flex-1 overflow-auto p-3">
              <Builder {...screen} onRestored={onRestored} admin={admin} canManage={allowed('metadata', 'update')} object={section} onSelect={selectObject}
                onPublished={() => client.invalidateQueries({ queryKey: ['crm'] })}
                onCreated={key => void navigate('/crm/settings/' + key, { replace: true })} /></div> :
            object === 'tasks' && tasks ? <>
              {lists.isError && <Alert dark={dark} tone="error" title={problem(lists.error) + ' · ' + t('retry')} onClick={() => void lists.refetch()} />}
              <Tasks key={taskScope} {...screen} assignments={assigned} createAction={createAction} scope={taskScope} open={id => open('Task', id)}
                weekStart={taskNavigation.weekStart} boardRequested={taskNavigation.boardTarget === taskScope}
                onBoardOpened={taskNavigation.clearTarget} catalog={items} preferences={preferences} />
            </> : inInbox ? <div className="shell-inset shell-inset-top flex min-h-0 flex-1 flex-col gap-2">
              {assigned ?? (assignments.query.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
                <p role="status" className="py-6 text-center text-muted">{i18n._('workflows.noTasks')}</p>)}
            </div> : calendar ? <>
              {!!sourceErrors.length && <Alert dark={dark} tone="error" title={problem(sourceErrors[0].error) + ' · ' + t('retry')}
                onClick={() => sourceErrors.forEach(item => void item.refetch())} />}
              {preferences.read.isPending || sources.some(item => item.isPending) ? <ShellLoading>{t('loading')}</ShellLoading> :
                <WorkspaceCalendar {...screen} available={calendars} open={open} settings={calendarPreferences.current ?? {}}
                  update={calendarPreferences.setDraft} failure={calendarPreferences.failure ?? preferences.read.error}
                  reload={calendarPreferences.reload} />}
            </> :
            categoryRoute ? categories.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
              categories.isError ? <><Alert dark={dark} tone="error" title={problem(categories.error)} />
                <ButtonControl label={t('retry')} appearance={action} onClick={() => void categories.refetch()} /></> :
              !category ? <Alert dark={dark} tone="warning" title={t('denied')} /> :
              <ResourceCategoryView key={category.id} {...screen} category={category} open={open}
                createAction={createAction} /> :
            directory && preferences.read.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
            current?.serviceOnly && !trash && tasks ? <Navigate replace to="/crm/tasks/all" /> :
            current && (trash || !current.serviceOnly && (showList || section === 'record')) ?
              <ListDimensionsProvider>
                <ObjectPage key={current.object} tasksEnabled={!!tasks && (current.object === 'Task' || !!current.tasksEnabled)} catalogRevision={result.data.revision} {...screen} viewSource={viewSource} showList={showList}
                  address={page} covered={!!cards.length} keepPanel={panelIndex < 0} createAction={createAction}
                  requestLeave={cards.length ? backgroundLeave : requestLeave}
                  createInLane={canCreate && !opening ? startCreate : undefined}
                  preferences={preferences} kanbanWidth={kanbanColumnWidth} subjectId={subjectId} admin={admin} item={current} />
              </ListDimensionsProvider> :
            <div className="m-auto grid justify-items-center gap-3 text-muted">
              <p>{object || section ? t('denied') : t('noObjects')}</p>
              {!object && canVisit('settings') && <ButtonControl label={t('builder')} appearance={action} onClick={() => selectObject()} />}
            </div>}
        </Suspense>
        </div>
        {result.isSuccess && assignmentID && <WorkflowAssignmentCard {...screen} key={assignmentID} id={assignmentID}
          close={() => navigate('/crm/tasks/inbox', { replace: true })} />}
        {result.data && !result.isError && <AnimatePresence>{cards.map((address, index) => {
          const item = items.find(entry => entry.object === address.object)
          const covered = index < cards.length - 1
          const close = () => state?.cardTrail ? navigate(-1) : navigate('/crm/tasks/all', { replace: true })
          if (!item) return <div key={index} className="m-auto">
            <Alert dark={dark} tone="warning" title={t('denied')} />
            <ButtonControl label={t('close')} appearance={action} onClick={close} />
          </div>
          return <Activity key={index + ':' + item.object} mode={covered && index !== panelIndex ? 'hidden' : 'visible'}>
            <ObjectPage {...screen} item={item} catalogRevision={result.data.revision}
              tasksEnabled={!!tasks && (item.object === 'Task' || !!item.tasksEnabled)}
              address={address} covered={covered} close={close} showList={false} viewSource={viewSource}
              requestLeave={covered ? backgroundLeave : requestLeave}
              preferences={preferences} kanbanWidth={kanbanColumnWidth} subjectId={subjectId} admin={admin} />
          </Activity>
        })}</AnimatePresence>}
      </div>
    </ShellLayout>
    </TagCatalogAdmin>
    </SearchProvider>
    </CardSectionsProvider>
    </WorkspaceLayouts>
  </FieldSet></PreferencesContext.Provider>
}

type CardTarget = { id: string; opening: ReturnType<typeof recordOpening> }

// Start the actual card session in the click update, without waiting for the
// router to reconcile the whole workspace. The next location takes ownership
// of the same keyed session, including its subscriptions and permissions.
function CardOutlet({ start, children }: {
  start: RefObject<((target: CardTarget) => void) | null>
  children: (target?: CardTarget) => ReactNode
}) {
  // Back can restore the original location key before the route commits.
  // Limit the preview to the opening transition so it cannot outlive it.
  const [pending, setPending] = useOptimistic<CardTarget | undefined>(undefined)
  useImperativeHandle(start, () => setPending, [setPending])
  return <AnimatePresence>{children(pending)}</AnimatePresence>
}

function ObjectPage({ tasksEnabled, catalogRevision, preferences, kanbanWidth, subjectId, csrfToken, item, admin, dark, viewSource, showList, createAction, createInLane, requestLeave, address, covered, keepPanel, close }: {
  address: Partial<WorkspaceAddress>
  covered?: boolean
  keepPanel?: boolean
  close?: () => void
  tasksEnabled: boolean
  catalogRevision: string
  createAction?: React.ReactNode
  createInLane?: (preset: RecordValues) => void
  requestLeave: RefObject<((proceed: () => void) => void) | null>
  showList: boolean
  preferences: ReturnType<typeof useWorkspacePreferences>
  viewSource: RefObject<ViewSource>
  kanbanWidth: number; subjectId: string; csrfToken: string; item: CatalogItem; admin: boolean; dark: boolean
}) {
  const { object: route, section, key } = address
  const location = useLocation()
  const state = covered ? address : location.state
  const { object } = item
  const path = '/crm/' + object
  const navigate = useNavigate()
  const client = useQueryClient()
  const { t, i18n, action, problem } = useLabels(dark)
  const data = useQuery(schemaQuery(subjectId, object, i18n.locale))
  const [{ ids: order, versions }, setOrder] = useState<{ ids: string[]; versions?: number[] }>({ ids: [] })
  const visibleOrder = useCallback((ids: string[], versions?: number[]) => {
    setOrder(current => current.ids.length === ids.length && current.ids.every((id, index) =>
      ids[index] === id && current.versions?.[index] === versions?.[index]) ? current : { ids, versions })
  }, [])
  const listPane = useRef<HTMLDivElement>(null)
  const startCard = useRef<((target: CardTarget) => void) | null>(null)
  const refreshing = useRef<Promise<void> | undefined>(undefined)
  const refresh = () => {
    // The list and the card can receive the same resync. Join their refresh
    // so neither reader restarts on a cancelled schema request.
    refreshing.current ??= Promise.all([
      client.invalidateQueries({ queryKey: ['web', 'iam', 'auth'] }),
      client.invalidateQueries({ queryKey: ['crm'] }),
    ]).then(() => { refreshing.current = undefined })
    return refreshing.current
  }
  if (data.isError) return <><Alert dark={dark} tone="error" title={problem(data.error)} />
    {close && <ButtonControl label={t('close')} appearance={action} onClick={close} />}
    <ButtonControl label={t('reload')} appearance={action} onClick={refresh} /></>
  const trash = route === 'trash'
  const card = (section === 'record' || section === 'draft') && z.guid().safeParse(key).success
  if (section && !card && !trash) return <Navigate replace to={path} />
  if (trash) return data.data ? <Trash key={catalogRevision} dark={dark} csrfToken={csrfToken} schema={data.data} item={item} admin={admin} /> : <ShellLoading>{t('loading')}</ShellLoading>
  // Only a list route may start loading views before the schema arrives.
  // Opening a card from a loaded list keeps that list mounted.
  if (card && (!data.data || preferences.read.isPending)) return <ShellLoading>{t('loading')}</ShellLoading>
  const draft = section === 'draft'
  const opening = card ? recordOpening(preferences.read.data, object, state, draft) : undefined
  function open(id: string) {
    if (section === 'record' && id === key) return
    const entry = cardEntry(viewSource.current, !card)
    const show = () => startTransition(() => {
      if (!card && !covered && versions?.[order.indexOf(id)] !== undefined) {
        const opening = recordOpening(preferences.read.data, object, entry, false)
        if (opening.mode === 'panel') startCard.current?.({ id, opening })
      }
      void navigate(path + '/record/' + id, { replace: card || covered, state: entry })
    })
    if (requestLeave.current) requestLeave.current(show)
    else show()
  }
  const { read, save } = preferences
  const base = read.data
  const cardExpanded = base?.personal.values.cardExpanded
  function editor(target?: CardTarget) {
    const id = target?.id ?? key
    const policy = target?.opening ?? opening
    if (!id || !policy || !data.data) return null
    const index = draft ? -1 : order.indexOf(id)
    return <Card tasksEnabled={tasksEnabled} covered={covered}
      defaultSize={{
        expanded: typeof cardExpanded === 'boolean' ? cardExpanded : policy.mode === 'expanded',
        change: base && !save.isPending ? expanded => save.mutate({
          base, layer: 'personal', patch: { cardExpanded: expanded },
        }, { onError: () => { void read.refetch() } }) : undefined,
        error: save.isError && save.variables.patch.cardExpanded !== undefined ? save.error : undefined,
      }}
      requestLeave={requestLeave} dark={dark} csrfToken={csrfToken} schema={data.data} id={id} admin={admin} draft={draft}
      rowVersion={index >= 0 ? versions?.[index] : undefined}
      previous={index > 0 ? order[index - 1] : undefined} next={index >= 0 ? order[index + 1] : undefined}
      canReadRoles={!!preferences.read.data?.adminActions?.roles?.includes('read')} opening={policy}
      refresh={refresh} onClose={close ?? (() => void navigate(showList ? path : '/crm', { replace: true }))} />
  }
  if (!showList) return editor()
  return <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
    {/* Preserve the live window for card navigation but exclude a zero-width view from the tab order. */}
    {showList && <div ref={listPane} className="@container/pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @max-[1px]/pane:*:invisible">
      <Suspense fallback={<PendingRecordList item={item} schema={data.data} admin={admin} createAction={createAction} dark={dark} />}>
        {/* Restart the list on publication without discarding the card's local draft. */}
        <RecordList catalogRevision={catalogRevision} panelOpen={opening?.mode === 'panel'} createAction={createAction} dark={dark} csrfToken={csrfToken} schema={data.data} preferences={preferences} kanbanWidth={kanbanWidth} item={item} refresh={refresh} admin={admin} viewSource={viewSource}
          listPane={listPane} createInLane={createInLane} openRecordId={section === 'record' ? key : undefined}
          onConfigure={admin ? () => void navigate('/crm/settings/' + object) : undefined}
          onVisibleOrder={visibleOrder} open={open} />
      </Suspense>
    </div>}
    <Activity mode={covered && !(keepPanel && opening?.mode !== 'dialog') ? 'hidden' : 'visible'}>
      <CardOutlet start={startCard}>{editor}</CardOutlet>
    </Activity>
  </div>
}
