import { IconPlus, IconX } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { createRecordPatcher, getRecordFields, recordNeedsReload, RecordRequestError, type RecordProjection } from '../records'
import { readRelationMembers } from '../relations'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { useRecordEditor } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { Tag } from '../ui/Tag'
import { RecordPicker } from './RecordPicker'
import { quiet, readCapabilities, useLabels, type Screen } from './runtime'
import { fieldVisible, type taskDependencies } from './schema'
import { canPlanTaskField, editableTaskField } from './task-model'
import { taskIssueText } from './TaskPlanReview'

type Props = Screen & {
  name: typeof taskDependencies[number]; row: RecordProjection; caption: string; writable: boolean
  disabled?: boolean; onOpen?: (object: string, id: string) => void
}

// Successors are a read-only inverse. The chosen task owns the change and
// must grant access to its predecessors field at the revision we write.
async function changeSuccessor(screen: Screen, successor: string, predecessor: string, add: boolean) {
  const [row, grants] = await Promise.all([
    getRecordFields('Task', successor, ['predecessors'], screen.csrfToken),
    readCapabilities(screen, [successor]),
  ])
  const grant = grants.find(item => item.id === successor)
  if (grant && grant.version !== row.version) throw new RecordRequestError(409)
  if (!canPlanTaskField(screen.schema, row, grant, 'predecessors')) throw new RecordRequestError(403)
  const save = createRecordPatcher({ object: 'Task', id: successor, version: row.version, csrfToken: screen.csrfToken })
  await save.changeMembers('predecessors', [{ object: 'Task', id: predecessor, add }])
}

export default function TaskDependencyField(props: Props) {
  const { dark, csrfToken, schema, row, name, writable, disabled, caption, onOpen } = props
  const { action, t, i18n, problem } = useLabels(dark)
  const editor = useRecordEditor()
  const client = useQueryClient()
  const [adding, setAdding] = useState(false)
  const incoming = name === 'predecessors'
  const pick = i18n._(incoming ? 'tasks.addPredecessor' : 'tasks.addSuccessor')
  const members = row.values[name] == null ? [] : readRelationMembers(row, name, 'many', t('record')) ?? []
  const excluded = new Set([row.id, ...members.flatMap(member => member.id ? [member.id] : [])])
  const canEdit = writable && editor && editableTaskField(schema, 'predecessors', false) &&
    fieldVisible(schema.fields.predecessors, 'inlineEditable') && (!incoming || row.ruleStates?.predecessors?.editable !== false)
  const change = useMutation({
    ...quiet,
    mutationFn: async ({ id, add }: { id: string; add: boolean }) => {
      if (!canEdit || disabled || editor.paused || id === row.id) throw new RecordRequestError(403)
      const finish = editor.track()
      try {
        if (incoming) {
          const result = await editor.save.changeMembers('predecessors', [{ object: 'Task', id, add }])
          if (result) editor.diagnostics(result)
        } else await changeSuccessor(props, id, row.id, add)
      } catch (reason) {
        if (incoming && recordNeedsReload(reason)) editor.failure(reason)
        throw reason
      } finally {
        finish()
      }
    },
    onSuccess() {
      setAdding(false)
      for (const key of ['task-workspace', 'tasks', 'rights', 'picker']) {
        void client.invalidateQueries({ queryKey: ['crm', key] })
      }
    },
  })
  const locked = disabled || editor?.paused || change.isPending
  const detail = change.error instanceof RecordRequestError && taskIssueText(change.error.issues, i18n)
  return <div className="grid min-w-0 gap-1">
    <CrmValue label={caption} fieldType="relation_many" copy={false} widthUnits="full" value={
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {members.map(({ id, label, avatar }, index) => <Tag key={id ?? index} label={label} avatar={avatar} shape="badge"
          appearance={{ ...action, variant: 'soft', tone: 'accent', size: 'xs' }}
          onClick={id && onOpen ? () => onOpen('Task', id) : undefined}
          trailingAction={canEdit && id && !locked ? { label: i18n._('tasks.unlink') + ' ' + label,
            icon: <IconX />, onClick: () => change.mutate({ id, add: false }) } : undefined} />)}
        {canEdit ? <ButtonControl label={adding ? t('cancel') : pick} appearance={action} iconOnly disabled={locked}
          leading={adding ? <IconX /> : <IconPlus />} onClick={() => { change.reset(); setAdding(!adding) }} /> :
          !members.length && <span className="text-muted">{t('empty')}</span>}
      </div>
    } />
    {canEdit && adding && <FieldSet usage="admin">
      <RecordPicker dark={dark} csrfToken={csrfToken} label={pick} object="Task" titleField={schema.titleField}
        candidate={incoming ? { source: { object: 'Task', id: row.id }, candidateField: 'predecessors' } : undefined}
        excluded={excluded} value={null} disabled={locked}
        change={member => { if (member) change.mutate({ id: member.id, add: true }) }} />
    </FieldSet>}
    {change.error && <Alert dark={dark} tone="error" title={detail || problem(change.error)} />}
  </div>
}
