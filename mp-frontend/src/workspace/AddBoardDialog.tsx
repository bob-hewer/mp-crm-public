import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { useLabels as usePrimitiveLabels } from '../ui/primitive-preview'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { FieldEditor, TextEntry, useBuilderLabels } from './BuilderFields'
import { serializeOptions } from './BuilderOptions'
import {
  canGroupBoard, compileFields, conditionChoices, existingFieldKeys, fieldProblem, manager, managerCaptions, newField,
  type CatalogEdits, type DraftField,
} from './builder-model'
import { useObjectSource, usePublication } from './builder-publication'
import { quiet, type Screen, useSubject } from './runtime'
import { label } from './schema'

export type BoardRequest = { name: string; groupBy: string }
type Props = Screen & {
  allowed: boolean
  groups: string[]
  initialName: string
  pending: boolean
  error: unknown
  add: (board: BoardRequest) => void
  published: (board: BoardRequest) => Promise<void>
  close: () => void
  refresh: () => void
}

function initialStage(keys: Set<string>, b: (key: string) => string): DraftField {
  let key = 'status'
  for (let n = 2; keys.has(key); n++) key = 'status' + n
  return { ...newField(), type: 'enum', key, label: b('boardFieldName'),
    options: ['boardNew', 'boardProgress', 'boardDone'].map((name, index) => ({ key: 'column' + (index + 1), label: b(name) })) }
}

export function AddBoardDialog({ allowed, groups, initialName, pending, error, add, dark, csrfToken, schema, published, close, refresh }: Props) {
  const { t, b, i18n, primary, problem } = useBuilderLabels(dark)
  const primitive = usePrimitiveLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const { object, revision } = schema
  const subject = useSubject()
  const [name, rename] = useState(initialName)
  const [group, select] = useState<string | null>(null)
  const [editing, edit] = useState(false)
  const [draft, stage] = useState<{ field: DraftField; catalogOptions?: CatalogEdits }>()
  // Picking an existing field only requires the record schema. Request the
  // complete authoring source when the user explicitly enters the editor.
  const metadata = useQuery({
    ...quiet, enabled: allowed && editing, staleTime: Infinity,
    queryKey: ['crm', 'builder', 'board-field', subject, object, revision],
    queryFn: async ({ signal }) => {
      const current = manager.parse(await request('admin/metadata', { method: 'GET' }, signal))
      if (current.revision !== revision) throw new RecordRequestError(409)
      return current
    },
    select: data => managerCaptions(data, i18n.locale),
  })
  const data = metadata.data
  const item = data?.objects.find(entry => entry.key === object)
  const writable = item?.open && item.addFields && data?.fieldTypes.some(type => type.key === 'enum' && type.instanceOpen)
  const source = useObjectSource(object, revision, csrfToken, !!writable && item?.instance !== false && editing)
  const definition = item?.instance === false ? item.overrideSource : source.data
  const chosen = draft && group === draft.field.key ? draft : undefined
  const save = usePublication(object, csrfToken, () => {
    close()
    if (chosen) return published({ name: name.trim(), groupBy: chosen.field.key })
  })
  const failure = metadata.error ?? source.error ?? save.error
  const denied = !allowed || data && (!writable || item?.instance === false && !definition) ||
    failure instanceof RecordRequestError && failure.status === 403
  const loading = editing && (metadata.isFetching || source.isFetching)
  const message = error ?? (denied ? undefined : failure)
  const busy = save.isPending || pending
  if (editing && data && item && definition && !denied && !failure) {
    const keys = existingFieldKeys(definition, item)
    const conditions = conditionChoices(definition, [], item, i18n.locale)
    const initial = draft?.field ?? initialStage(keys, b)
    const catalogs = { ...data.optionCatalogs }
    for (const [id, options] of Object.entries(draft?.catalogOptions ?? {})) catalogs[id] = { ...catalogs[id], options }
    return <FieldSet usage="admin" locale={i18n.locale}>
      <FieldEditor dark={dark} csrfToken={csrfToken} title={b(draft ? 'editField' : 'add')}
        initial={initial} types={['enum']} allowPipeline={false} targets={data.relationTargets}
        object={object} objects={data.objects} fieldTypes={data.fieldTypes} catalogs={catalogs}
        local={Object.keys(definition.fields ?? {})} conditions={conditions}
        problem={field => fieldProblem(field, [], keys, conditions) ??
          (field.settings.hidden || !canGroupBoard({ type: field.type, settings: field.settings }) ? 'boardInvalidField' : undefined)}
        close={() => edit(false)} apply={(field, options) => {
          const id = field.catalog
          const catalogOptions = id && options ? { [id]: serializeOptions(catalogs[id].options, options) }
            : id && id === draft?.field.catalog ? draft.catalogOptions : undefined
          stage({ field, catalogOptions })
          select(field.key)
          edit(false)
        }} />
    </FieldSet>
  }
  const choices = new Map(groups.map(key => [key, label(key, schema.fields[key])]))
  if (draft) choices.set(draft.field.key, draft.field.label.trim())
  if (!denied) choices.set('$field', b(draft ? 'editField' : 'add'))
  const title = b('boardFieldTitle')
  const existing = !!group && groups.includes(group)
  const canAdd = !busy && !loading && !!name.trim() && Array.from(name.trim()).length <= 128 &&
    (existing || chosen && definition && !denied)
  function submit() {
    if (!canAdd || !group) return
    if (existing) return add({ name: name.trim(), groupBy: group })
    if (!chosen || !definition) return
    // Keep the entire field, including shared catalog edits, local until Add.
    const next = compileFields(definition, undefined, [chosen.field])
    save.mutate({ revision, objects: { [object]: next }, catalogOptions: chosen.catalogOptions })
  }
  const stale = failure instanceof RecordRequestError && failure.status === 409
  const unavailable = denied && !groups.length
  return <Modal open onClose={() => { if (!busy) close() }} title={title}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid w-96 max-w-full gap-3 p-3">
        <h2 className="font-semibold">{title}</h2>
        {unavailable ? <p>{b('boardFieldAccess')}</p> : <>
          <TextEntry dark={dark} label={t('viewName')} value={name} change={rename} disabled={busy} />
          <CrmField dark={dark} standalone widthUnits="full" fieldType="enum" required disabled={busy || loading}
            label={i18n._('board.group')}>
            {control => <SelectControl {...control} items={[...choices.keys()]} itemLabels={Object.fromEntries(choices)}
              width="full" emptyLabel={b('boardChooseField')} placeholder={b('boardChooseField')} value={group}
              onValueChange={value => {
                if (value === '$field') {
                  save.reset()
                  edit(true)
                  if (metadata.isError) void metadata.refetch()
                  else if (source.isError) void source.refetch()
                } else if (value) select(value)
              }} />}
          </CrmField>
          {loading && <ShellLoading>{t('loading')}</ShellLoading>}
          {editing && denied && <Alert tone="warning" dark={dark} title={b('boardFieldAccess')} />}
          {!!message && <Alert inline tone="error" dark={dark} title={problem(message)} />}
        </>}
        <div className="flex justify-end gap-2">
          <ButtonControl label={t(unavailable ? 'close' : 'cancel')} appearance={dialogSecondary(dark)} disabled={busy} onClick={close} />
          {!unavailable && (stale ?
            <ButtonControl label={t('reload')} appearance={primary} onClick={() => { close(); refresh() }} /> :
            <ButtonControl label={primitive('add')} appearance={primary} disabled={!canAdd} onClick={submit} />)}
        </div>
      </div>
    </FieldSet>
  </Modal>
}
