import { IconCalendarDue, IconCalendarWeek, IconClockExclamation, IconCheck, IconFolderOpen, IconInbox, IconList, IconPlus, IconListCheck, IconUserCheck, IconUserMinus } from '@tabler/icons-react'
import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { getRecordFields, RecordRequestError, recordRow, request, type Rebooking, type RecordRow, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ActionMenu, ActionSubmenu, commandGroups, type ActionMenuEntry, type Command } from '../ui/ActionMenu'
import { catalogGlyph } from '../ui/CatalogIcon'
import { ColorIconField, colorAccent } from '../ui/ColorIconField'
import { CrmField } from '../ui/CrmField'
import { SwitchControl } from '../ui/ValueControls'
import { SettingsDialog } from '../ui/SettingsDialog'
import { useTaskRebooking } from './TaskRebooking'
import { MoreButton } from '../ui/MoreButton'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useShellLabels } from '../ui/shell/shell-labels'
import type { ShellMenuGroup, ShellMenuItem } from '../ui/shell/ShellSidebar'
import type { RelationRecord } from '../ui/RelationControl'
import { moveSibling, removeSidebarEntry } from './navigation-model'
import { TaskMenuName } from './TaskMenuName'
import { taskMenuLayout, type Folder, type TaskMenuRow } from './task-folders'
import { RecordInput } from './RecordInput'
import { RecordPicker } from './RecordPicker'
import { Lifecycle } from './Trash'
import { taskField, taskIssueText } from './TaskPlanReview'
import { listAssignees } from './task-model'
import { usePersonalDocument, type WorkspacePreferences } from './record-view-settings'
import { quiet, schemaQuery, useCapabilities, useLabels, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import { saveTaskListOrder, taskNavigation, useTaskFolders, weekPeriods, type WeekPeriod, type MenuChange, type ListEntry, type useTaskLists } from './task-lists'

const filterIcons = new Map([
  ['inbox', IconInbox], ['all', IconListCheck], ['mine', IconUserCheck], ['unassigned', IconUserMinus],
  ['today', IconCalendarDue], ['week', IconCalendarWeek], ['overdue', IconClockExclamation],
])
const sections = {
  listAccess: ['sharingEnabled', 'members'],
  iconColor: ['icon', 'color'],
  listResources: ['bookingEnabled'],
}
type ListCommand = 'listDelete' | keyof typeof sections
type Edit = { command: ListCommand; entry: ListEntry }
type Group = 'personal' | 'shared'
type Naming = {
  group: ListEntry['group']; kind: 'folder' | 'list'; id: string
  initial?: string; version?: number; conflict?: string
}
type Screen = { dark: boolean; csrfToken: string }

function FolderChoices({ dark, label, folders, row, place }: {
  dark: boolean; label: string; folders: Folder[]; row: TaskMenuRow; place: (id: string, parentId: string) => void
}) {
  return <ActionSubmenu dark={dark} label={label} items={folders.map(folder => ({
    id: folder.id, label: folder.label, disabled: row.parentId === folder.id,
    onClick: () => place(row.id, folder.id),
  }))} />
}

export function useTaskMenu({ dark, csrfToken, preferences, catalog, go, inTasks }: Screen & {
  inTasks: boolean; preferences: WorkspacePreferences; catalog: CatalogItem[]; go: (path: string) => void
}) {
  const { t, i18n, action, problem } = useLabels(dark)
  const text = (key: string) => i18n._('tasks.' + key)
  const labels = useShellLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const navigation = usePersonalDocument('taskNavigation', taskNavigation, preferences)
  const period = navigation.current?.weekStart ?? 'calendar'
  const weekStart = period === 'today' ? period : preferences.values.firstDayOfWeek
  const setWeekPeriod = (value: WeekPeriod) => navigation.setDraft({ ...navigation.current, weekStart: value })
  const [editing, editName] = useState<Naming>()
  const input = useRef<HTMLInputElement>(null)
  const subject = useSubject()
  const [dialog, show] = useState<Edit>()
  const lists = catalog.find(item => item.object === 'TaskList')
  const folderAccess = catalog.find(item => item.object === 'TaskFolder')
  const manageFolder = inTasks && !!folderAccess?.actions.includes('update')
  const createList = inTasks && !!lists?.actions.includes('create')
  const createFolder = inTasks && !!folderAccess?.actions.includes('create')
  const listSchema = useQuery({ ...schemaQuery(subject, 'TaskList', i18n.locale), enabled: createList })
  const folderSchema = useQuery({ ...schemaQuery(subject, 'TaskFolder', i18n.locale), enabled: createFolder || manageFolder })
  const directory = useTaskFolders(inTasks && !!folderAccess?.actions.includes('read'), csrfToken,
    manageFolder && folderSchema.isSuccess ? folderSchema.data : undefined)
  const canNameList = createList && listSchema.isSuccess && listSchema.data.fields.name?.create
  const canSetPrivate = !!listSchema.data?.fields.private?.create
  const canNameFolder = createFolder && folderSchema.isSuccess && folderSchema.data.fields.name?.create
  const board = catalog.find(item => item.object === 'TaskBoard')
  const [target, setTarget] = useState<string>()
  const client = useQueryClient()
  const [unavailable, setUnavailable] = useState(false)
  const move = useMutation({
    ...quiet, mutationFn: (changes: MenuChange[]) => saveTaskListOrder(changes, csrfToken),
    onSettled: async (_, error) => {
      // Another user may have changed a list while it was being dragged.
      // Never retain an optimistic order or reuse stale versions on failure.
      const queries = ['task-lists', 'task-list', 'task-catalog'].map(key => ['crm', key])
      if (error) queries.push(['crm', 'rights', 'TaskList'], ['crm', 'rights', 'TaskFolder'])
      await Promise.all(queries.map(queryKey => client.invalidateQueries({ queryKey })))
    },
  })
  const [opened, setOpened] = useState<string>()
  function menu(label: string, items: ActionMenuEntry[], id?: string, pending = false) {
    // Renaming a sibling refreshes permissions for the whole page. Keep
    // the newly opened menu mounted without showing any stale commands.
    if (!items.length && !(pending && opened === id)) return
    return <ActionMenu appearance={action} label={label} items={items} finalFocus={() => input.current ?? true}
      onOpenChange={id ? open => setOpened(current => open ? id : current === id ? undefined : current) : undefined}
      pendingLabel={items.length ? undefined : t('loading')}
      trigger={<MoreButton aria-label={label} className="h-control-sm w-5" />} />
  }
  function rename(group: ListEntry['group'], kind: Naming['kind'], id: string, initial: string, version?: number): Command {
    return { id: 'rename', label: t('renameView'), onClick: () => editName({ group, kind, id, initial, version }) }
  }
  function alias({ id, label, color, icon }: ListEntry) {
    navigation.setDraft(previous => {
      const latest = previous ?? navigation.current
      return { ...latest, crm: { ...latest?.crm, [id]: { label, ...(icon && { icon }), ...(color && { color }) } } }
    })
  }
  function options(entry: ListEntry, placement: ActionMenuEntry[] = []) {
    const crm = entry.group === 'crm'
    const update = entry.actions?.includes('update')
    const edit = (command: ListCommand, label = text(command)): Command =>
      ({ id: command, label, tone: command === 'listDelete' ? 'danger' : undefined, onClick: () => show({ command, entry }) })
    const actions = commandGroups<ActionMenuEntry>(
      crm || entry.renameVersion !== undefined ? [rename(entry.group, 'list', entry.id, entry.label, entry.renameVersion)] : [],
      crm || update ? [edit('iconColor')] : [],
      crm || !update ? [] : [edit('listAccess'), edit('listResources')],
      placement,
      board ? [{ id: 'boards', label: text('boards'), onClick: () => {
        setTarget(entry.id)
        go('/tasks/' + entry.id)
      } }] : [],
      !crm && entry.actions?.includes('delete') ? [edit('listDelete')] : [],
    )
    return menu(text('listActions') + ' · ' + entry.label, actions, entry.id, entry.pending)
  }
  function groups({ filters, lists: entries, order }: ReturnType<typeof useTaskLists>,
    target: (id: string, select: () => void) => React.Ref<HTMLButtonElement>): ShellMenuGroup[] {
    const result: ShellMenuGroup[] = [{
      id: 'task-filters', label: text('Task'),
      items: filters.map(({ id, label }) => ({ id, label, icon: filterIcons.get(id) ?? IconList,
        select: () => go('/tasks/' + id), actions: id === 'week' && menu(text('weekSettings'), weekPeriods.map(value => ({
          id: value, label: text(value + 'Week'), icon: period === value && <IconCheck />,
          onClick: () => setWeekPeriod(value),
        }))),
      })),
    }]
    function renameEditor(draft: Naming, source?: ListEntry) {
      return <TaskMenuName ref={input} dark={dark} initial={draft.initial} conflict={draft.conflict} finish={finishName}
        save={async (name, key) => {
          if (source?.group === 'crm') return alias({ ...source, label: name })
          if (draft.version === undefined) throw new RecordRequestError(403)
          const object = draft.kind === 'list' ? 'TaskList' : 'TaskFolder'
          try {
            const row = recordRow.parse(await request('records/' + object + '/' + draft.id, {
              method: 'PATCH', csrfToken, body: { values: { name }, version: draft.version }, idempotencyKey: key,
            }))
            if (row.id !== draft.id || row.version <= draft.version) throw new RecordRequestError(409)
            refresh()
          } catch (error) {
            if (error instanceof RecordRequestError && error.status === 409) {
              // A live update must not silently rebase the name being edited.
              refresh()
              const latest = await getRecordFields(object, draft.id, ['name'], csrfToken)
              const conflict = latest.values.name
              if (typeof conflict === 'string' && latest.ruleStates?.name?.visible !== false) {
                editName(current => current === draft ? { ...draft, version: latest.version, conflict } : current)
              }
            }
            throw error
          }
        }} />
    }
    function item(entry: ListEntry, parentId: string | null, placement?: ActionMenuEntry[]): ShellMenuItem {
      const select = () => go('/tasks/' + entry.id)
      const editor = editing?.kind === 'list' && editing.id === entry.id && editing.group === entry.group
        ? renameEditor(editing, entry) : undefined
      return {
        id: entry.id, label: entry.label, icon: catalogGlyph(entry.icon) ?? IconList, color: colorAccent(entry.color),
        layoutId: entry.group === 'crm' ? undefined : entry.id, parentId, nested: !!parentId,
        ref: entry.group === 'crm' ? undefined : target(entry.id, select), select, editor, actions: !editor && options(entry, placement),
      }
    }
    const current = navigation.current
    const personal = taskMenuLayout(entries.filter(item => item.group === 'personal'), current?.personal)
    const { rows, roots } = personal
    const folders = roots.filter(row => row.kind === 'folder')
    const editable = preferences.read.isSuccess && !!current && !navigation.failure
    function save(personal: TaskMenuRow[], expand?: string) {
      // The click that ends an edit can also change folder disclosure.
      navigation.setDraft(previous => {
        const latest = previous ?? current
        return { ...latest, personal,
          ...expand && { collapsed: { ...latest?.collapsed, ['personal-' + expand]: false } },
        }
      })
    }
    function place(id: string, parentId: string | null, before?: string) {
      const row = rows.find(row => row.id === id)
      if (!row || parentId && (row.kind === 'folder' || !folders.some(folder => folder.id === parentId))) return
      save(moveSibling(rows, row, parentId, before), parentId ?? undefined)
    }
    function placement(row: TaskMenuRow, folders: Folder[], move: typeof place) {
      const choices: ActionMenuEntry[] = []
      if (folders.length) choices.push({ id: 'folder', content: <FolderChoices dark={dark} label={text('moveToFolder')}
        folders={folders} row={row} place={move} /> })
      if (row.parentId) choices.push({ id: 'root', label: text('leaveFolder'), onClick: () => move(row.id, null) })
      return choices
    }
    function leaf(row: TaskMenuRow) {
      const entry = personal.byId.get(row.id)
      return entry ? [item(entry, row.parentId, editable ? placement(row, folders, place) : [])] : []
    }
    function folderRow(folder: Folder, group: Group): ShellMenuItem {
      const id = group + '-' + folder.id
      const expanded = !current?.collapsed?.[id]
      return { id, label: folder.label, layoutId: folder.id, icon: IconFolderOpen, expanded,
        select: () => navigation.setDraft({ ...current, collapsed: { ...current?.collapsed, [id]: expanded } }),
      }
    }
    function add(group: Group, items: ShellMenuItem[]) {
      const personal = group === 'personal'
      const commands: Command[] = []
      function command(kind: Naming['kind']) {
        const folder = kind === 'folder'
        const label = text(folder ? 'TaskFolderLabel' : 'list')
        commands.push({ id: kind, label, icon: folder ? <IconFolderOpen /> : <IconList />,
          onClick: () => editName({ group, kind, id: crypto.randomUUID() }) })
        if (editing?.group !== group || editing.kind !== kind || editing.initial !== undefined) return
        items.push({ id: editing.id, label, icon: folder ? IconFolderOpen : IconList, select: () => {},
          editor: <TaskMenuName ref={input} dark={dark} placeholder={label} finish={finishName} save={async (name, key) => {
            if (personal && folder) {
              save([...rows, { id: editing.id, kind: 'folder', label: name, parentId: null }])
              return
            }
            const values = { name, ...(!folder && canSetPrivate && { private: personal }) }
            const row = recordRow.parse(await request('records/' + (folder ? 'TaskFolder' : 'TaskList'), {
              method: 'POST', csrfToken, body: { values }, idempotencyKey: key,
            }))
            refresh()
            if (!folder) return row.id
          }} />,
        })
      }
      if (personal ? editable : canNameFolder) command('folder')
      if (canNameList && (personal ? canSetPrivate : !lists?.personalListsOnly)) command('list')
      if (!commands.length) return
      const label = i18n._('navigation.add') + ' · ' + text(group + 'Lists')
      return <ActionMenu appearance={action} label={label} items={commands} finalFocus={() => input.current ?? true}
        trigger={<ButtonControl label={label} iconOnly leading={<IconPlus />} appearance={{ ...action, size: 'xs' }} />} />
    }
    function finishName(open?: string) {
      editName(current => current === editing ? undefined : current)
      if (open) go('/tasks/' + open)
    }
    const items: ShellMenuItem[] = []
    for (const row of roots) {
      if (row.kind === 'list') {
        items.push(...leaf(row))
        continue
      }
      const folder = folderRow(row, 'personal')
      if (editing?.group === 'personal' && editing.kind === 'folder' && editing.id === row.id) {
        folder.editor = <TaskMenuName ref={input} dark={dark} initial={editing.initial} finish={finishName}
          save={label => save(rows.map(entry => entry === row ? { ...row, label } : entry))} />
      } else if (editable) {
        folder.actions = menu(t('more') + ' · ' + row.label, [
          rename('personal', 'folder', row.id, row.label),
          { id: 'delete', label: i18n._('navigation.delete'), tone: 'danger', onClick: () => save(removeSidebarEntry(rows, row)) },
        ])
      }
      items.push(folder)
      if (folder.expanded) items.push(...personal.children(row.id).flatMap(leaf))
    }
    result.push({
      id: 'tasks-personal', label: text('personalLists'), fixed: true, items,
      place: editable && !items.some(row => row.editor) ? place : undefined, actions: add('personal', items),
    })
    // A legacy folder containing just the owner's personal lists belongs
    // only in Personal. Mixed folders also appear through their shared lists.
    const owned = new Set(entries.filter(entry => entry.group === 'personal').map(entry => entry.folder?.id))
    const shared = taskMenuLayout(entries.filter(entry => entry.group === 'shared'), [],
      directory.entries.filter(folder => !owned.has(folder.id)))
    const sharedItems: ShellMenuItem[] = []
    const sharedFolders = shared.roots.filter(row => row.kind === 'folder')
    const visible = new Set(sharedFolders.map(row => row.id))
    const records = new Map(directory.entries.filter(row => visible.has(row.id)).map(row => [row.id, row]))
    // A linked label can survive field restrictions on the directory.
    // Only directory rows have a version and participate in root sorting.
    const sharedRoots = shared.roots.filter(row => row.kind === 'list' || records.has(row.id))
    const rankings = new Map<string | null, ReturnType<typeof order>>()
    function ranking(parentId: string | null) {
      if (!rankings.has(parentId)) rankings.set(parentId, order('shared', parentId, records))
      return rankings.get(parentId)
    }
    function placeShared(id: string, parentId: string | null, before?: string) {
      const row = shared.rows.find(row => row.id === id)
      if (move.isPending || !row || parentId && (row.kind === 'folder' || !visible.has(parentId))) return
      const moving = row.parentId !== parentId
      const incoming = moving ? shared.byId.get(id)?.placement : undefined
      if (moving && !incoming) return
      const siblings = (parentId ? shared.children(parentId) : sharedRoots).filter(row => row.id !== id)
      const index = before ? siblings.findIndex(row => row.id === before) : siblings.length
      if (index < 0) return
      const destination = moving ? order('shared', parentId, records, incoming) : ranking(parentId)
      const changes = destination?.canMove(id) ? destination.change(id, index) : []
      setUnavailable(typeof changes === 'string')
      if (typeof changes === 'string') return
      if (incoming) {
        const change = changes.find(change => change.id === id)
        if (change) change.values.folderId = parentId
        else changes.push({ id, version: incoming.version, values: { folderId: parentId } })
      }
      if (changes.length) move.mutate(changes)
      if (parentId && current?.collapsed?.['shared-' + parentId]) {
        navigation.setDraft({ ...current, collapsed: { ...current.collapsed, ['shared-' + parentId]: false } })
      }
    }
    function addList(row: TaskMenuRow) {
      const entry = shared.byId.get(row.id)!
      const place = entry.placement && (row.parentId || sharedFolders.length)
      const choices = place && !move.isPending ? placement(row, sharedFolders, placeShared) : []
      sharedItems.push({ ...item(entry, row.parentId, choices),
        draggable: !!place || !!ranking(row.parentId)?.canMove(row.id) })
    }
    for (const row of shared.roots) {
      if (row.kind === 'list') addList(row)
      else {
        const folder = folderRow(row, 'shared')
        folder.draggable = !!ranking(null)?.canMove(row.id)
        const entry = records.get(row.id)
        if (!entry) folder.layoutId = undefined
        if (editing?.group === 'shared' && editing.kind === 'folder' && editing.id === row.id) {
          folder.editor = renameEditor(editing)
        } else if (entry) {
          const commands = entry.rename ? [rename('shared', 'folder', row.id, row.label, entry.row.version)] : []
          folder.actions = menu(t('more') + ' · ' + row.label, commands, folder.id, entry.pending)
        }
        sharedItems.push(folder)
        if (folder.expanded) shared.children(row.id).forEach(addList)
      }
    }
    result.push({
      id: 'tasks-shared', label: text('sharedLists'), items: sharedItems, fixed: true,
      actions: add('shared', sharedItems),
      place: !move.isPending && !sharedItems.some(row => row.editor) ? placeShared : undefined,
    })
    result.push({ id: 'tasks-crm', label: labels('crm'),
      items: entries.filter(entry => entry.group === 'crm').map(entry => item(entry, null)),
    })
    return result
  }
  function done(id?: string) {
    // Release the dialog's navigation guard before routing to the saved list.
    if (id) flushSync(() => show(undefined))
    else show(undefined)
    refresh()
    if (id) go('/tasks/' + id)
  }
  function refresh() {
    for (const key of ['task-lists', 'task-list', 'task-workspace', 'task-catalog', 'workspace-calendar', 'trash-overview']) {
      void client.invalidateQueries({ queryKey: ['crm', key] })
    }
  }
  const content = <>
    {directory.error && <Alert dark={dark} tone="error" title={problem(directory.error) + ' · ' + t('retry')}
      onClick={() => void directory.refetch()} />}
    {!!navigation.failure && <Alert dark={dark} tone="error" title={problem(navigation.failure)} onClick={navigation.reload} />}
    {unavailable || move.isError ? <Alert dark={dark} tone="error"
      title={unavailable ? text('listOrderUnavailable') : problem(move.error)}
      dismiss={{ label: t('close'), onClick: () => { setUnavailable(false); move.reset() } }} /> : null}
    {dialog && <ListDialog key={dialog.command + dialog.entry.id} dark={dark} csrfToken={csrfToken} edit={dialog}
      close={() => show(undefined)} done={done}
      alias={entry => {
        alias(entry)
        show(undefined)
      }} />}
  </>
  return { groups, content, weekStart, setWeekPeriod, crm: navigation.current?.crm, boardTarget: target, clearTarget: () => setTarget(undefined) }
}

function ListDialog({ edit, close, done, dark, csrfToken, alias }: Screen & {
  edit: Edit; close: () => void; done: (id?: string) => void
  alias: (entry: ListEntry) => void
}) {
  const { t, i18n, primary, problem } = useLabels(dark)
  const text = (key: string) => i18n._('tasks.' + key)
  const subject = useSubject()
  const { entry, command } = edit
  const crm = entry.group === 'crm'
  const [patch, change] = useState<RecordValues>({})
  const [invalid, report] = useState<Record<string, string | undefined>>({})
  const schema = useQuery({ ...schemaQuery(subject, 'TaskList', i18n.locale), enabled: !crm })
  const fields = schema.data?.fields
  const section = command in sections ? sections[command as keyof typeof sections] : []
  const access = command === 'listAccess'
  const requested = access ? ['private', ...section] : command === 'listDelete' ? ['name'] : section
  const projection = requested.filter(name => fields?.[name])
  const record = useQuery({
    ...quiet, queryKey: ['crm', 'task-list', subject, entry.id, projection], enabled: !crm && !!projection.length,
    queryFn: ({ signal }) => getRecordFields('TaskList', entry.id, projection, csrfToken, signal, { includeAvatar: access }),
  })
  const row = record.isSuccess ? record.data : undefined
  const rights = useCapabilities(schema.data && { schema: schema.data, dark, csrfToken }, row ? [row.id] : [], false, row?.version)
  const grants = rights.isSuccess ? rights.data.find(item => item.id === row?.id && item.version === row?.version)?.actions : undefined
  const can = (name: string) => crm || (!!grants?.includes('update') && fields?.[name]?.update &&
    (!fields[name].relation || grants.includes('relate')) &&
    row?.ruleStates?.[name]?.editable !== false && row?.ruleStates?.[name]?.visible !== false)
  const get = (name: string) => Object.hasOwn(patch, name) ? patch[name] : row?.values[name]
  const read = (name: string) => {
    const value = get(name)
    return typeof value === 'string' ? value : undefined
  }
  const icon = Object.hasOwn(patch, 'icon') ? read('icon') : crm ? entry.icon : read('icon')
  const color = Object.hasOwn(patch, 'color') ? read('color') : crm ? entry.color : read('color')
  const personal = row?.values.private === true
  const members = row?.values.members
  const sharing = !personal || (get('sharingEnabled') ?? (Array.isArray(members) && members.length > 0)) === true
  // Pin the first edited revision across all sections. Only a deliberate
  // retry after a failed write can attach the patch to a newer revision.
  const [baseline, pin] = useState<RecordRow>()
  const [review, setReview] = useState<{ revision: string; count: number; replacement: RelationRecord | null }>()
  const rebooking = useTaskRebooking(dark, csrfToken)
  function editValues(values: RecordValues) {
    setReview(undefined)
    if (!retry) save.reset()
    pin(first => first ?? row)
    change(old => {
      const patch = { ...old, ...values }
      const original = baseline ?? row
      if (original) {
        for (const key of Object.keys(values)) {
          if (patch[key] === original.values[key]) delete patch[key]
        }
      }
      return patch
    })
  }
  const key = useRef<{ hash: string; id: string }>(undefined)
  const save = useMutation({
    ...quiet,
    mutationFn: async (assigneeId: string | null | undefined) => {
      if (!row) throw new RecordRequestError(409)
      // Legacy lists infer sharing from membership. Removing the last
      // invitation should not turn the switch off. An explicit pause from
      // another editor must survive a retry of a membership-only change.
      const legacy = personal && row.values.sharingEnabled === null && sharing &&
        Array.isArray(patch.members) && !patch.members.length
      const values = { ...(legacy && { sharingEnabled: true }), ...patch }
      const rebookings: Record<string, Rebooking> = {}
      for (;;) {
        const body = { version: baseline?.version ?? row.version, values,
          ...(review && { assignmentResolution: { revision: review.revision, assigneeId,
            ...(Object.keys(rebookings).length && { rebookings }),
          } }),
        }
        const hash = hashKey([body])
        if (key.current?.hash !== hash) key.current = { hash, id: crypto.randomUUID() }
        try {
          return recordRow.parse(await request('records/TaskList/' + row.id, {
            method: 'PATCH', csrfToken, body, idempotencyKey: key.current.id,
          }))
        } catch (error) {
          if (!access || !(error instanceof RecordRequestError)) throw error
          const params = error.issues.find(issue => issue.code === 'task_list_assignments')?.params
          if (typeof params?.revision === 'string' && typeof params.count === 'number' && params.count > 0) {
            return { revision: params.revision, count: params.count, replacement: null }
          }
          if (!assigneeId || !review || Object.keys(rebookings).length >= review.count) throw error
          const choice = await rebooking.resolveAssignment(error, assigneeId, rebookings)
          if (!choice) return
          rebookings[choice.task] = choice.rebook
        }
      }
    },
    onError: async error => {
      if (!row || !(error instanceof RecordRequestError) || error.status !== 409) return
      setReview(undefined)
      const latest = await record.refetch()
      if (latest.isSuccess) pin(latest.data)
    },
    onSuccess: row => {
      if (!row) return
      if ('revision' in row) return setReview(row)
      const lostAccess = access && !personal && !Object.keys(row.values).length
      done(lostAccess ? 'all' : undefined)
    },
  })
  const title = text(command)
  const error = crm ? undefined : schema.error ?? record.error ?? rights.error ?? save.error
  const ready = crm || fields && (!projection.length || row && grants)
  const basic = command === 'iconColor'
  const canShare = !!row && !record.error && !rights.error && Object.hasOwn(row.values, 'private') &&
    row.ruleStates?.private?.visible !== false && Array.isArray(members) && can('members') &&
    (!personal || Object.hasOwn(row.values, 'sharingEnabled') && can('sharingEnabled'))
  const editable = basic ? can('icon') && can('color') :
    access ? canShare : section.some(can)
  const disabled = !ready || !editable || save.isPending ||
    !Object.keys(patch).length || Object.values(invalid).some(Boolean)
  if (command === 'listDelete' && row && schema.data && grants?.includes('delete')) {
    return <Lifecycle dark={dark} csrfToken={csrfToken} schema={schema.data} row={row} operation="delete"
      onDismiss={close} done={() => done('all')} />
  }
  const retry = save.error instanceof RecordRequestError && save.error.status === 409
  const submit = () => {
    if (disabled || review && !review.replacement) return
    if (crm) alias({ ...entry, icon, color })
    else save.mutate(review?.replacement?.id)
  }
  return <>
    <SettingsDialog title={title} dark={dark} onClose={close} busy={save.isPending}
      dirty={!!Object.keys(patch).length || Object.values(invalid).some(Boolean)} cancelLabel={t('cancel')} onSubmit={submit}
      actions={<>
        {review && ready && editable && <ButtonControl label={text('unassignTasks')} appearance={dialogSecondary(dark)}
          disabled={disabled} onClick={() => save.mutate(null)} />}
        {ready && editable && <ButtonControl type="submit" label={retry ? i18n._('settings.retry') : text('save')}
          appearance={{ ...primary, size: 'md' }} disabled={disabled || !!review && !review.replacement} />}
      </>}>
      {!!error && <Alert dark={dark} tone="error" title={error instanceof RecordRequestError && error.issues.length
        ? taskIssueText(error.issues, i18n) : problem(error)} />}
      {!ready ? !error && <ShellLoading>{t('loading')}</ShellLoading> : !editable ?
        <Alert dark={dark} tone="warning" title={t('denied')} /> : basic ? <>
          {can('icon') && can('color') && <CrmField label={text('iconColor')} fieldType="text" widthUnits="full" dark={dark}>
            {control => <ColorIconField dark={dark} label={control.label} icon={icon} color={color}
              onChange={next => editValues({
                ...next.icon !== icon && { icon: next.icon ?? null },
                ...next.color !== color && { color: next.color ?? null },
              })} />}
          </CrmField>}
        </> : access && row && fields ? <div className="grid min-w-0 gap-2" inert={save.isPending}>
          <CrmField label={text('field.sharingEnabled')} fieldType="boolean" standalone hideLabel widthUnits="full"
            dark={dark} disabled={!personal}>
            {control => <SwitchControl {...control} appearance={{ ...control.appearance, variant: 'none' }} checked={sharing}
              onCheckedChange={sharingEnabled => editValues({ sharingEnabled })} />}
          </CrmField>
          <div hidden={!sharing}>
            <RecordInput dark={dark} csrfToken={csrfToken} name="members" mode="admin" relationView="tags"
              row={{ ...row, values: { ...row.values, ...patch } }} field={taskField('members', fields.members, text)}
              onChange={editValues} />
            <p className="text-sm text-muted">{text(personal ? 'personalSharingHint' : 'sharedSharingHint')}</p>
          </div>
          {review && <div className="grid gap-2 border-t border-divider pt-2">
            <p role="status" className="text-sm font-semibold">{text('affectedTasks')} ({review.count})</p>
            <p className="text-sm text-muted">{text('assignmentHint')}</p>
            <RecordPicker dark={dark} csrfToken={csrfToken} label={text('newAssignee')} object="User" titleField="name"
              candidateIds={listAssignees({ ...row, values: { ...row.values, ...patch } }, subject)}
              value={review.replacement} change={replacement => { save.reset(); setReview({ ...review, replacement }) }} />
          </div>}
        </div> : row && fields && section.filter(can).map(key =>
          <RecordInput key={key} dark={dark} csrfToken={csrfToken} name={key} mode="admin"
            row={{ ...row, values: { ...row.values, ...patch } }} field={taskField(key, fields[key], text)}
            onInvalid={(name, issue) => report(old => ({ ...old, [name]: issue }))}
            onChange={editValues} />)}
    </SettingsDialog>
    {rebooking.dialog}
  </>
}
