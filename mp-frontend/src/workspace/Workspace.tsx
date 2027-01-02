import { cn } from 'cn'
import { buttonVariants } from '../components/ui/button'
import { keepPreviousData, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { AnimatePresence } from 'motion/react'
import {
  IconBriefcase2, IconBuilding, IconCalendarEvent, IconFolderOpen, IconHome, IconInbox, IconListCheck,
  IconTable, IconUser, IconUsers, IconUsersGroup, type Icon,
} from '@tabler/icons-react'
import { lazy, startTransition, Suspense, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useOptimistic, useRef, useState, useTransition, type ReactNode, type RefObject } from 'react'
import { Link, Navigate, useLocation, useNavigate, useNavigationType, useParams, type NavigateOptions } from 'react-router'
import { z } from 'zod'
import type { useEntryPreferences } from '../entry-preferences'
import type { BrowserSession } from '../iam'
import { request, recordDraft, recordRow, RecordRequestError, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CardVisibility } from '../ui/card/CardFrame'
import { CalendarLocaleContext } from '../ui/calendar-values'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { InterfaceSettings } from '../ui/InterfaceSettings'
import { avatarInitials } from '../record-images'
import { AboutAction } from '../ui/shell/AboutAction'
import { ShellActions } from '../ui/shell/ShellActions'
import { AccountActions, SectionRail, ShellAction } from '../ui/shell/ShellChrome'
import { ShellLayout, useShellMenu, type ShellMenuGroup } from '../ui/shell/ShellSidebar'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useShellLabels, type Section } from '../ui/shell/shell-labels'
import { changeSize } from '../ui/shell/shell-theme'
import { AutosaveNavigation, useAfterAutosave } from './AutosaveNavigation'
import { PreferenceFeedback } from './PreferenceFeedback'
import { resolveShell } from './appearance-model'
import { calendarSourceKey, workspaceSources, taskCalendarSource, type CalendarSource } from './calendar-model'
import { calendarTargets, discardAlternatives, type CalendarCreation, type CalendarPicker } from './calendar-creation'
import { useCalendarFilters } from './useCalendarFilters'
import { WorkspaceStorageContext, useWorkspaceStorage, workspaceStorage } from './workspace-state'
import { destination, sectionPath, type Area } from './section-destinations'
import { cardEntry, cardRoutes, recoveryRoute, PatchConfirmed, RetireCard, linkedCard, workspaceCard, recordOpening, type ViewSource, type WorkspaceAddress } from './card-navigation'
import { usePersonalDocument } from './record-view-settings'
import { canCreateManually, type CatalogItem } from './schema'
import { RightsRevision, catalogQuery, schemaQuery, useAccount, useLabels, useSessionCheck } from './runtime'
import { ViewError } from './ViewError'
import { catalogGlyph } from '../ui/CatalogIcon'
import { colorAccent } from '../ui/catalog-colors'
import { AccountDialog, Accounts } from './Accounts'
import { PreferencesContext, useWorkspacePreferences } from './preferences'
import { ListDimensionsProvider, PendingRecordList } from './PendingRecordList'
import { Profile, useProfileAvatar } from './Profile'
import { NotificationBell, usePersonalLabels } from './Personal'
import { Card } from './Card'
import { cardSections, CardSectionsContext } from './card-layout-model'
import { LayoutSettings, LayoutToolbar, WorkspaceLayouts } from './layout-commands'
import { categoryName, useResourceSections } from './useResourceSections'
import { bookingAccess } from './useBookingAccess'
import { usePlanningLabels } from './planning-labels'
import { NewResourceCategory } from './NewResourceCategory'
import { Tasks } from './Tasks'
import { TaskDragContext, useTaskDrag } from './task-drag'
import { GlobalActions } from './Actions'
import { AssignmentAnswers, useAssignmentList, WorkflowAssignmentCard, WorkflowAssignments } from './WorkflowAssignments'
import { useTaskLists } from './task-lists'
import { useTaskSmartMenu } from './TaskSmartMenu'
import { useTaskMenu } from './TaskListMenu'
import { taskModuleObjects } from './task-model'
import { Trash } from './Trash'
import { TrashOverview } from './TrashOverview'
import { useNavigation } from './navigation'
import { SettingsTabs } from './SettingsTabs'
import { SettingLocation } from './setting-target'
import { identityObjects, settingId, settingsNavigation } from './settings-navigation'
import { LocalSearchProvider, SettingsSearch } from './local-search'
import { RecordTagNavigation, type TagRequest } from './RecordTagFilters'
import { TagSearchContext, useWorkspaceSearch } from './WorkspaceSearch'
import { useWorkspaceUpdates } from './workspace-updates'
import { useCatalogUpdates } from './catalog-updates'
import { TagCatalogAdmin } from './tag-catalog'

const Dashboard = lazy(async () => ({ default: (await import('./Dashboard')).Dashboard }))
const WorkspaceCalendar = lazy(async () => ({ default: (await import('./Calendar')).WorkspaceCalendar }))
const ResourceCategoryView = lazy(() => import('./ResourceCategoryView'))
const RecordList = lazy(async () => ({ default: (await import('./RecordList')).RecordList }))
const Builder = lazy(async () => ({ default: (await import('./Builder')).Builder }))
const Integrations = lazy(async () => ({ default: (await import('./Integrations')).Integrations }))
const Storage = lazy(async () => ({ default: (await import('./Storage')).Storage }))
const Jobs = lazy(async () => ({ default: (await import('./Jobs')).Jobs }))
const Environment = lazy(async () => ({ default: (await import('./Environment')).Environment }))
const Audit = lazy(async () => ({ default: (await import('./Audit')).Audit }))
const Settings = lazy(async () => ({ default: (await import('./Settings')).Settings }))
const WorkflowActions = lazy(async () => ({ default: (await import('./Workflows')).WorkflowActions }))
const Workflows = lazy(async () => ({ default: (await import('./Workflows')).Workflows }))
type Props = { session: BrowserSession; appearance: ReturnType<typeof useEntryPreferences> }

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
  const afterSave = useAfterAutosave()
  return <>
    {failed ? <>
      <Alert tone="error" dark={dark} title={i18n._('auth.profileFailed')} />
      <ButtonControl label={i18n._('auth.retry')} appearance={input} disabled={profile.isFetching || logout.isPending}
        onClick={() => void profile.refetch()} />
    </> : profile.data ? <span className="truncate font-semibold text-content">{profile.data.name || profile.data.login}</span>
      : <ShellLoading>{i18n._('auth.profileLoading')}</ShellLoading>}
    <AccountActions t={labels} dark={dark} profile={<>
      <Link to="/crm/profile" className={cn(buttonVariants({ variant: 'ghost' }), 'justify-start [--button-icon:var(--spacing-icon-md)]')} onClick={close}>
        <IconUser data-icon="inline-start" className="size-icon-md" />{labels('profile')}
      </Link>
      <LayoutSettings close={close} />
    </>} preferences={<InterfaceSettings {...appearance} />}
      error={logout.isError && <Alert tone="error" dark={dark} title={i18n._('auth.signOutFailed')} />}
      pending={logout.isPending} onSignOut={() => {
        if (!afterSave) return onSignOut()
        close()
        afterSave(onSignOut)
      }} />
  </>
}

export default function Workspace(props: Props) {
  const { subjectId } = props.session
  const storage = useMemo(() => workspaceStorage(subjectId), [subjectId])
  return <WorkspaceStorageContext.Provider value={storage}>
    <AutosaveNavigation theme={props.appearance.autosave} dark={props.appearance.dark}>
      <WorkspaceContent {...props} />
    </AutosaveNavigation>
  </WorkspaceStorageContext.Provider>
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

// Mount only after the catalog and workspace have both confirmed the loss of access.
function UnavailableScreen({ recover }: { recover: () => void }) {
  useEffect(recover, [recover])
  return null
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
  const personalLabels = usePersonalLabels(dark)
  const labels = useShellLabels(locale)
  const preferences = useWorkspacePreferences(subjectId, csrfToken)
  const versioned = preferences.read.data?.aclRevision !== undefined
  const receivingUpdates = useWorkspaceUpdates(session, versioned, appearance.refresh)
  // A delayed theme response cannot restore revoked workspace access.
  const admin = preferences.read.data?.canManage === true || !versioned && appearance.admin
  const { interfaceMode, accentColor, kanbanColumnWidth } = preferences.values
  const menu = useShellMenu(interfaceMode, preferences.values.sidebarCollapsed)
  const pendingWidth = !appearance.snapshot && appearance.autosave.draft?.patch['sizes.menu']
  const shell = useMemo(() => {
    const value = resolveShell(appearance.snapshot, accentColor)
    if (typeof pendingWidth === 'number') value.sizes = changeSize(value.sizes, 'menu', pendingWidth)
    return value
  }, [appearance.snapshot, accentColor, pendingWidth])
  const calendarPreferences = useCalendarFilters(preferences)
  // Keep the write queue alive across row, layout and object changes.
  const hidden = calendarPreferences.current?.hidden ?? []
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const [accounts, showAccounts] = useState(false)
  const openingKey = useRef<{ key: string; object: string; pending: boolean }>(undefined)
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
  const legacy = preferences.read.isSuccess && !grants
  const crmEnabled = allowed('crm', 'read') || legacy && !!result.data?.items.some(item =>
    !taskModuleObjects.has(item.object) && !identityObjects.has(item.object))
  const tasksEnabled = allowed('tasks', 'read') || legacy && !!result.data?.items.some(item =>
    taskModuleObjects.has(item.object))
  const items = useMemo(() => (result.data?.items ?? []).filter(({ object }) =>
    identityObjects.has(object) || (taskModuleObjects.has(object) ? tasksEnabled : crmEnabled)),
  [result.data, crmEnabled, tasksEnabled])
  const taskMenu = (key: string) => taskModuleObjects.has(key)
  const service = (object: string) => items.some(item => item.object === object && item.serviceOnly)
  const { page, cards } = cardRoutes(route, state, service, items.some(item => item.object === 'Task'))
  const { object, section, key: routeKey } = page
  // Keep the most recent docked card in place under a dialog. Hiding it
  // would resize the source list and make it reflow on every relation click.
  const panelIndex = cards.reduce((panel, address, index) => {
    const entry = index === cards.length - 1 ? state : address
    const opening = recordOpening(items.find(item => item.object === address.object), entry, address.section === 'draft')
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
  const taskScope = section ?? 'inbox'
  // A direct assignment link remains available to its recipient even when
  // the task workspace is disabled. It never opens the workspace itself.
  const inInbox = object === 'tasks' && taskScope === 'inbox' && (tasksEnabled || !!section)
  const assignmentID = inInbox && z.guid().safeParse(routeKey).data
  const assignments = useAssignmentList(result.isSuccess && (inInbox || !tasks && preferences.read.isSuccess), !inInbox)
  const hasAssignments = !!assignments.rows.length || assignments.query.hasNextPage
  const taskDirectory = visible.find(item => taskMenu(item.object))?.object
  const taskHome = tasks ? 'tasks' : hasAssignments ? 'tasks/inbox' : taskDirectory
  const available: Section[] = []
  if (crmEnabled) available.push('crm')
  if (taskHome) available.push('tasks')
  if (crmEnabled || tasks || taskDirectory) available.push('calendar')
  const calendar = object === 'calendar' && available.includes('calendar')
  const { groups: settingsGroups, automation, canVisit, isSetting } = settingsNavigation({ admin, allowed, items }, key => i18n._(key))
  const settings = isSetting(object ?? '')
  const inTasks = object === 'tasks' || !!object && taskMenu(object)
  const selected: Section = calendar ? 'calendar' : inTasks ? 'tasks' : 'crm'
  const taskNavigation = useTaskMenu({ dark, csrfToken, preferences, catalog: items, go, inTasks: inTasks && !!tasks,
    scope: object === 'tasks' ? taskScope : undefined })
  const listsVisible = items.some(item => item.object === 'TaskList')
  const lists = useTaskLists(!!tasks && (inTasks || calendar), csrfToken, listsVisible, items, taskNavigation.crm, inTasks)
  // A cached directory can predate list creation. Only a completed refresh
  // can confirm that an invitation or the list itself is gone.
  const listed = (versioned || listsVisible) && z.guid().safeParse(taskScope).success
  const taskScopeAllowed = !taskScope.startsWith('crm-') && (!listed || lists.isFetching || lists.isError) ||
    lists.lists.some(list => list.id === taskScope)
  const smart = useTaskSmartMenu({ dark, csrfToken, admin, go, preferences, builtins: lists.filters,
    enabled: inTasks && !!tasks && (object !== 'tasks' || taskScopeAllowed),
    scope: object === 'tasks' ? taskScope : undefined })
  const selectionScope = smart.selected?.scope ?? taskScope
  const taskDrag = useTaskDrag(object === 'tasks' && tasks ? selectionScope : undefined, dark, csrfToken)
  const { t: planning } = usePlanningLabels(dark)
  const [creatingCategory, setCreatingCategory] = useState(false)
  const showResources = bookingAccess(items) || items.some(item =>
    ['PlanningResource', 'ResourceSection', 'ResourceWorkingHours'].includes(item.object) &&
    item.actions.some(action => ['create', 'update', 'delete', 'relate', 'assign'].includes(action)))
  const categoryItem = showResources ? items.find(item => item.object === 'ResourceSection' && (item.navigation || item.serviceOnly)) : undefined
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
    if (item === tasks) {
      if (!taskCalendarSource(data, 'inbox')) return []
      return [
        { schema: data, label: i18n._('tasks.inbox'), taskScope: 'inbox' },
        ...lists.lists.flatMap(({ id, label, color, icon }) =>
          taskCalendarSource(data, id) ? [{ schema: data, label, color, icon, taskScope: id }] : []),
      ]
    }
    const source = { schema: data, label: pluralName(item), color: item.color, icon: item.icon }
    return workspaceSources([source], {}).length ? [source] : []
  })
  const targets = calendarTargets(calendars, items, preferences.values.timeZone)
  const [creation, setCreation] = useState<CalendarCreation>()
  const calendarDraft = calendar && cards[0]?.section === 'draft' ? cards[0] : undefined
  useEffect(() => {
    if (!calendarDraft) setCreation(undefined)
  }, [calendarDraft?.key])
  const crm = crmEnabled ? visible.filter(item => !taskMenu(item.object)) : []
  const navigation = useNavigation({ preferences, items: crm, current: object, go, iconFor, label: labels('objects'),
    enabled: crmEnabled && !inTasks && !settings && !calendar && !trash, dark })
  const first = !preferences.read.isPending && !result.error ? navigation.first : undefined
  const home = crmEnabled ? first?.object ?? 'dashboard' : taskHome ?? (grants && !tasksEnabled ? 'profile' : undefined)

  // Replacing a retired card can leave two copies of its parent in
  // history. Only skip an adjacent, matching entry inside this workspace.
  const navigationType = useNavigationType()
  const lastEntry = useRef<{ index: number; search?: string; parent?: string } | undefined>(undefined)
  useLayoutEffect(() => {
    const index = window.history.state?.idx
    const previous = lastEntry.current
    lastEntry.current = {
      index, search: state?.recovery && state?.searchEntry,
      parent: state?.recoveredCard ? pathname : undefined,
    }
    if (navigationType === 'POP' && index > 0 && previous && previous.index === index + 1 &&
      (previous.parent === pathname || previous.search && previous.search === state?.searchEntry && pathname === '/crm/search')) {
      void navigate(-1)
    }
  }, [location.key, navigationType, navigate, pathname, state])

  const [receipt, confirmPatch] = useState(false)
  const [recovered, explainRecovery] = useState<string>()
  const retire = useRef<(key: string, object: string, id: string, removed?: boolean) => void>(() => {})
  const retireCard = useCallback((object: string, id: string, removed?: boolean) => retire.current(location.key, object, id, removed), [location.key])
  const retired = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    retire.current = (entry, name, id, removed) => {
      if (entry !== location.key) return
      if (route.object !== name || route.key !== id || route.section !== 'record' || retired.current === location.key) return
      retired.current = location.key
      const next = recoveryRoute(route, state, key =>
        items.some(item => item.object === key && item.actions.includes('read')) ||
        key === 'tasks' && tasksEnabled || key === 'calendar' && available.includes('calendar') || key === 'search' && !!global.results, service, home)
      const recovery = removed ? undefined : crypto.randomUUID()
      explainRecovery(recovery)
      void navigate(next.path, { replace: true, state: { ...next.state, recovery, recoveredCard: next.state?.section === 'record' } })
    }
    return () => { retire.current = () => {} }
  })
  useEffect(() => {
    if (route.object && route.key && route.section === 'record' && result.isSuccess && preferences.read.isSuccess &&
      !items.some(item => item.object === route.object)) retireCard(route.object, route.key)
  }, [route, result.isSuccess, preferences.read.isSuccess, items, retireCard])

  useEffect(() => {
    if (recovered && state?.recovery !== recovered && retired.current !== location.key) explainRecovery(undefined)
  }, [location.key, state, recovered])

  const fallback = inTasks && tasks ? 'tasks/all' : trash && section ? 'trash' : home
  const recoverScreen = useCallback(() => {
    if (!fallback || retired.current === location.key) return
    retired.current = location.key
    const recovery = crypto.randomUUID()
    explainRecovery(recovery)
    void navigate('/crm/' + fallback, { replace: true, state: { recovery, screenUnavailable: true } })
  }, [fallback, location.key, navigate])

  function leaveCard(proceed: () => void) {
    if (requestLeave.current) requestLeave.current(proceed)
    else proceed()
  }
  function visit(path: string, options?: NavigateOptions) {
    closeOverlay()
    switchPage(() => navigate('/crm' + path, options))
  }
  function go(path: string, options?: NavigateOptions) {
    if ('/crm' + path === pathname + search + hash) closeOverlay()
    else leaveCard(() => visit(path, options))
  }
  const area: Area = settings ? 'settings' : trash ? 'trash' : selected
  function resolve(area: Area, target: z.infer<typeof destination>) {
    return sectionPath(area, target, {
      objectArea: name => {
        if (!standalone.some(item => item.object === name) && !(name === categoryItem?.object && target.section === 'category')) return
        if (identityObjects.has(name)) return canVisit(name) ? 'settings' : undefined
        return taskMenu(name) ? 'tasks' : 'crm'
      },
      setting: id => isSetting(target.object) && canVisit(id) &&
        (id !== 'workflows' || !target.section || allowed('automations', 'read')) &&
        (id !== 'workflows' || !target.tab || automation.tabs.some(tab => tab.id === target.tab)) &&
        (id !== 'workflow-actions' || !target.edit || allowed('actions', 'read')),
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
      tab: object === 'workflows' ? params.get('tab') ?? undefined : undefined,
      edit: object === 'workflow-actions' ? params.get('edit') ?? undefined : undefined,
      pipelineObject: object === 'workflows' ? params.get('pipelineObject') ?? undefined : undefined })
    if (target.success && resolve(area, target.data)) storage.write('section.' + area, target.data)
  }, [storage, area, object, section, routeKey, search, state, ready, result.data, grants, admin, cards.length])
  function showSection(key: Area) {
    const target = key === 'crm' ? home : key === 'tasks' ? taskHome : key === 'settings' ? 'profile' : key
    const previous = key !== area && storage.read('section.' + key, destination)
    const path = previous && resolve(key, previous)
    if (path) go(path)
    else if (target) go('/' + target)
  }
  function open(name: string, id: string, source?: 'calendar' | 'board') {
    const origin = source ?? (calendar ? 'calendar' : object === 'tasks' ? 'taskList' : 'other')
    // A direct service record has a synthetic task list and no history entry to pop.
    const target = cards.length && !state?.cardTrail && route.section === 'record'
      ? { replace: true, state: cardEntry(origin, false) }
      : workspaceCard(origin, location)
    go('/' + name + '/record/' + id, target)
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
    for (const group of settingsGroups) groups.push({
      ...group, items: group.items.map(({ id, label, icon, tabs }) => ({
        id, label, icon, select: () => tabs.length ? go(tabs[0].path) : showAccounts(true),
      })),
    })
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
    if (inTasks && tasks) groups.push(...taskNavigation.groups(lists, taskDrag.list))
    else if (inTasks && (hasAssignments || tasksEnabled && inInbox)) groups.push({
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
    if (inTasks && tasks) groups.push(...smart.groups)
  }
  const createItem = categoryRoute ? category && resourceItem : object === 'tasks' ? tasks : current
  async function create(values?: RecordValues, source?: 'calendar' | 'board', selection?: CalendarCreation & { target: string }) {
    const name = selection?.target ?? createItem?.object
    if (!name || opening || openingKey.current?.pending) return
    const origin = source ?? (category ? 'other' : object === 'tasks' ? 'taskList' : viewSource.current)
    setFailed(false)
    setOpening(true)
    // A pointer release may notify both selection and click before React
    // renders the pending state. Only a retry for the same target reuses a key.
    if (openingKey.current?.object !== name) openingKey.current = { key: crypto.randomUUID(), object: name, pending: false }
    const attempt = openingKey.current
    attempt.pending = true
    try {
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
      const existing = selection?.forms.get(name)
      let id = existing?.draft.id
      let presetRevision = existing?.presetRevision
      if (!id) {
        const result = await request(path, { method: 'POST', csrfToken, idempotencyKey: attempt.key })
        id = recordRow.pick({ id: true }).parse(result).id
        if (category || values) {
          const { revision } = recordDraft.parse(result)
          const draft = recordDraft.extend({ id: z.literal(id) }).parse(await request(path + '/' + id, {
            method: 'PATCH', csrfToken, body: { revision, values: preset },
          }))
          presetRevision = draft.revision
          // Keep the authorized time projection available during the next
          // GET. Each selection owns its forms until the calendar closes.
          selection?.forms.set(name, { draft, presetRevision, edits: {}, previews: {} })
        }
      }
      if (openingKey.current !== attempt) return
      const next = '/' + name + '/draft/' + id
      if (selection) setCreation(selection)
      if (selection && calendarDraft) {
        // Replacing a choice keeps Back pointed at the same calendar.
        void navigate('/crm' + next, { replace: true, state: { ...state, presetRevision } })
      } else {
        const originEntry = category || object === 'tasks' || selection || cards.length ? linkedCard(origin, location) : cardEntry(origin)
        const entry = { ...originEntry, presetRevision }
        visit(next, { state: entry })
      }
    } catch {
      if (openingKey.current === attempt) setFailed(true)
    } finally {
      attempt.pending = false
      setOpening(false)
    }
  }
  const currentPage = trash ? section : object && settingId(object, section)
  const directory = current && identityObjects.has(current.object)
  const showList = !current?.serviceOnly && (!directory || canVisit(current.object))
  const activeSetting = settings ? settingsGroups.flatMap(group => group.items)
    .find(entry => object === 'workflows' ? entry === automation : entry.tabs.some(tab => tab.id === currentPage)) : undefined
  const sectionTabs = activeSetting && ['integrations', 'system', 'dataTransfer', 'access'].includes(activeSetting.id) ? activeSetting : undefined
  const pageTitle = category ? categoryName(category) : activeSetting?.label || current && pluralName(current) ||
    (object === 'dashboard' ? i18n._('dashboard.title') : object === 'settings' ? t('builder') : object === 'tasks'
      ? taskScope === 'digest' ? personalLabels.t('task_digest') : smart.selected?.label ?? lists.items.find(item => item.id === taskScope)?.label ?? labels('tasks')
      : labels(trash ? 'trash' : selected))
  const canCreate = !trash && canCreateManually(createItem)
  function startCreate(preset?: RecordValues, source?: 'calendar' | 'board') {
    leaveCard(() => void create(preset, source))
  }
  const form = calendarDraft && creation?.forms.get(calendarDraft.object)
  const picker: CalendarPicker | undefined = creation && calendarDraft && form && form.draft.id === calendarDraft.key ? {
    choices: targets.filter(target => target.preset(creation.range)),
    hasOtherEdits: [...creation.forms].some(([key, other]) => key !== calendarDraft.object &&
      (Object.keys(other.edits).length > 0 || !!other.draft.related?.length || other.draft.revision !== other.presetRevision)),
    initial: form, switching: opening, failed,
    select(key, current) {
      const target = targets.find(item => item.key === key)
      const values = target?.preset(creation.range)
      if (!values || key === calendarDraft.object || opening) return
      const forms = new Map(creation.forms).set(calendarDraft.object, current)
      void create(values, 'calendar', { range: creation.range, forms, target: key })
    },
    discardOthers: () => discardAlternatives(creation.forms, calendarDraft.object, csrfToken),
  } : undefined
  function renderCreateAction(values?: RecordValues, source?: 'board') {
    const preset = values && Object.keys(values).length ? values : undefined
    return canCreate ? <ShellActions context={{ t: labels, dark }} creating={opening}
      createLabel={category ? planning('newResource') : t('new')}
      onCreate={() => startCreate(preset, source)} /> : undefined
  }
  const createAction = renderCreateAction()
  const screen = { dark, csrfToken }
  const [tagRequest, requestTag] = useState<TagRequest>()
  const global = useWorkspaceSearch({ ...screen, items, requestLeave: leaveCard, aclRevision: preferences.read.data?.aclRevision,
    settings: { groups: settingsGroups, defaults: preferences.read.data?.canManage === true, email: !!profile?.email,
      theme: appearance.snapshot && (appearance.snapshot.canManage ? 'shared' : 'personal'),
      open: path => path ? leaveCard(() => visit(path)) : showAccounts(true) } })
  const assigned = inInbox && (assignments.rows.some(task => !tasks || !task.taskId) || assignments.query.hasNextPage || assignments.query.isError)
    ? <WorkflowAssignments dark={dark} tasksAvailable={!!tasks} list={assignments} open={id => go('/tasks/inbox/' + id)} /> : undefined
  const rail = <SectionRail t={labels} section={settings || trash ? undefined : selected} onSection={showSection}
    available={available}>
    <GlobalActions {...screen} labels={labels} />
    <NotificationBell {...screen} live={receivingUpdates} labels={labels} ready={!!preferences.read.data} />
    <AboutAction t={labels} dark={dark} />
    <ShellAction action="trash" t={labels} active={trash} onClick={() => showSection('trash')} />
    <ShellAction action="settings" t={labels} active={settings} onClick={() => showSection('settings')} />
  </SectionRail>
  function selectObject(key?: string) { go('/settings' + (key ? '/' + key : '')) }
  function onRestored() {
    void preferences.read.refetch()
    void appearance.refresh()
  }
  const sourceErrors = sources.filter(item => item.isError)
  const shellSettings = appearance.preview?.shell ?? shell
  function setWidth(width: number) {
    if (appearance.preview) return appearance.preview.setWidth(width)
    const menu = changeSize(shell.sizes, 'menu', width).menu
    if (menu === shellSettings.sizes.menu) return
    appearance.autosave.edit({ 'sizes.menu': menu })
  }
  return <PreferencesContext.Provider value={preferences.values}><CalendarLocaleContext value={preferences.values}>
    <RightsRevision value={preferences.read.data?.aclRevision}>
    <PatchConfirmed value={() => confirmPatch(true)}><RetireCard value={retireCard}>
    <FieldSet usage="admin" locale={locale}>
    <WorkspaceLayouts csrfToken={csrfToken} admin={admin} suspended={switching} navigation={navigation.commands}>
    <CardSectionsProvider preferences={preferences}>
    <SettingLocation value={location}>
    <LocalSearchProvider entry={location.key}>
    <RecordTagNavigation value={{ request: tagRequest, showAll: global.searchTag,
      consume: request => requestTag(previous => previous === request ? undefined : previous) }}>
    <TagSearchContext value={(id, label, owner) => {
      if (!owner || object === 'search') return global.searchTag(id, label)
      if (owner === 'Task' && tasks) return go('/tasks/tag-' + id)
      if (!items.some(item => item.object === owner && !item.serviceOnly)) return global.searchTag(id, label)
      leaveCard(() => {
        requestTag({ object: owner, key: id })
        if (pathname !== '/crm/' + owner) visit('/' + owner)
      })
    }}>
    <TagCatalogAdmin value={admin}>
    <ShellLayout locale={locale} settings={shellSettings} dark={dark} menu={menu} rail={rail} tools={global.dialog}
      sidebar={{
        t: labels, current: category ? categoryPath(category.id) : object === 'tasks' ? taskScope : activeSetting?.id ?? currentPage, groups,
        setWidth, search: global.search,
        account: { name: profile?.name || profile?.login || labels('account'), avatar: accountAvatar,
          toolbar: <LayoutToolbar dark={dark} />,
          content: close => <AccountMenu account={account} appearance={appearance} close={close}
            onSignOut={() => leaveCard(() => account.logout.mutate())} /> },
      }}>
      <AssignmentAnswers {...screen}>
      {receipt && <Alert dark={dark} tone="success" title={t('patchConfirmed')}
        dismiss={{ label: t('close'), onClick: () => confirmPatch(false) }} />}
      {recovered && recovered === state?.recovery && <Alert dark={dark} tone="warning" dismiss={{ label: t('close'), onClick: () => explainRecovery(undefined) }}
        title={state?.screenUnavailable ? t('denied') : i18n._('crm.returned', { destination: pageTitle })}
        description={state?.screenUnavailable ? i18n._('crm.screenUnavailable', { destination: pageTitle }) : undefined} />}
      {object !== 'search' && <h1 className="sr-only" aria-current="page">{pageTitle}</h1>}
      {object !== 'general' && object !== 'preferences' && object !== 'notifications' &&
        <PreferenceFeedback dark={dark} locale={locale} theme={appearance.autosave} />}
      {inTasks && taskNavigation.content}
      {inTasks && smart.dialog}
      {calendar && lists.isError && <Alert dark={dark} tone="error" title={problem(lists.error)} onClick={() => void lists.refetch()} />}
      {creatingCategory && inTasks && categoryItem?.actions.includes('create') &&
        <NewResourceCategory {...screen} close={() => setCreatingCategory(false)} done={id => {
          setCreatingCategory(false)
          go(categoryPath(id))
        }} />}
      {accounts && admin && <AccountDialog {...screen} close={() => showAccounts(false)} />}
      {(navigation.commands?.editing || !settings && !calendar && !inTasks && !trash) && navigation.error &&
        <Alert dark={dark} tone="error" title={navigation.error} dismiss={navigation.reload ? false : undefined}
          description={navigation.reload && <ButtonControl label={i18n._('navigation.reload')} appearance={action}
            disabled={preferences.read.isFetching} onClick={navigation.reload} />} />}
      {failed && <Alert dark={dark} tone="error" title={t('error')} />}
      {/* The router can keep the previous page painted while its replacement
          loads. Only the shell should accept input during that interval. */}
      <div className="workspace-content relative flex min-h-0 min-w-0 flex-1 overflow-hidden" inert={switching} aria-busy={switching}>
        <div aria-hidden className="workspace-progress pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 overflow-hidden">
          <div className="h-full bg-accent" />
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <SettingsTabs section={sectionTabs} directory={sectionTabs?.id === 'access'} current={currentPage} go={go} dark={dark}
          endActions={currentPage && sectionTabs && (currentPage === 'transfer-history' || currentPage === 'environment' ||
            currentPage === 'integrations' && allowed('apiKeys', 'read') || currentPage === 'webhooks' && allowed('outgoing', 'read'))
            ? <SettingsSearch key={currentPage} scope={currentPage} dark={dark} locale={locale} />
            : sectionTabs?.id === 'access' && admin && (currentPage === 'User' || !canVisit('User')) && <Accounts {...screen} />}>
        <Suspense fallback={<ShellLoading foreground>{t('loading')}</ShellLoading>}>
          {result.isError ? <ViewError dark={dark} error={result.error} retryLabel={t('reload')}
            busy={result.isFetching} retry={() => void result.refetch()} /> :
            !result.data || (!object && preferences.read.isPending) ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
            !object && home ? <Navigate replace to={'/crm/' + home + search + hash} /> :
            object === 'search' && !section ? global.results ?? <Navigate replace to="/crm" /> :
            current && !trash && section === 'trash' ? <Navigate replace to={'/crm/trash/' + current.object + search + hash} /> :
            trash && !section ? <TrashOverview dark={dark} items={trashItems} labels={labels} /> :
            object === 'dashboard' && crmEnabled ?
              <Dashboard {...screen} preferences={preferences} items={standalone} open={open}
                emptyActions={!first && canVisit('settings') && <div className="flex flex-wrap justify-center gap-2">
                  <ButtonControl label={t('builder')} appearance={action} onClick={() => selectObject()} />
                  {canVisit('transfer') && <ButtonControl label={i18n._('settings.dataTransfer')} appearance={action}
                    onClick={() => go('/settings/transfer')} />}
                </div>} /> :
            object === 'profile' ? <Profile dark={dark} account={account} session={session} /> :
            object === 'workflows' && !section && new URLSearchParams(search).get('tab') === 'inbox' ?
              <Navigate replace to="/crm/tasks/inbox" /> :
            (object === 'workflows' || object === 'workflow-actions') && preferences.read.isPending ?
              <ShellLoading foreground>{t('loading')}</ShellLoading> :
            object === 'workflows' && canVisit(object) && (!section || allowed('automations', 'read')) ?
              <Workflows {...screen} navigation={automation} admin={admin} items={standalone} workflowKey={section}
                canRead={allowed('automations', 'read')} canCreate={allowed('automations', 'create')}
                canUpdate={allowed('automations', 'update')} canPublish={allowed('triggers', 'update')}
                canWebhook={allowed('webhooks', 'update')} canAddAction={allowed('actions', 'create')}
                canEditAction={allowed('actions', 'read') && allowed('actions', 'update')} /> :
            object === 'navigation' ? <Navigate replace to="/crm" /> :
            object === 'backup' && canVisit('transfer') ? <Navigate replace to={'/crm/settings/transfer' + search + hash} /> :
            (object === 'integrations' || object === 'webhooks') && canVisit(object) ?
              <Integrations {...screen} key={object} outgoing={object === 'webhooks'} admin={admin}
                canCreate={object === 'integrations' && allowed('apiKeys', 'create')}
                canRead={allowed('apiKeys', 'read')} canManage={allowed('apiKeys', 'update')}
                canAddAction={allowed('actions', 'create') && allowed('actions', 'read')}
                canEditAction={allowed('actions', 'read') && allowed('actions', 'update')}
                canReadHooks={allowed('outgoing', 'read')} canEditHooks={allowed('outgoing', 'update')} /> :
            (object === 'storage' || object === 'storage-connections') && canVisit(object) ?
              <Storage {...screen} key={object} go={go} catalog={object === 'storage-connections'}
                canRead={allowed('storage', 'read')} canManage={allowed('storage', 'update')} /> :
            object === 'environment' && canVisit(object) ? <Environment {...screen} /> :
            object === 'audit' && canVisit(object) ? <Audit {...screen} /> :
            object === 'jobs' && canVisit(object) ?
              <Jobs {...screen} canCreate={allowed('jobs', 'create')}
                canRead={allowed('jobs', 'read')} canManage={allowed('jobs', 'update')} /> :
            object === 'workflow-actions' && canVisit(object) ?
              <WorkflowActions {...screen} navigation={automation} admin={admin} items={standalone} canRead={allowed('actions', 'read')}
                canReadGraph={allowed('automations', 'read')} canEditOutgoing={allowed('outgoing', 'update')}
                canCreate={allowed('actions', 'create')} canUpdate={allowed('actions', 'update')} /> :
            object === 'general' && !canVisit(object) ?
              preferences.read.isPending || !appearance.snapshot && !appearance.failed ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
                <Navigate replace to={'/crm/preferences' + search + hash} /> :
            object === 'general' || object === 'preferences' || object === 'notifications' ?
              <Settings key={object} csrfToken={csrfToken} page={object} appearance={appearance} preferences={preferences} /> :
            object === 'settings' && section === 'metadata' && canVisit('settings') ?
              <Navigate replace to={'/crm/settings' + search + hash} /> :
            object === 'settings' && canVisit(currentPage ?? 'settings') ?
              <Builder {...screen} systemLocale={appearance.snapshot?.theme.values.locale === 'ru' ? 'ru' : 'en'} onRestored={onRestored} admin={admin} canLocalize={allowed('localization', 'update')}
                canManage={allowed(section === 'catalogs' || section === 'localization' ? section : 'metadata', 'update')} object={section} onSelect={selectObject}
                onPublished={async () => {
                  if (section === 'localization') await appearance.refresh()
                  await client.invalidateQueries({ queryKey: ['crm'] })
                }}
                onCreated={key => void navigate('/crm/settings/' + key, { replace: true })} /> :
            object === 'tasks' && tasks && taskScopeAllowed ? <TaskDragContext value={taskDrag}>
              {taskDrag.content}
              {lists.isError && <Alert dark={dark} tone="error" title={problem(lists.error) + ' · ' + t('retry')} onClick={() => void lists.refetch()} />}
              {smart.blocked ?? <Tasks key={taskScope} {...screen} taskList={lists.items.find(item => item.id === selectionScope)} assignments={assigned} renderCreateAction={renderCreateAction}
                scope={selectionScope} smart={smart.selected} open={(id, source) => open('Task', id, source)}
                createAt={createItem?.actions.includes('create') && !opening ? values => startCreate(values, 'calendar') : undefined}
                weekStart={taskNavigation.weekStart} onWeekPeriod={taskNavigation.setWeekPeriod}
                catalog={items} preferences={preferences} />}
            </TaskDragContext> : inInbox ? <div className="shell-list flex min-h-0 flex-1 flex-col gap-2">
              {assigned ?? (assignments.query.isPending ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
                <p role="status" className="py-6 text-center text-muted">{i18n._('workflows.noTasks')}</p>)}
            </div> : calendar ? <>
              {!!sourceErrors.length && <Alert dark={dark} tone="error" title={problem(sourceErrors[0].error) + ' · ' + t('retry')}
                onClick={() => sourceErrors.forEach(item => void item.refetch())} />}
              {preferences.read.isPending || sources.some(item => item.isPending) ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
                <WorkspaceCalendar {...screen} catalog={items} preferences={preferences} available={calendars} open={open} settings={calendarPreferences.current ?? {}}
                  createAt={!opening && !cards.length && targets.length ? range => {
                    for (const target of targets) {
                      const values = target.preset(range)
                      if (values) return void create(values, 'calendar', { range, forms: new Map(), target: target.key })
                    }
                  } : undefined}
                  update={calendarPreferences.setDraft} failure={calendarPreferences.failure ?? preferences.read.error}
                  reload={calendarPreferences.reload} />}
            </> :
            categoryRoute ? categories.isPending ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
              categories.isError ? <ViewError dark={dark} error={categories.error}
                busy={categories.isFetching} retry={() => void categories.refetch()} /> :
              !category ? <Alert dark={dark} tone="warning" title={t('denied')} /> :
              <ResourceCategoryView key={category.id} {...screen} category={category} open={open}
                createAction={createAction} /> :
            directory && preferences.read.isPending ? <ShellLoading foreground>{t('loading')}</ShellLoading> :
            current?.serviceOnly && !trash && tasks ? <Navigate replace to="/crm/tasks/all" /> :
            current && (trash || !current.serviceOnly && (showList || section === 'record')) ?
              <ListDimensionsProvider>
                <ObjectPage key={current.object} tasksEnabled={!!tasks && (current.object === 'Task' || !!current.tasksEnabled)} catalogRevision={result.data.revision} {...screen} viewSource={viewSource} showList={showList}
                  address={page} covered={!!cards.length} keepPanel={panelIndex < 0} createAction={createAction}
                  requestLeave={cards.length ? backgroundLeave : requestLeave}
                  createInLane={canCreate && !opening ? startCreate : undefined}
                  createAt={canCreate && !opening ? values => startCreate(values, 'calendar') : undefined}
                  preferences={preferences} kanbanWidth={kanbanColumnWidth} subjectId={subjectId} admin={admin} item={current} />
              </ListDimensionsProvider> :
            object && (admin || grants) && preferences.read.isSuccess && route.section !== 'record' && !cards.length &&
              fallback && pathname !== '/crm/' + fallback ? <UnavailableScreen recover={recoverScreen} /> :
            <div className="m-auto grid justify-items-center gap-3 text-muted">
              <p>{object || section ? t('denied') : t('noObjects')}</p>
              {!object && canVisit('settings') && <ButtonControl label={t('builder')} appearance={action} onClick={() => selectObject()} />}
            </div>}
        </Suspense>
        </SettingsTabs>
        </div>
        {result.isSuccess && !cards.length && assignmentID && <WorkflowAssignmentCard openTask={!!tasks} {...screen} key={assignmentID} id={assignmentID}
          close={() => navigate('/crm/tasks/inbox', { replace: true })} />}
        {result.data && !result.isError && <AnimatePresence>{cards.map((address, index) => {
          const item = items.find(entry => entry.object === address.object)
          const covered = index < cards.length - 1
          const close = () => state?.cardTrail ? navigate(-1) : navigate('/crm/tasks/all', { replace: true })
          const taskOwner = object === 'tasks' && item?.object === 'Task' && address.section === 'draft' &&
            taskScope.startsWith('crm-') ? taskScope.slice(4) : undefined
          if (!item || taskOwner && (!taskScopeAllowed || !item.actions.includes('relate') ||
            !items.some(target => target.object === taskOwner && target.tasksEnabled && target.actions.includes('relate')))) return <div key={index} className="m-auto">
            <Alert dark={dark} tone="warning" title={t('denied')} />
            <ButtonControl label={t('close')} appearance={action} onClick={close} />
          </div>
          const calendarForm = index === 0 && picker
          return <ObjectPage key={calendarForm ? 'calendar-create' : index} {...screen} item={item} catalogRevision={result.data.revision}
            tasksEnabled={!!tasks && (item.object === 'Task' || !!item.tasksEnabled)}
            address={address} calendarPicker={index === 0 ? picker : undefined} taskOwner={taskOwner}
            covered={covered} keepPanel={index === panelIndex} close={close} showList={false} viewSource={viewSource}
            requestLeave={covered ? backgroundLeave : requestLeave}
            preferences={preferences} kanbanWidth={kanbanColumnWidth} subjectId={subjectId} admin={admin} />
        })}</AnimatePresence>}
      </div>
      </AssignmentAnswers>
    </ShellLayout>
    </TagCatalogAdmin>
    </TagSearchContext>
    </RecordTagNavigation>
    </LocalSearchProvider>
    </SettingLocation>
    </CardSectionsProvider>
    </WorkspaceLayouts>
    </FieldSet>
    </RetireCard></PatchConfirmed>
    </RightsRevision>
  </CalendarLocaleContext></PreferencesContext.Provider>
}

type CardTarget = { id: string; opening: ReturnType<typeof recordOpening> }
type CardPreview = { id?: string; start: (target: CardTarget) => void }

// Start the actual card session in the click update, without waiting for the
// router to reconcile the whole workspace. The next location takes ownership
// of the same keyed session, including its subscriptions and permissions.
function CardOutlet({ preview, children }: {
  preview: RefObject<CardPreview | null>
  children: (target?: CardTarget) => ReactNode
}) {
  // Back can restore the original location key before the route commits.
  // Limit the preview to the opening transition so it cannot outlive it.
  const [pending, setPending] = useOptimistic<CardTarget | undefined>(undefined)
  useImperativeHandle(preview, () => ({ id: pending?.id, start: setPending }), [pending, setPending])
  return <AnimatePresence>{children(pending)}</AnimatePresence>
}

function ObjectPage({ calendarPicker, taskOwner, tasksEnabled, catalogRevision, preferences, kanbanWidth, subjectId, csrfToken, item, admin, dark, viewSource, showList,
  createAction, createInLane, createAt, requestLeave, address, covered, keepPanel, close }: {
  address: Partial<WorkspaceAddress>
  calendarPicker?: CalendarPicker
  taskOwner?: string
  covered?: boolean
  keepPanel?: boolean
  close?: () => void
  tasksEnabled: boolean
  catalogRevision: string
  createAction?: React.ReactNode
  createInLane?: (preset: RecordValues) => void
  createAt?: (preset: RecordValues) => void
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
  const { t, i18n } = useLabels(dark)
  const data = useQuery({ ...schemaQuery(subjectId, object, i18n.locale),
    placeholderData: !showList && section === 'record' ? keepPreviousData : undefined,
  })
  const [{ ids: order, versions }, setOrder] = useState<{ ids: string[]; versions?: number[] }>({ ids: [] })
  const visibleOrder = useCallback((ids: string[], versions?: number[]) => {
    setOrder(current => current.ids.length === ids.length && current.ids.every((id, index) =>
      ids[index] === id && current.versions?.[index] === versions?.[index]) ? current : { ids, versions })
  }, [])
  const listPane = useRef<HTMLDivElement>(null)
  const preview = useRef<CardPreview>(null)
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
  // A missing schema means the object itself is no longer available, even
  // when it still appears in a cached catalog or search result.
  if (data.isError) return <ViewError dark={dark} error={data.error} close={close}
    denied={data.error instanceof RecordRequestError && data.error.status === 404}
    busy={data.isFetching} retryLabel={t('reload')} retry={refresh} />
  const trash = route === 'trash'
  const card = (section === 'record' || section === 'draft') && z.guid().safeParse(key).success
  if (section && !card && !trash) return <Navigate replace to={path} />
  if (trash) return data.data ? <Trash key={catalogRevision} dark={dark} csrfToken={csrfToken} schema={data.data} item={item} admin={admin} /> : <ShellLoading foreground>{t('loading')}</ShellLoading>
  // Only a list route may start loading views before the schema arrives.
  // Opening a card from a loaded list keeps that list mounted.
  if (card && (!data.data || preferences.read.isPending)) return <ShellLoading foreground>{t('loading')}</ShellLoading>
  const draft = section === 'draft'
  const opening = card ? recordOpening(item, state, draft) : undefined
  function open(id: string) {
    // The preview can already accept edits before the card route commits.
    // Decide whether to replace that entry at click time, before waiting for a save.
    const active = preview.current?.id ?? (section === 'record' ? key : undefined)
    if (id === active) return
    const inCard = card || !!active
    const entry = cardEntry(viewSource.current, !inCard)
    const show = () => startTransition(() => {
      if (!inCard && !covered && versions?.[order.indexOf(id)] !== undefined) {
        const opening = recordOpening(item, entry, false)
        if (opening.mode === 'panel') preview.current?.start({ id, opening })
      }
      void navigate(path + '/record/' + id, { replace: inCard || covered, state: entry })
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
    return <Card pendingSchema={data.isPlaceholderData} calendarPicker={calendarPicker} taskOwner={taskOwner} tasksEnabled={tasksEnabled} covered={covered}
      defaultSize={{
        expanded: cardExpanded === true,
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
  const outlet = <CardVisibility value={!covered ? 'foreground' : keepPanel ? 'background' : 'hidden'}>
    {showList ? <CardOutlet preview={preview}>{editor}</CardOutlet> : editor()}
  </CardVisibility>
  if (!showList) return outlet
  return <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
    {/* Preserve the live window for card navigation but exclude a zero-width view from the tab order. */}
    {showList && <div ref={listPane} className="@container/pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @max-[1px]/pane:*:invisible">
      <Suspense fallback={<PendingRecordList item={item} schema={data.data} admin={admin} createAction={createAction} dark={dark} />}>
        {/* Restart the list on publication without discarding the card's local draft. */}
        <RecordList catalogRevision={catalogRevision} panelOpen={opening?.mode === 'panel'} createAction={createAction} dark={dark} csrfToken={csrfToken} schema={data.data} preferences={preferences} kanbanWidth={kanbanWidth} item={item} refresh={refresh} admin={admin} viewSource={viewSource}
          listPane={listPane} createInLane={createInLane} createAt={createAt} openRecordId={section === 'record' ? key : undefined}
          onConfigure={admin ? () => void navigate('/crm/settings/' + object) : undefined}
          onVisibleOrder={visibleOrder} open={open} />
      </Suspense>
    </div>}
    {outlet}
  </div>
}
