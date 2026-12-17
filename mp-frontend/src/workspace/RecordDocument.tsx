import { z } from 'zod'
import type { RecordProjection } from '../records'
import { useFieldDraft } from '../ui/field-edit'
import type { FieldControl } from '../ui/CrmField'
import { lazy, Suspense } from 'react'
import type { RichTextValue } from '../ui/RichTextControl'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'

const RichTextControl = lazy(async () => ({ default: (await import('../ui/RichTextControl')).RichTextControl }))

const empty: RichTextValue = { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph' }] } }

// The shared editor has no link or mention extension. Never feed an existing
// document through a narrower Tiptap schema that would strip those nodes.
function supportedNode(node: unknown): boolean {
  if (!node || typeof node !== 'object' || !('type' in node) || node.type === 'mention') return false
  if ('marks' in node && (!Array.isArray(node.marks) || node.marks.some(mark => mark.type === 'link'))) return false
  return !('content' in node) || Array.isArray(node.content) && node.content.every(supportedNode)
}

export function editableDocument(value: unknown): value is RichTextValue {
  return !!value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 1 &&
    'doc' in value && supportedNode(value.doc)
}

export function RecordDocument({ field, name, row, mode, onChange, control, cardDescription }: RecordInputProps & { control: FieldControl }) {
  const { t } = useInputLabels()
  const key = field.attributes[0].key
  function read(source: RecordProjection) {
    const value = source.values[key]
    return editableDocument(value) ? value : empty
  }
  const encode = (value: RichTextValue) => ({ [key]: z.json().parse(value) })
  const [value, change] = useFieldDraft(() => read(row), encode, read, undefined,
    { field: name, local: mode !== 'saved' ? { row, onChange: next => onChange?.(encode(next)) } : undefined })
  return <Suspense fallback={<div className={cardDescription ? 'h-(--description-min)' : 'min-h-control-md'} aria-busy="true" />}>
    <RichTextControl {...control} cardDescription={cardDescription} t={t} value={value} onValueChange={change} />
  </Suspense>
}
