import { IconCalendarDue, IconCalendarWeek, IconClockExclamation, IconCheck, IconInbox, IconList, IconListCheck, IconUserCheck } from '@tabler/icons-react'
import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { getRecordFields, recordRow, request, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { ActionMenu, commandGroups, type Command } from '../ui/ActionMenu'
import { catalogGlyph } from '../ui/CatalogIcon'
import { ColorIconField, colorAccent } from '../ui/ColorIconField'
import { CrmField } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { MoreButton } from '../ui/MoreButton'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { useShellLabels } from '../ui/shell/shell-labels'
import type { ShellMenuGroup } from '../ui/shell/ShellSidebar'
import { RecordInput } from './RecordInput'
import { Lifecycle } from './Trash'
import { taskField } from './TaskPlanReview'
import { taskSections, type TaskChange } from './task-model'
import { useTaskEditor } from './TaskEditor'
import { usePersonalDocument, type WorkspacePreferences } from './record-view-settings'
import { quiet, schemaQuery, useCapabilities, useLabels, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import { saveTaskListOrder, taskNavigation, weekStarts, type ListEntry, type useTaskLists } from './task-lists'

const filterIcons = new Map([
  ['inbox', IconInbox], ['all', IconListCheck], ['mine', IconUserCheck],
  ['today', IconCalendarDue], ['week', IconCalendarWeek], ['overdue', IconClockExclamation],
])
const sections = {
  listAccess: ['private', 'members'],
  listBoards: ['board'],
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
  const weekStart = navigation.current?.weekStart ?? 'monday'
  const [dialog, show] = useState<Edit>()
  const lists = catalog.find(item => item.object === 'TaskList')
  const board = catalog.find(item => item.object === 'TaskBoard')
  const [target, setTarget] = useState<string>()
  const editor = useTaskEditor({ dark, csrfToken })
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
  const loadBoard = useMutation({
    ...quiet, mutationFn: (id: string) => getRecordFields('TaskBoard', id, taskSections.TaskBoard, csrfToken),
    onSuccess: row => editor.show({ object: 'TaskBoard', mode: 'TaskBoard', row }),
  })
  function menu(label: string, items: Command[]) {
    return <ActionMenu appearance={action} label={label} items={items}
      trigger={<MoreButton aria-label={label} className="h-control-sm w-5" />} />
  }
  function options(entry: ListEntry) {
    const crm = entry.group === 'crm'
    const update = lists?.actions.includes('update')
    const edit = (command: ListCommand, label = text(command)): Command =>
      ({ id: command, label, onClick: () => show({ command, entry }) })
    const actions = commandGroups(
      crm || update ? [edit('listAppearance', t('renameView') + ' · ' + text('iconColor'))] : [],
      crm || !update ? [] : [edit('listAccess'), edit('listFolder'), edit('listBoards'), edit('listResources')],
      board ? [{ id: 'boards', label: text('boardView'), onClick: () => {
        setTarget(entry.id)
        go('/tasks/' + entry.id)
      } }] : [],
      !crm && lists?.actions.includes('delete') ? [edit('listDelete')] : [],
    )
    return actions.length ? menu(text('listActions') + ' · ' + entry.label, actions) : undefined
  }
  function groups({ filters, lists: entries, order }: ReturnType<typeof useTaskLists>): ShellMenuGroup[] {
    const result: ShellMenuGroup[] = [{
      id: 'task-filters', label: text('Task'),
      items: filters.map(({ id, label }) => ({ id, label, icon: filterIcons.get(id) ?? IconList,
        select: () => go('/tasks/' + id), actions: id === 'week' && menu(text('weekSettings'), weekStarts.map(value => ({
          id: value, label: text(value + 'Week'), icon: weekStart === value && <IconCheck />,
          onClick: () => navigation.setDraft({ ...navigation.current, weekStart: value }),
        }))),
      })),
    }]
    for (const group of ['personal', 'shared', 'crm'] as const) {
      const command = group === 'personal' ? 'createPersonal' : 'createShared'
      const ranking = order(group)
      result.push({
        id: 'tasks-' + group, label: group === 'crm' ? labels('crm') : text(group + 'Lists'),
        add: group !== 'crm' && lists?.actions.includes('create') ?
          { label: text(command), onClick: () => show({ command }) } : undefined,
        move: ranking && ((id, index) => {
          if (move.isPending || !ranking.canMove(id)) return
          const changes = ranking.change(id, index)
          setUnavailable(typeof changes === 'string')
          if (typeof changes !== 'string' && changes.length) move.mutate(changes)
        }),
        items: entries.filter(item => item.group === group).map(entry => ({
          id: entry.id, label: entry.label, icon: catalogGlyph(entry.icon) ?? IconList, color: colorAccent(entry.color),
          draggable: !move.isPending && ranking?.canMove(entry.id),
          select: () => go('/tasks/' + entry.id), actions: options(entry),
        })),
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
    {loadBoard.isError && <Alert dark={dark} tone="error" title={problem(loadBoard.error)} />}
    {editor.content}
    {dialog && <ListDialog key={dialog.command + dialog.entry?.id} dark={dark} csrfToken={csrfToken} edit={dialog}
      close={() => show(undefined)} done={done} editBoard={board?.actions.includes('update') ? id => {
        show(undefined)
        loadBoard.mutate(id)
      } : undefined}
      alias={entry => {
        const { id, label, color, icon } = entry
        navigation.setDraft({ ...navigation.current, crm: { ...navigation.current?.crm, [id]: {
          label, ...(icon && { icon }), ...(color && { color }),
        } } })
        show(undefined)
      }} />}
  </>
  return { groups, content, weekStart, crm: navigation.current?.crm, boardTarget: target, clearTarget: () => setTarget(undefined) }
}

function ListDialog({ edit, close, done, dark, csrfToken, alias, editBoard }: Screen & {
  edit: Edit; close: () => void; done: (id?: string) => void
  alias: (entry: ListEntry) => void; editBoard?: (id: string) => void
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
  const requested = command === 'listAppearance' ? ['name', 'icon', 'color'] : command === 'listDelete' ? ['name'] :
    command === 'listResources' ? [...section, 'board'] : section
  const projection = requested.filter(name => fields?.[name])
  const record = useQuery({
    ...quiet, queryKey: ['crm', 'task-list', subject, entry?.id, projection], enabled: !!entry && !crm && !!projection.length,
    queryFn: ({ signal }) => getRecordFields('TaskList', entry!.id, projection, csrfToken, signal),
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
  const key = useRef<{ hash: string; id: string }>(undefined)
  const save = useMutation({
    ...quiet,
    mutationFn: async () => {
      const values = { ...patch, ...('name' in patch && { name: name.trim() }),
        ...(create && can('private') && { private: command === 'createPersonal' }) }
      const body = row ? { version: row.version, values } : { values }
      const hash = hashKey([body])
      if (key.current?.hash !== hash) key.current = { hash, id: crypto.randomUUID() }
      return recordRow.parse(await request('records/TaskList' + (row ? '/' + row.id : ''), {
        method: row ? 'PATCH' : 'POST', csrfToken, body, idempotencyKey: key.current.id,
      }))
    },
    onSuccess: row => done(create ? row.id : undefined),
  })
  const title = text(command)
  const error = crm ? undefined : schema.error ?? record.error ?? rights.error ?? save.error
  const ready = crm || fields && (create || !projection.length || row && grants)
  const basic = create || command === 'listAppearance'
  const editable = basic ? can('name') && (command !== 'createPersonal' || can('private')) : section.some(can)
  const boardId = row?.values.boardId
  const disabled = !ready || !editable || save.isPending || basic && !name.trim() ||
    !Object.keys(patch).length || Object.values(invalid).some(Boolean)
  if (command === 'listDelete' && row && schema.data && grants?.includes('delete')) {
    return <Lifecycle dark={dark} csrfToken={csrfToken} schema={schema.data} row={row} operation="delete"
      onDismiss={close} done={() => done('all')} />
  }
  return <Modal title={title} open onClose={() => { if (!save.isPending) close() }}>
    <form className="grid w-md max-w-full gap-3 p-3" onSubmit={event => {
      event.preventDefault()
      if (disabled) return
      if (crm) alias({ ...entry, label: name.trim(), icon, color })
      else save.mutate()
    }}>
      <h2 className="font-semibold">{title}</h2>
      {!!error && <Alert dark={dark} tone="error" title={problem(error)} />}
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
        </> : row && fields && section.filter(can).map(key =>
          <RecordInput key={key} dark={dark} csrfToken={csrfToken} name={key} mode="admin"
            row={{ ...row, values: { ...row.values, ...patch } }} field={taskField(key, fields[key], text)}
            onInvalid={(name, issue) => report(old => ({ ...old, [name]: issue }))}
            onChange={values => change(old => ({ ...old, ...values }))} />)}
      {command === 'listResources' && editBoard && typeof boardId === 'string' && row?.ruleStates?.board?.visible !== false &&
        <ButtonControl appearance={dialogSecondary(dark)} label={text('boardLimits') + (row?.values.boardName ? ' · ' + row.values.boardName : '')}
          onClick={() => editBoard(boardId)} />}
      <div className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={save.isPending} onClick={close} />
        {ready && editable && <ButtonControl type="submit" label={text(create ? 'create' : 'save')} appearance={{ ...primary, size: 'md' }}
          disabled={disabled} />}
      </div>
    </form>
  </Modal>
}
