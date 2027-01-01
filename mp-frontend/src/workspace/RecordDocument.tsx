import { z } from 'zod'
import { request, type RecordProjection } from '../records'
import { editableRoot } from '../ui/rich-text-value'
import { useFieldDraft, useRecordEditor } from '../ui/field-edit'
import type { FieldControl } from '../ui/CrmField'
import { lazy, Suspense } from 'react'
import type { RichTextValue } from '../ui/RichTextControl'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'

const RichTextControl = lazy(async () => ({ default: (await import('../ui/RichTextControl')).RichTextControl }))

const empty: RichTextValue = { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph' }] } }

export function editableDocument(value: unknown): value is RichTextValue {
  return !!value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 1 &&
    'doc' in value && !!value.doc && typeof value.doc === 'object' && editableRoot(value.doc)
}

export function RecordDocument({ field, name, row, mode, onChange, control, cardDescription, csrfToken, onInvalid }: RecordInputProps & { control: FieldControl }) {
  const { t } = useInputLabels()
  const record = useRecordEditor()
  async function upload(file: File, signal: AbortSignal) {
    const query = new URLSearchParams({ object: row.object, field: name, name: file.name })
    if (mode !== 'createMember') query.set(mode === 'create' ? 'draftId' : 'recordId', row.id)
    const receipt = await request('attachments?' + query, { method: 'POST', body: file, csrfToken }, signal)
    return z.object({ id: z.guid() }).parse(receipt).id
  }
  function pending() {
    const release = record?.track('command')
    onInvalid?.(name, t('mediaUploading'))
    return () => {
      release?.()
      onInvalid?.(name, undefined)
    }
  }
  const key = field.attributes[0].key
  function read(source: RecordProjection) {
    const value = source.values[key]
    return editableDocument(value) ? value : empty
  }
  const encode = (value: RichTextValue) => ({ [key]: z.json().parse(value) })
  const [value, change] = useFieldDraft(() => read(row), encode, read, undefined,
    { field: name, local: mode !== 'saved' ? { row, onChange: next => onChange?.(encode(next)) } : undefined })
  return <Suspense fallback={<div className={cardDescription ? 'h-(--description-min)' : 'min-h-control-md'} aria-busy="true" />}>
    <RichTextControl {...control} cardDescription={cardDescription} t={t} upload={mode === 'admin' ? undefined : upload}
      onUploading={pending} value={value} onValueChange={change} />
  </Suspense>
}
