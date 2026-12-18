import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { CollectionControl } from '../ui/CollectionControl'
import { CrmField } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { TextEntry, useBuilderLabels } from './BuilderFields'
import { compileFields, fieldProblem, manager, newField } from './builder-model'
import { useObjectSource, usePublication } from './builder-publication'
import { quiet, type Screen, useSubject } from './runtime'

type Props = Screen & {
  allowed: boolean
  published: (field: string) => Promise<void>
  close: () => void
  refresh: () => void
}

export function BoardField({ allowed, dark, csrfToken, schema, published, close, refresh }: Props) {
  const { t, b, i18n, primary, problem } = useBuilderLabels(dark)
  const { object, revision } = schema
  const subject = useSubject()
  const metadata = useQuery({
    ...quiet, enabled: allowed, queryKey: ['crm', 'builder', 'board-field', subject, object, revision],
    queryFn: async ({ signal }) => {
      const current = manager.parse(await request('admin/metadata', { method: 'GET' }, signal))
      if (current.revision !== revision) throw new RecordRequestError(409)
      const item = current.objects.find(entry => entry.key === object)
      if (!item?.open || !item.addFields || !current.fieldTypes.some(type => type.key === 'enum' && type.instanceOpen)) return null
      return item
    },
  })
  const item = metadata.data
  const source = useObjectSource(object, revision, csrfToken, !!item && item.instance !== false)
  const definition = item?.instance === false ? item.overrideSource : source.data
  // The record schema alone omits protected and archived names.
  const existing = new Set([...Object.keys(schema.fields), ...Object.keys(definition?.fields ?? {}), ...item?.fields?.map(f => f.key) ?? []])
  let key = 'status'
  for (let n = 2; existing.has(key); n++) key = 'status' + n
  const [name, rename] = useState(() => b('boardFieldName'))
  const [columns, change] = useState(() => [b('boardNew'), b('boardProgress'), b('boardDone')])
  const field = { ...newField(), type: 'enum', key, label: name,
    options: columns.map((text, index) => ({ key: 'column' + (index + 1), label: text.trim() })) }
  const issue = fieldProblem(field, [], existing, new Map())
  const save = usePublication(object, csrfToken, () => {
    close()
    return published(key)
  })
  const error = metadata.error ?? source.error ?? save.error
  const forbidden = !allowed || item === null || item?.instance === false && !definition ||
    error instanceof RecordRequestError && error.status === 403
  const loading = metadata.isLoading || source.isLoading
  const busy = save.isPending
  const stale = error instanceof RecordRequestError && error.status === 409
  function submit() {
    if (!definition || busy || issue || forbidden) return
    const { fields } = compileFields(definition, '', [field])
    save.mutate({ revision, objects: { [object]: { ...definition, fields } } })
  }
  return <Modal open onClose={() => { if (!busy) close() }} title={b('boardFieldTitle')}>
    <FieldSet usage="admin" locale={i18n.locale}>
      <div className="grid w-96 max-w-full gap-3 p-3">
        {forbidden ? <p>{b('boardFieldAccess')}</p> : loading ? <ShellLoading>{t('loading')}</ShellLoading> : <>
          {definition && <>
            <p>{b('boardFieldHint')}</p>
            <TextEntry dark={dark} label={b('fieldName')} value={name} change={rename} disabled={busy} />
            <CrmField dark={dark} widthUnits="full" fieldType="string_array" label={b('boardColumns')} required disabled={busy}
              issue={issue && issue !== 'missingName' ? b(issue === 'invalidOptions' ? 'boardNoColumns' : issue) : undefined}>
              {control => <CollectionControl<string> {...control} initial={columns} blank="" filled={text => !!text.trim()}
                addLabel={b('addValue')} removeLabel={t('remove')} placeholder={b('boardAddColumn')} onValuesChange={change}>
                {row => <InputControl {...control} label={row.label} value={row.value} ref={row.ref}
                  onValueChange={row.onValueChange} placeholder={row.placeholder} />}
              </CollectionControl>}
            </CrmField>
          </>}
          {error && <Alert tone="error" dark={dark} title={problem(error)} />}
        </>}
        <div className="flex justify-end gap-2">
          <ButtonControl label={t(forbidden ? 'close' : 'cancel')} appearance={dialogSecondary(dark)} disabled={busy} onClick={close} />
          {!forbidden && !loading && (stale || !definition ?
            <ButtonControl label={t('reload')} appearance={primary} onClick={() => { close(); refresh() }} /> :
            <ButtonControl label={b('boardFieldSubmit')} appearance={primary} disabled={busy || !!issue} onClick={submit} />)}
        </div>
      </div>
    </FieldSet>
  </Modal>
}
