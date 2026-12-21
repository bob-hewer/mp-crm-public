import { Tabs } from '@base-ui/react/tabs'
import { hashKey, useMutation, useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { getRecordFields, RecordRequestError, recordRow, request, type Rebooking, type RecordRow, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ColorIconField } from '../ui/ColorIconField'
import { Alert } from '../ui/feedback/Feedback'
import { useShellLabels } from '../ui/shell/shell-labels'
import { CrmField } from '../ui/CrmField'
import { SwitchControl } from '../ui/ValueControls'
import { SettingsDialog } from '../ui/SettingsDialog'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import type { RelationRecord } from '../ui/RelationControl'
import { RecordInput } from './RecordInput'
import { RecordPicker } from './RecordPicker'
import { Lifecycle } from './Trash'
import { taskField, taskIssueText } from './TaskPlanReview'
import type { CatalogItem } from './schema'
import { useTaskTypes } from './useTaskTypes'
import { useTaskRebooking } from './TaskRebooking'
import { listAssignees } from './task-model'
import { quiet, schemaQuery, useCapabilities, useLabels, useSubject } from './runtime'
import { writableListSettings, type ListEntry } from './task-lists'

export type TaskListCommand = { command: 'settings' | 'delete'; entry: ListEntry }

export function TaskListSettings({ edit, close, done, dark, csrfToken, alias, types, boards }: {
  types?: CatalogItem; boards: boolean
  dark: boolean; csrfToken: string; edit: TaskListCommand
  close: () => void; done: (removed: boolean) => void
  alias: (entry: ListEntry) => Promise<void>
}) {
  const { t, i18n, primary, problem } = useLabels(dark)
  const text = (key: string) => i18n._('tasks.' + key)
  const subject = useSubject()
  const { entry, command } = edit
  const crm = entry.group === 'crm'
  const [tab, select] = useState('list')
  const showList = crm || !!entry.pending || !!entry.settings || command === 'delete'
  const [draft, change] = useState<RecordValues>({})
  const [invalid, report] = useState<Record<string, string | undefined>>({})
  const schema = useQuery({ ...schemaQuery(subject, 'TaskList', i18n.locale), enabled: !crm && showList })
  const fields = schema.data?.fields
  const requested = command === 'delete' ? ['name'] : ['icon', 'color', 'private', 'sharingEnabled', 'members', 'bookingEnabled']
  const projection = requested.filter(name => fields?.[name])
  const record = useQuery({
    ...quiet, queryKey: ['crm', 'task-list', subject, entry.id, projection], enabled: !crm && showList && !!projection.length,
    queryFn: ({ signal }) => getRecordFields('TaskList', entry.id, projection, csrfToken, signal,
      { includeAvatar: projection.includes('members') }),
  })
  const row = record.isSuccess ? record.data : undefined
  const rights = useCapabilities(schema.data && { schema: schema.data, dark, csrfToken }, row ? [row.id] : [], false, row?.version)
  const grant = rights.isSuccess ? rights.data.find(item => item.id === row?.id && item.version === row?.version) : undefined
  const personal = row?.values.private === true
  const members = row?.values.members
  const allowed = crm ? new Set(['icon', 'color']) : writableListSettings(schema.data, row, grant, 'dialog')
  const canShare = allowed.has('members')
  // Re-check the whole draft against the latest field and row permissions.
  // A conflict can remove access to just one part of a combined edit.
  const patch = Object.fromEntries(Object.entries(draft).filter(([name]) => allowed.has(name)))
  const current = row && { ...row, values: { ...row.values, ...patch } }
  const appearance = (name: 'icon' | 'color') => {
    if (!allowed.has(name)) return
    const value = crm ? (Object.hasOwn(patch, name) ? patch[name] : entry[name]) : current?.values[name]
    return typeof value === 'string' ? value : undefined
  }
  const icon = appearance('icon')
  const color = appearance('color')
  const sharing = !personal || (current?.values.sharingEnabled ?? (Array.isArray(members) && members.length > 0)) === true
  // Pin the first edited revision across all sections. Only a deliberate
  // retry after a failed write can attach the patch to a newer revision.
  const [baseline, pin] = useState<RecordRow>()
  const [resolution, setReview] = useState<{ revision: string; count: number; replacement: RelationRecord | null }>()
  const review = canShare && ('members' in patch || 'sharingEnabled' in patch) ? resolution : undefined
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
      if (crm) return alias({ ...entry, icon, color })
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
          if (!canShare || !(error instanceof RecordRequestError)) throw error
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
      const lostAccess = 'members' in patch && !personal && !Object.keys(row.values).length
      done(lostAccess)
    },
  })
  const labels = useShellLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const title = (command === 'delete' ? t('delete') : labels('settings')) + ' · ' + entry.label
  const error = crm ? save.error : schema.error ?? record.error ?? rights.error ?? save.error
  const ready = crm || fields && (!projection.length || row && rights.isSuccess)
  const only = !allowed.has('icon') ? 'color' : !allowed.has('color') ? 'icon' : undefined
  const editable = command === 'settings' && showList && allowed.size > 0
  const typeTab = command === 'settings' && types
  const general = showList && (!ready || editable || !typeTab)
  const showTypes = !!typeTab && (!general || tab === 'types')
  const typeEditor = useTaskTypes({ scope: entry.id, item: showTypes ? types : undefined, boards, dark, csrfToken })
  const disabled = !ready || !editable || save.isPending ||
    !Object.keys(patch).length || Object.values(invalid).some(Boolean)
  if (command === 'delete' && row && schema.data && grant?.actions.includes('delete')) {
    return <Lifecycle dark={dark} csrfToken={csrfToken} schema={schema.data} row={row} operation="delete"
      onDismiss={close} done={() => done(true)} />
  }
  const retry = save.error instanceof RecordRequestError && save.error.status === 409
  const saveDisabled = disabled || !!review && !review.replacement
  const submit = () => {
    if (saveDisabled) return
    save.mutate(review?.replacement?.id)
  }
  const settings = <>
      {!!error && <Alert dark={dark} tone="error" title={error instanceof RecordRequestError && error.issues.length
        ? taskIssueText(error.issues, i18n) : problem(error)} />}
      {!ready ? !error && <ShellLoading>{t('loading')}</ShellLoading> : !editable ?
        <Alert dark={dark} tone="warning" title={t('denied')} /> : <>
        {(allowed.has('icon') || allowed.has('color')) && <CrmField label={text(only ? 'field.' + only : 'iconColor')}
          fieldType="text" widthUnits="full" dark={dark}>
          {control => <div className="flex w-fit">
            <ColorIconField dark={dark} label={control.label} only={only} icon={icon} color={color}
              onChange={next => editValues({
                ...allowed.has('icon') && next.icon !== icon && { icon: next.icon ?? null },
                ...allowed.has('color') && next.color !== (color ?? 'neutral') && { color: next.color ?? null },
              })} />
          </div>}
        </CrmField>}
        {canShare && current && fields && <div className="grid min-w-0 gap-2 border-t border-divider pt-2" inert={save.isPending}>
          <h3 className="text-sm font-semibold">{text('listAccess')}</h3>
          <CrmField label={text('field.sharingEnabled')} fieldType="boolean" standalone hideLabel widthUnits="full"
            dark={dark} disabled={!personal}>
            {control => <SwitchControl {...control} appearance={{ ...control.appearance, variant: 'none' }} checked={sharing}
              onCheckedChange={sharingEnabled => editValues({ sharingEnabled })} />}
          </CrmField>
          <div hidden={!sharing}>
            <RecordInput dark={dark} csrfToken={csrfToken} name="members" mode="admin" relationView="tags"
              row={current} field={taskField('members', fields.members, text)}
              onChange={editValues} />
            <p className="text-sm text-muted">{text(personal ? 'personalSharingHint' : 'sharedSharingHint')}</p>
          </div>
          {review && <div className="grid gap-2 border-t border-divider pt-2">
            <p role="status" className="text-sm font-semibold">{text('affectedTasks')} ({review.count})</p>
            <p className="text-sm text-muted">{text('assignmentHint')}</p>
            <RecordPicker dark={dark} csrfToken={csrfToken} label={text('newAssignee')} object="User" titleField="name"
              candidateIds={listAssignees(current, subject)}
              value={review.replacement} change={replacement => { save.reset(); setReview({ ...review, replacement }) }} />
          </div>}
        </div>}
        {allowed.has('bookingEnabled') && current && fields && <div className="grid min-w-0 gap-2 border-t border-divider pt-2">
          <h3 className="text-sm font-semibold">{text('listResources')}</h3>
          <RecordInput dark={dark} csrfToken={csrfToken} name="bookingEnabled" mode="admin"
            hideLabel={fields.bookingEnabled.settings?.displayMode !== 'select'}
            row={current} field={taskField('bookingEnabled', fields.bookingEnabled, text)}
            onInvalid={(name, issue) => report(old => ({ ...old, [name]: issue }))}
            onChange={editValues} />
        </div>}
      </>}
  </>
  return <>
    <SettingsDialog title={title} dark={dark} onClose={typeEditor.editing ? typeEditor.close : close}
      busy={save.isPending || typeEditor.busy} cancelLabel={t('cancel')} onSubmit={showTypes ? typeEditor.submit : submit}
      onSave={typeEditor.editing ? typeEditor.submit : submit}
      saveDisabled={typeEditor.editing ? typeEditor.disabled : saveDisabled}
      dirty={typeEditor.editing ? typeEditor.dirty : !!Object.keys(patch).length || Object.values(invalid).some(Boolean)}
      actions={showTypes ? typeEditor.actions : <>
        {review && ready && editable && <ButtonControl label={text('unassignTasks')} appearance={dialogSecondary(dark)}
          disabled={disabled} onClick={() => save.mutate(null)} />}
        {ready && editable && <ButtonControl type="submit" label={retry ? i18n._('settings.retry') : text('save')}
          appearance={{ ...primary, size: 'md' }} disabled={saveDisabled} />}
      </>}>
      {typeTab ? <Tabs.Root value={showTypes ? 'types' : 'list'} onValueChange={select} className="grid min-w-0 gap-2">
        {!typeEditor.editing && <ViewTabList label={title} variant="pill" dark={dark}>
          {general && <ViewTab value="list" name={text('list')} active={!showTypes} />}
          <ViewTab value="types" name={text('TaskType')} active={showTypes} />
        </ViewTabList>}
        {general && <Tabs.Panel value="list"><div className="grid min-w-0 gap-2.5">{settings}</div></Tabs.Panel>}
        <Tabs.Panel value="types">{typeEditor.content}</Tabs.Panel>
      </Tabs.Root> : settings}
    </SettingsDialog>
    {rebooking.dialog}
  </>
}
