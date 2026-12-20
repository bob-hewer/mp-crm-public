import { IconCalendarDue, IconCalendarWeek, IconClockExclamation, IconCheck, IconInbox, IconList, IconListCheck, IconUserCheck, IconUserMinus } from '@tabler/icons-react'
import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { getRecordFields, RecordRequestError, recordRow, request, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { ActionMenu, commandGroups, type Command } from '../ui/ActionMenu'
import { catalogGlyph } from '../ui/CatalogIcon'
import { ColorIconField, colorAccent } from '../ui/ColorIconField'
import { CrmField } from '../ui/CrmField'
import { SwitchControl } from '../ui/ValueControls'
import { Modal } from '../ui/Modal'
import { MoreButton } from '../ui/MoreButton'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useShellLabels } from '../ui/shell/shell-labels'
import type { ShellMenuGroup } from '../ui/shell/ShellSidebar'
import type { RelationRecord } from '../ui/RelationControl'
import { RecordInput } from './RecordInput'
import { RecordPicker } from './RecordPicker'
import { Lifecycle } from './Trash'
import { taskField, taskIssueText } from './TaskPlanReview'
import { listAssignees, type TaskChange } from './task-model'
import { usePersonalDocument, type WorkspacePreferences } from './record-view-settings'
import { quiet, schemaQuery, useCapabilities, useLabels, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import { saveTaskListOrder, taskNavigation, weekPeriods, type WeekPeriod, type ListEntry, type useTaskLists } from './task-lists'

const filterIcons = new Map([
  ['inbox', IconInbox], ['all', IconListCheck], ['mine', IconUserCheck], ['unassigned', IconUserMinus],
  ['today', IconCalendarDue], ['week', IconCalendarWeek], ['overdue', IconClockExclamation],
])
const sections = {
  listAccess: ['sharingEnabled', 'members'],
  listFolder: ['folder', 'position'],
  listResources: ['bookingEnabled'],
}
type ListCommand = 'listAppearance' | 'listDelete' | keyof typeof sections
type Edit = { command: ListCommand; entry: ListEntry } | { command: 'createPersonal' | 'createShared'; entry?: never }
type Screen = { dark: boolean; csrfToken: string }

export function useTaskMenu({ dark, csrfToken, preferences, catalog, go }: Screen & {
  preferences: WorkspacePreferences; catalog: CatalogItem[]; go: (path: string) => void
}) {
  const { t, i18n, action, problem } = useLabels(dark)
  const text = (key: string) => i18n._('tasks.' + key)
  const labels = useShellLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const navigation = usePersonalDocument('taskNavigation', taskNavigation, preferences)
  const period = navigation.current?.weekStart ?? 'calendar'
  const weekStart = period === 'today' ? period : preferences.values.firstDayOfWeek
  const setWeekPeriod = (value: WeekPeriod) => navigation.setDraft({ ...navigation.current, weekStart: value })
  const [dialog, show] = useState<Edit>()
  const lists = catalog.find(item => item.object === 'TaskList')
  const board = catalog.find(item => item.object === 'TaskBoard')
  const [target, setTarget] = useState<string>()
  const client = useQueryClient()
  const [unavailable, setUnavailable] = useState(false)
  const move = useMutation({
    ...quiet, mutationFn: (changes: TaskChange[]) => saveTaskListOrder(changes, csrfToken),
    onSettled: async (_, error) => {
      // Another user may have changed a list while it was being dragged.
      // Never retain an optimistic order or reuse stale versions on failure.
      const queries = ['task-lists', 'task-list', 'task-catalog'].map(key => ['crm', key])
      if (error) queries.push(['crm', 'rights', 'TaskList'])
      await Promise.all(queries.map(queryKey => client.invalidateQueries({ queryKey })))
    },
  })
  function menu(label: string, items: Command[]) {
    return <ActionMenu appearance={action} label={label} items={items}
      trigger={<MoreButton aria-label={label} className="h-control-sm w-5" />} />
  }
  function options(entry: ListEntry) {
    const crm = entry.group === 'crm'
    const update = entry.actions?.includes('update')
    const edit = (command: ListCommand, label = text(command)): Command =>
      ({ id: command, label, onClick: () => show({ command, entry }) })
    const actions = commandGroups(
      crm || update ? [edit('listAppearance', t('renameView') + ' · ' + text('iconColor'))] : [],
      crm || !update ? [] : [edit('listAccess'), edit('listFolder'), edit('listResources')],
      board ? [{ id: 'boards', label: text('boards'), onClick: () => {
        setTarget(entry.id)
        go('/tasks/' + entry.id)
      } }] : [],
      !crm && entry.actions?.includes('delete') ? [edit('listDelete')] : [],
    )
    return actions.length ? menu(text('listActions') + ' · ' + entry.label, actions) : undefined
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
    for (const group of ['personal', 'shared', 'crm'] as const) {
      const command = group === 'personal' ? 'createPersonal' : 'createShared'
      const ranking = order(group)
      result.push({
        id: 'tasks-' + group, label: group === 'crm' ? labels('crm') : text(group + 'Lists'),
        add: group !== 'crm' && lists?.actions.includes('create') && (group === 'personal' || !lists.personalListsOnly) ?
          { label: text(command), onClick: () => show({ command }) } : undefined,
        move: ranking && ((id, index) => {
          if (move.isPending || !ranking.canMove(id)) return
          const changes = ranking.change(id, index)
          setUnavailable(typeof changes === 'string')
          if (typeof changes !== 'string' && changes.length) move.mutate(changes)
        }),
        items: entries.filter(item => item.group === group).map(entry => {
          const select = () => go('/tasks/' + entry.id)
          return {
            id: entry.id, label: entry.label, icon: catalogGlyph(entry.icon) ?? IconList, color: colorAccent(entry.color),
            ref: group === 'crm' ? undefined : target(entry.id, select),
            draggable: !move.isPending && ranking?.canMove(entry.id), select, actions: options(entry),
          }
        }),
      })
    }
    return result
  }
  function done(id?: string) {
    show(undefined)
    for (const key of ['task-lists', 'task-list', 'task-workspace', 'task-catalog', 'workspace-calendar', 'trash-overview']) {
      void client.invalidateQueries({ queryKey: ['crm', key] })
    }
    if (id) go('/tasks/' + id)
  }
  const content = <>
    {!!navigation.failure && <Alert dark={dark} tone="error" title={problem(navigation.failure)} onClick={navigation.reload} />}
    {unavailable || move.isError ? <Alert dark={dark} tone="error"
      title={unavailable ? text('listOrderUnavailable') : problem(move.error)}
      dismiss={{ label: t('close'), onClick: () => { setUnavailable(false); move.reset() } }} /> : null}
    {dialog && <ListDialog key={dialog.command + dialog.entry?.id} dark={dark} csrfToken={csrfToken} edit={dialog}
      close={() => show(undefined)} done={done}
      alias={entry => {
        const { id, label, color, icon } = entry
        navigation.setDraft({ ...navigation.current, crm: { ...navigation.current?.crm, [id]: {
          label, ...(icon && { icon }), ...(color && { color }),
        } } })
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
  const crm = entry?.group === 'crm'
  const create = !entry
  const [patch, change] = useState<RecordValues>({})
  const [invalid, report] = useState<Record<string, string | undefined>>({})
  const schema = useQuery({ ...schemaQuery(subject, 'TaskList', i18n.locale), enabled: !crm })
  const fields = schema.data?.fields
  const section = command in sections ? sections[command as keyof typeof sections] : []
  const access = command === 'listAccess'
  const requested = access ? ['private', ...section] : command === 'listAppearance' ? ['name', 'icon', 'color'] :
    command === 'listDelete' ? ['name'] : section
  const projection = requested.filter(name => fields?.[name])
  const record = useQuery({
    ...quiet, queryKey: ['crm', 'task-list', subject, entry?.id, projection], enabled: !!entry && !crm && !!projection.length,
    queryFn: ({ signal }) => getRecordFields('TaskList', entry!.id, projection, csrfToken, signal, { includeAvatar: access }),
  })
  const row = record.data
  const rights = useCapabilities(schema.data && { schema: schema.data, dark, csrfToken }, row ? [row.id] : [], false, row?.version)
  const grants = rights.data?.find(item => item.id === row?.id && item.version === row?.version)?.actions
  const can = (name: string) => crm || (create ? fields?.[name]?.create : !!grants?.includes('update') && fields?.[name]?.update &&
    (!fields[name].relation || grants.includes('relate')) &&
    row?.ruleStates?.[name]?.editable !== false && row?.ruleStates?.[name]?.visible !== false)
  const get = (name: string) => Object.hasOwn(patch, name) ? patch[name] : row?.values[name]
  const read = (name: string) => {
    const value = get(name)
    return typeof value === 'string' ? value : undefined
  }
  const name = read('name') ?? (crm ? entry.label : '')
  const icon = Object.hasOwn(patch, 'icon') ? read('icon') : crm ? entry.icon : read('icon')
  const color = Object.hasOwn(patch, 'color') ? read('color') : crm ? entry.color : read('color')
  const personal = row?.values.private === true
  const members = row?.values.members
  const sharing = !personal || (get('sharingEnabled') ?? (Array.isArray(members) && members.length > 0)) === true
  // A background refresh must not silently rebase a pending membership replacement.
  const [accessVersion, setAccessVersion] = useState<number>()
  const [review, setReview] = useState<{ revision: string; count: number; replacement: RelationRecord | null }>()
  function editAccess(values: RecordValues) {
    setReview(undefined)
    save.reset()
    setAccessVersion(version => version ?? row?.version)
    change(old => ({ ...old, ...values }))
  }
  const key = useRef<{ hash: string; id: string }>(undefined)
  const save = useMutation({
    ...quiet,
    mutationFn: async (assigneeId: string | null | undefined) => {
      const values = { ...patch, ...('name' in patch && { name: name.trim() }),
        ...(create && can('private') && { private: command === 'createPersonal' }) }
      const body = row ? { version: accessVersion ?? row.version, values,
        ...(review && { assignmentResolution: { revision: review.revision, assigneeId } }),
      } : { values }
      const hash = hashKey([body])
      if (key.current?.hash !== hash) key.current = { hash, id: crypto.randomUUID() }
      try {
        return recordRow.parse(await request('records/TaskList' + (row ? '/' + row.id : ''), {
          method: row ? 'PATCH' : 'POST', csrfToken, body, idempotencyKey: key.current.id,
        }))
      } catch (error) {
        if (access && error instanceof RecordRequestError) {
          const params = error.issues.find(issue => issue.code === 'task_list_assignments')?.params
          if (typeof params?.revision === 'string' && typeof params.count === 'number' && params.count > 0) {
            return { revision: params.revision, count: params.count, replacement: null }
          }
        }
        throw error
      }
    },
    onSuccess: row => {
      if ('revision' in row) return setReview(row)
      const lostAccess = access && !personal && !Object.keys(row.values).length
      done(create ? row.id : lostAccess ? 'all' : undefined)
    },
  })
  const title = text(command)
  const error = crm ? undefined : schema.error ?? record.error ?? rights.error ?? save.error
  const ready = crm || fields && (create || !projection.length || row && grants)
  const basic = create || command === 'listAppearance'
  const canShare = !!row && !record.error && !rights.error && Object.hasOwn(row.values, 'private') &&
    row.ruleStates?.private?.visible !== false && Array.isArray(members) && can('members') &&
    (!personal || Object.hasOwn(row.values, 'sharingEnabled') && can('sharingEnabled'))
  const editable = basic ? can('name') && (command !== 'createPersonal' || can('private')) :
    access ? canShare : section.some(can)
  const disabled = !ready || !editable || save.isPending || basic && !name.trim() ||
    !Object.keys(patch).length || Object.values(invalid).some(Boolean)
  if (command === 'listDelete' && row && schema.data && grants?.includes('delete')) {
    return <Lifecycle dark={dark} csrfToken={csrfToken} schema={schema.data} row={row} operation="delete"
      onDismiss={close} done={() => done('all')} />
  }
  return <Modal title={title} open onClose={() => { if (!save.isPending) close() }}>
    <form className="grid w-md max-w-full gap-3 p-3" onSubmit={event => {
      event.preventDefault()
      if (disabled || review && !review.replacement) return
      if (crm) alias({ ...entry, label: name.trim(), icon, color })
      else save.mutate(review?.replacement?.id)
    }}>
      <h2 className="font-semibold">{title}</h2>
      {!!error && <Alert dark={dark} tone="error" title={error instanceof RecordRequestError && error.issues.length
        ? taskIssueText(error.issues, i18n) : problem(error)} />}
      {!ready ? !error && <ShellLoading>{t('loading')}</ShellLoading> : !editable ?
        <Alert dark={dark} tone="warning" title={t('denied')} /> : basic ? <>
          <CrmField label={text('field.name')} fieldType="short_text" widthUnits="full" dark={dark} required>
            {control => <InputControl {...control} autoFocus value={name} maxLength={128}
              onValueChange={name => change(old => ({ ...old, name }))} />}
          </CrmField>
          {can('icon') && can('color') && <CrmField label={text('iconColor')} fieldType="text" widthUnits="full" dark={dark}>
            {control => <ColorIconField dark={dark} label={control.label} icon={icon} color={color}
              onChange={next => change(old => ({ ...old, icon: next.icon ?? null, color: next.color ?? null }))} />}
          </CrmField>}
        </> : access && row && fields ? <div className="grid min-w-0 gap-2" inert={save.isPending}>
          <CrmField label={text('field.sharingEnabled')} fieldType="boolean" standalone hideLabel widthUnits="full"
            dark={dark} disabled={!personal}>
            {control => <SwitchControl {...control} appearance={{ ...control.appearance, variant: 'none' }} checked={sharing}
              onCheckedChange={sharingEnabled => editAccess({ sharingEnabled })} />}
          </CrmField>
          <div hidden={!sharing}>
            <RecordInput dark={dark} csrfToken={csrfToken} name="members" mode="admin" relationView="tags"
              row={{ ...row, values: { ...row.values, ...patch } }} field={taskField('members', fields.members, text)}
              onChange={values => editAccess({ ...(personal && { sharingEnabled: true }), ...values })} />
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
            onChange={values => change(old => ({ ...old, ...values }))} />)}
      <div className="flex flex-wrap justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={save.isPending} onClick={close} />
        {review && ready && editable && <ButtonControl label={text('unassignTasks')} appearance={dialogSecondary(dark)}
          disabled={disabled} onClick={() => save.mutate(null)} />}
        {ready && editable && <ButtonControl type="submit" label={text(create ? 'create' : 'save')} appearance={{ ...primary, size: 'md' }}
          disabled={disabled || !!review && !review.replacement} />}
      </div>
    </form>
  </Modal>
}
