import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query'
import { IconCheck, IconPencil, IconX } from '@tabler/icons-react'
import { useFieldDisplay } from './field-display'
import { EditCancelled } from '../compare-edit'
import { useEditConflict } from '../ui/EditConflict'
import { PatchConfirmed } from './card-navigation'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createRecordPatcher, getRecord, getRecordFields, recordNeedsReload, RecordRequestError, type RecordRow, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { fieldFeedback } from '../ui/feedback/messages'
import { useRecordEditor } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import type { RelationValue } from '../ui/RelationControl'
import { useDraftGuard } from '../unsaved'
import { useInputLabels } from './input-labels'
import { RecordInput } from './RecordInput'
import { collectionTypes } from './RecordCollection'
import { scalarTypes } from './RecordScalar'
import { quiet, type Screen, useCapabilities, useLabels, useSubject } from './runtime'
import { fieldVisible, label, type FieldInfo } from './schema'

type Draft = {
  field: string
  row: RecordRow & { object: string }
  capabilities: { ids: string[]; versions: number[] }
  changes?: RecordValues
  issue?: string
}

export function editableColumn(field: FieldInfo) {
  const kind = field.component ?? field.type
  return field.update && fieldVisible(field, 'inlineEditable') &&
    (scalarTypes.has(kind) || collectionTypes.has(kind) || kind === 'contact')
}

// Keep a single edit above the virtual cells. The linked row has its own
// write version. The parent queue only guards navigation until the edit ends.
export function useRelationCell({ schema, csrfToken, dark, visible, members, editable, relatedFields, draftFields }: Omit<Screen, 'schema'> & {
  schema?: Screen['schema']
  visible: string[]
  relatedFields: string[]
  draftFields?: string[]
  members: readonly RelationValue[]
  editable: boolean
}) {
  const { t, feedback, locale } = useInputLabels()
  const display = useFieldDisplay()
  const { choose, dialog } = useEditConflict(dark, locale)
  const { problem, action, primary } = useLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const rowKey = (id: string) => ['crm', 'relation', subject, schema?.revision, schema?.object, id]
  const editor = useRecordEditor()
  const confirmPatch = useContext(PatchConfirmed)
  const [draft, setDraft] = useState<Draft>()
  const release = useRef<() => void>(undefined)
  useEffect(() => () => release.current?.(), [])
  useDraftGuard(!!draft)
  const local = useMemo(() => draft && { ...draft.row, values: { ...draft.row.values, ...draft.changes } }, [draft])
  const input = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    input.current?.querySelector<HTMLElement>('input:not([type=hidden]),textarea,[role=combobox],button')?.focus()
  }, [draft?.row.id, draft?.field])

  // Keep the open editor's row in the authorized projection while scrolling.
  // Never fetch a former member after the source has withdrawn its identity.
  const active = draft?.row.id
  const ids = active && !visible.includes(active) && members.some(item => item.canOpen && item.id === active)
    ? [...visible, active] : visible
  // Bound concurrent draft projections while preserving the per-ID cache
  // when members move, are added, or leave the proposed collection.
  const lanes = useMemo(() => Array.from({ length: 6 }, () => Promise.resolve()), [])
  const queries = useQueries({ queries: schema ? ids.map((id, index) => ({
    ...quiet, queryKey: [...rowKey(id), relatedFields, draftFields], meta: { memberId: id },
    queryFn: ({ signal }: { signal: AbortSignal }) => {
      if (!draftFields) return getRecord(schema.object, id, { includeAvatar: false, relatedFields }, signal)
      const lane = index % lanes.length
      const read = lanes[lane].then(() => {
        signal.throwIfAborted()
        return getRecordFields(schema.object, id, draftFields, csrfToken, signal, { relatedFields })
      })
      lanes[lane] = read.then(() => {}, () => {})
      return read
    },
  })) : [] })
  const records = new Map(ids.map((id, i) => [id, queries[i]]))
  const rows = new Map(queries.flatMap(result =>
    result.data && !result.isError ? [[result.data.id, result.data] as const] : []))
  // Check the window in one batch. Keep that batch stable during an edit.
  const capabilities = draft?.capabilities ?? {
    ids: editable && !queries.some(result => result.isPending) ? [...rows.keys()] : [],
    versions: [...rows.values()].map(row => row.version),
  }
  const rights = useCapabilities(schema && { schema, dark, csrfToken }, capabilities.ids, false, capabilities.versions)
  const save = useMutation({
    ...quiet,
    mutationFn: async ({ row, field, changes }: Draft) => {
      if (!changes) return
      const patch = createRecordPatcher({ object: row.object, id: row.id, version: row.version, csrfToken },
        undefined, undefined, confirmPatch)
      const observed = rows.get(row.id)
      if (observed) patch.observe(observed)
      const base = Object.fromEntries(Object.keys(changes).map(key => [key, row.values[key]]))
      return patch(changes, { base, field, choose, label: schema && label(field, schema.fields[field]),
        display: values => schema && display(schema.fields[field], values, field) })
    },
    onSuccess(saved, { row }) {
      if (!saved) {
        close()
        void client.invalidateQueries({ queryKey: rowKey(row.id) })
        return
      }
      const key = rowKey(saved.id)
      // The card stream refreshes paths, membership pages and totals once.
      // An equal-version projection may already contain paths missing on PATCH.
      client.setQueriesData<Draft['row']>({ queryKey: key },
        current => current && current.version < saved.version ? saved : current)
      close()
    },
  })
  function close() {
    release.current?.()
    release.current = undefined
    save.reset()
    setDraft(undefined)
  }
  function canWrite(row: Draft['row'], column: string) {
    const field = schema?.fields[column]
    const state = row.ruleStates?.[column]
    return field && editableColumn(field) && state?.editable !== false && state?.visible !== false &&
      field.attributes.length > 0 && field.attributes.every(attr => Object.hasOwn(row.values, field.multiple ? column : attr.key)) &&
      !rights.isError && rights.data?.some(item => item.id === row.id && item.version === (draft?.row.id === row.id ? draft.row.version : row.version) &&
        item.actions.includes('update'))
  }
  function cancel() {
    if (save.isPending) return
    if (draft && recordNeedsReload(save.error)) {
      void client.invalidateQueries({ queryKey: rowKey(draft.row.id) })
    }
    close()
  }
  const current = draft && rows.get(draft.row.id)
  const stale = draft && !save.isPending && (!current || !canWrite(current, draft.field) || recordNeedsReload(save.error))
  const draftField = draft && schema?.fields[draft.field]
  const rejection = draft && draftField && save.error instanceof RecordRequestError && save.error.status === 400
    ? fieldFeedback(save.error.issues, {
      field: draft.field, object: draft.row.object, id: draft.row.id, attributes: draftField.attributes.map(attr => attr.key),
    }, feedback).issue : undefined
  function cell(member: RelationValue, column: string, value: ReactNode) {
    const row = member.id && member.canOpen && rows.get(member.id)
    if (!schema || !row || !canWrite(row, column)) return value
    const field = schema.fields[column]
    if (!draft) return <div className="group/cell flex items-center gap-1">
      <span className="min-w-0 flex-1 truncate">{value}</span>
      <ButtonControl appearance={action} iconOnly leading={<IconPencil />} disabled={!!editor?.paused}
        className="group-hover/cell:opacity-100 focus-visible:opacity-100 [@media(hover:hover)]:opacity-0"
        label={t('editCell') + ' ' + label(column, field) + ' · ' + member.label}
        onClick={() => {
          release.current = editor?.track()
          setDraft({ row, field: column, capabilities })
        }} />
    </div>
    if (!local || draft.row.id !== row.id || draft.field !== column || draft.row.object !== schema.object) return value
    const blocked = !!stale || editor?.paused || !!draft.issue || !draft.changes || save.isPending
    function commit() { if (draft && !blocked) save.mutate(draft) }
    return <div className="flex items-start gap-1 whitespace-normal" onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.defaultPrevented || event.nativeEvent.isComposing || !(event.target instanceof HTMLElement) ||
          event.target.closest('button,[role=option],[aria-expanded=true],[aria-activedescendant]')) return
        if (event.key === 'Escape') { event.preventDefault(); cancel() }
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !field.multiple) {
          event.preventDefault()
          commit()
        }
      }}>
      <div ref={input} className="min-w-0 flex-1" inert={save.isPending}>
        <FieldSet usage="admin" layout="tile">
          <RecordInput mode="admin" hideLabel dark={dark} csrfToken={csrfToken} field={field} name={column}
            row={local}
            issue={draft.issue ?? rejection}
            onInvalid={(_, issue) => setDraft(prev => prev && { ...prev, issue })}
            onChange={changes => {
              if (!recordNeedsReload(save.error)) save.reset()
              setDraft(prev => prev && { ...prev, changes })
            }} />
        </FieldSet>
      </div>
      <ButtonControl appearance={primary} iconOnly label={t('saveCell')} leading={<IconCheck />} disabled={blocked} onClick={commit} />
    </div>
  }
  const cancelButton = draft && <ButtonControl appearance={action} iconOnly label={t('cancelCell')} leading={<IconX />}
    disabled={save.isPending} onClick={cancel} />
  const error = draft && (stale || save.isError && !(save.error instanceof EditCancelled) && !rejection) &&
    <Alert dark={dark} tone="error" title={save.isError ? problem(save.error) : t('saveConflict')} />
  return { records, failed: queries.filter(result => result.isError), cell, cancelButton, error: dialog ?? error, active: !!draft, column: draft?.field }
}
