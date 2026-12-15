import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { z } from 'zod'
import { recordNeedsReload, RecordRequestError, type RecordProjection } from '../records'
import { readRelationMembers } from '../relations'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Modal } from '../ui/Modal'
import { Alert } from '../ui/feedback/Feedback'
import { feedbackLabels, fieldFeedback } from '../ui/feedback/messages'
import { useRecordEditor } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { useDraftGuard } from '../unsaved'
import { RecordInput } from './RecordInput'
import { fieldVisible, label, type catalog, type Schema } from './schema'
import { quiet, type Screen, useLabels, useSubject } from './runtime'

type Draft = {
  field: string
  version: number
  target: Schema
  polymorphic: boolean
  members: { id: string; parentType?: string }[]
  child: RecordProjection
  invalid: Record<string, string | undefined>
}

// A new linked row and its link must commit together. The picker for existing
// records can still use deltas when some saved identities are unavailable.
export function useMemberCreation({ schema, dark, csrfToken, editing, disabled, writable }: Screen & {
  editing: boolean; disabled?: boolean; writable: boolean
}) {
  const { t, i18n, primary, problem } = useLabels(dark)
  const editor = useRecordEditor()
  const catalogData = useQueryClient().getQueryData<z.infer<typeof catalog>>(['crm', 'catalog', useSubject()])
  const [draft, setDraft] = useState<Draft>()
  useDraftGuard(!!draft)
  const save = useMutation({
    ...quiet,
    mutationFn: async ({ field, version, members, child, polymorphic }: Draft) => {
      if (!editor || editor.paused) throw new RecordRequestError(409)
      const release = editor.track()
      try {
        const saved = await editor.save.createMember(field, version, members, child, polymorphic)
        if (saved) editor.diagnostics(saved)
      } finally {
        release()
      }
    },
    onSuccess: () => setDraft(undefined),
    onError: reason => { if (recordNeedsReload(reason)) editor?.failure(reason) },
  })
  function membership(field: string, target: Schema) {
    const row = editor?.snapshot
    const source = schema.fields[field]
    const hints = row?.ruleStates?.[field]
    if (!row || !writable || !source?.update || source.settings?.allowCreate === false ||
      hints?.visible === false || hints?.editable === false || target.revision !== schema.revision ||
      !catalogData?.items.some(item => item.object === target.object && item.actions.includes('create'))) return
    const polymorphic = source.relation === 'parents'
    const values = readRelationMembers(row, field, polymorphic ? 'parents' : 'many', '')
    if (!values || values.length >= 2048) return
    const members: Draft['members'] = []
    for (const member of values) {
      if (!member.canOpen || !member.id || polymorphic && !member.object) return
      members.push({ id: member.id, parentType: member.object })
    }
    return { version: row.version, members, polymorphic }
  }
  function command(field: string, target: Schema) {
    if (editing || disabled) return
    const links = membership(field, target)
    if (!links) return
    return () => {
      save.reset()
      setDraft({ field, ...links, target, invalid: {},
        child: { object: target.object, id: crypto.randomUUID(), values: {} } })
    }
  }

  if (!draft) return { command }
  const { target, child, invalid } = draft
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  // A permissions change may alter the projection without advancing the source version.
  const current = membership(draft.field, target)
  const stale = !current || draft.version !== current.version || recordNeedsReload(save.error) ||
    current.members.length !== draft.members.length || current.members.some((item, index) =>
      item.id !== draft.members[index].id || item.parentType !== draft.members[index].parentType)
  function close() { if (!save.isPending) setDraft(undefined) }
  const dialog = <Modal open onClose={close} title={t('create')}>
    <FieldSet usage="admin" layout="tile">
      <div className="grid w-xl max-w-full grid-cols-1 gap-2 p-3" inert={save.isPending}>
        <h2 className="font-semibold">{t('create')}</h2>
        <div className="flex flex-wrap">
          {Object.entries(target.fields).map(([name, field]) => {
            if (!field.create || !fieldVisible(field, 'create')) return null
            const feedback = save.error instanceof RecordRequestError ? fieldFeedback(save.error.issues, {
              object: child.object, id: child.id, field: name, attributes: field.attributes.map(attr => attr.key),
            }, labels) : undefined
            if (field.relation || ['image', 'attachments'].includes(field.component ?? field.type)) {
              return feedback?.issue && <Alert key={name} tone="error" dark={dark}
                title={label(name, field) + ' · ' + feedback.issue} description={t('createSeparately')} />
            }
            return <RecordInput key={name} mode="createMember" field={field} name={name}
              row={child} csrfToken={csrfToken} dark={dark} {...feedback}
              onInvalid={(key, message) => setDraft(prev => prev && { ...prev, invalid: { ...prev.invalid, [key]: message } })}
              onChange={values => setDraft(prev => prev && { ...prev,
                child: { ...prev.child, values: { ...prev.child.values, ...values } } })} />
          })}
        </div>
        {(stale || save.isError) && <Alert tone="error" dark={dark} title={stale ? t('conflict') : problem(save.error)} />}
        <div className="flex justify-end gap-2">
          <ButtonControl appearance={dialogSecondary(dark)} label={t('cancel')} onClick={close} />
          <ButtonControl appearance={primary} label={t('create')} disabled={disabled || stale || Object.values(invalid).some(Boolean)}
            onClick={() => save.mutate(draft)} />
        </div>
      </div>
    </FieldSet>
  </Modal>
  return { command, dialog }
}
