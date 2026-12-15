import type { RecordProjection, RecordValues } from '../records'
import { CrmField, CrmValue } from '../ui/CrmField'
import { contactList } from '../ui/contact-value'
import { fieldFeedback } from '../ui/feedback/messages'
import { FieldSet } from '../ui/field-presentation'
import { useInputLabels } from './input-labels'
import { RecordFile } from './RecordFile'
import { RecordScalar, scalarTypes } from './RecordScalar'
import { RecordRelation } from './RecordRelation'
import { collectionTypes, RecordCollection, RecordContact } from './RecordCollection'
import { editableDocument, RecordDocument } from './RecordDocument'
import { useFieldDisplay } from './field-display'
import { fieldVisible, label, type FieldInfo, type Placement, type Schema } from './schema'

export type RecordInputProps = {
  name: string
  field: FieldInfo
  row: RecordProjection
  csrfToken: string
  dark: boolean
  mode: 'saved' | 'create' | 'transition' | 'admin' | 'createMember'
  cardTitle?: boolean
  hideLabel?: boolean
  relationView?: Placement['relationView']
  tables?: Placement['tables']
  allowAdd?: boolean
  createMember?: (target: Schema) => (() => void) | undefined
  relatedDrafts?: readonly RecordProjection[]
  onEditMember?: (target: Schema, id: string) => void
  candidateSource?: { object: string; id: string; draftRevision: number }
  candidateIds?: ReadonlySet<string>
  onChange?: (values: RecordValues) => void
  onInvalid?: (name: string, issue?: string) => void
  issue?: string
  warning?: string
  revision?: number
  onOpen?: (object: string, id: string) => void
}

export function RecordInput(props: RecordInputProps) {
  const { name, field, row, mode, issue } = props
  const { feedback } = useInputLabels()
  const display = useFieldDisplay()
  const hints = row.ruleStates?.[name]
  if (hints?.visible === false) return null
  const admin = mode === 'transition' || mode === 'admin' || mode === 'createMember'
  const kind = field.component ?? field.type
  const editable = (mode === 'create' || mode === 'createMember' ? field.create : field.update) && hints?.editable !== false &&
    (mode !== 'saved' || fieldVisible(field, 'inlineEditable'))
  const required = mode === 'transition' || (hints?.required ?? field.settings?.required === true)
  const warning = props.warning ?? (row.warnings && fieldFeedback(row.warnings, {
    object: row.object, id: row.id, field: name, attributes: field.attributes.map(attr => attr.key),
  }, feedback, 'warning').warning)
  const table = props.relationView === 'table'
  const shared = { copy: fieldVisible(field, 'copyable') ? undefined : false as const, label: label(name, field), fieldType: kind, issue, warning,
    hideLabel: table || props.cardTitle || props.hideLabel, widthUnits: table || props.cardTitle || props.hideLabel ? 'full' as const : undefined }
  const roles = kind === 'currency' ? ['value', 'currency'] :
    kind === 'contact' || kind === 'multi_contact' ? ['kind', 'value', 'label'] : ['value']
  const complete = roles.length === field.attributes.length && roles.every(role =>
    field.attributes.some(attr => attr.role === role && (mode !== 'saved' || Object.hasOwn(row.values, field.multiple ? name : attr.key))))
  const files = kind === 'attachments' || kind === 'image'
  const relation = !!field.relation
  const hasIdentity = field.attributes.some(attr => attr.role === 'id') &&
    (!field.relation?.startsWith('parent') || field.attributes.some(attr => attr.role === 'type'))
  const validItems = kind !== 'multi_contact' || row.values[name] == null || contactList.safeParse(row.values[name]).success
  const document = row.values[field.attributes[0]?.key]
  const Editor = kind === 'rich_text' && (document == null || editableDocument(document)) ? RecordDocument :
    kind === 'contact' ? RecordContact : collectionTypes.has(kind) ? RecordCollection :
    scalarTypes.has(kind) ? RecordScalar : null
  const vertical = !admin && (files || collectionTypes.has(kind) || kind === 'long_text' || kind === 'rich_text' ||
    table || props.relationView === 'rows' && ['many', 'parents'].includes(field.relation ?? ''))
  return <FieldSet {...vertical && { layout: 'tile' as const }} usage={admin ? 'admin' : 'card'}>
    {files || relation || (editable && complete && validItems && Editor)
      ? <CrmField {...shared} dark={props.dark} required={required}>
          {control => files ? <RecordFile {...props} control={control} editable={editable && complete} /> : relation
            ? <RecordRelation {...props} control={control} editable={editable && hasIdentity} />
            : Editor && <Editor {...props} control={control} />}
        </CrmField>
      : <CrmValue {...shared} value={display(field, row.values, name)} />}
  </FieldSet>
}
