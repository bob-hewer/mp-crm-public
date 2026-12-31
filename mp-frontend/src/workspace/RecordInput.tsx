import { Fragment, lazy, Suspense } from 'react'
import type { RecordProjection, RecordValues, TaskPlacement } from '../records'
import type { RelationPreview } from '../relations'
import { CrmField, CrmValue } from '../ui/CrmField'
import type { SectionDisclosure, SectionEdit } from '../ui/card/CardSection'
import { checklist } from '../ui/checklist-value'
import { contactList, displayContact, displayUrl } from '../ui/contact-value'
import { fieldFeedback } from '../ui/feedback/messages'
import { FieldSet } from '../ui/field-presentation'
import { urlLink } from '../ui/UrlControl'
import { useInputLabels } from './input-labels'
import { RecordFile } from './RecordFile'
import { RecordScalar, scalarTypes } from './RecordScalar'
import { RecordInputOptions, writableCatalog } from './RecordInputOptions'
import { RecordTags } from './RecordTags'
import { RecordRelation } from './RecordRelation'
import { TaskCardStage } from './TaskCardStage'
import type { TaskContextSource } from './TaskLinks'
import { collectionTypes, RecordCollection, RecordContact } from './RecordCollection'
import { editableDocument, RecordDocument } from './RecordDocument'
import { readContact, useFieldDisplay, usePhoneFormat } from './field-display'
import { displayValues } from './display-path'
import { fieldVisible, label, taskLinkFields, type FieldInfo, type Placement, type RelationTable, type Schema } from './schema'

const TaskLinks = lazy(() => import('./TaskLinks'))

export type RecordInputProps = {
  name: string
  field: FieldInfo
  row: RecordProjection
  csrfToken: string
  dark: boolean
  mode: 'saved' | 'create' | 'transition' | 'admin' | 'createMember'
  onTaskLinksCommitted?: (version: number) => void
  cardTitle?: boolean
  cardTags?: boolean | 'compact'
  cardDescription?: boolean
  cardSchema?: Schema
  taskContext?: TaskContextSource
  taskPlacement?: TaskPlacement
  canRelate?: boolean
  writable?: boolean
  disabled?: boolean
  publishing?: (busy: boolean) => void
  hideLabel?: boolean
  relationView?: Placement['relationView']
  relationSection?: { title: string; color?: string; height: number; disclosure: SectionDisclosure; edit?: SectionEdit }
  tables?: Placement['tables']
  relationScope?: string
  onTableChange?: (target: string, settings: RelationTable) => void
  allowAdd?: boolean
  createMember?: (target: Schema, choices: readonly Schema[]) => { pending: boolean; open: (initialName?: string) => void } | undefined
  pinnedMember?: { id: string; object: string }
  relatedDrafts?: readonly RecordProjection[]
  onEditMember?: (target: Schema, id: string) => void
  candidateSource?: { object: string; id: string; draftRevision: number }
  candidatePreview?: { title: string; fields: string[]; attributes: string[] }
  onDraftPreview?: (attribute: string, preview: RelationPreview) => void
  candidateIds?: ReadonlySet<string>
  onChange?: (values: RecordValues) => void
  onInvalid?: (name: string, issue?: string) => void
  issue?: string
  warning?: string
  revision?: number
  onOpen?: (object: string, id: string) => void
}

export function canEditInput(field: FieldInfo, mode: RecordInputProps['mode'], editable?: boolean) {
  const permitted = mode === 'create' || mode === 'createMember' ? field.create : field.update
  return permitted && editable !== false && (mode !== 'saved' || fieldVisible(field, 'inlineEditable'))
}

export function RecordInput(props: RecordInputProps) {
  const { name, field, row, mode, issue } = props
  const { feedback } = useInputLabels()
  const display = useFieldDisplay()
  const formatPhone = usePhoneFormat(field)
  const hints = row.ruleStates?.[name]
  if (hints?.visible === false) return null
  const admin = mode === 'transition' || mode === 'admin'
  const kind = field.component ?? field.type
  let editable = canEditInput(field, mode, hints?.editable)
  if (props.cardSchema?.object === 'Task' && mode === 'saved' && taskLinkFields.some(key => key === name)) {
    // The inverse collection cannot be replaced. The saved relation control
    // edits membership through deltas on the writable forward relation.
    const inverse = name === 'successors' && props.cardSchema.fields.predecessors?.update
    editable = !!props.writable && !!props.canRelate &&
      canEditInput(inverse ? { ...field, update: true } : field, mode, hints?.editable)
  }
  const required = mode === 'transition' || (hints?.required ?? field.settings?.required === true)
  const warning = props.warning ?? (row.warnings && fieldFeedback(row.warnings, {
    object: row.object, id: row.id, field: name, attributes: field.attributes.map(attr => attr.key),
  }, feedback, 'warning').warning)
  const table = props.relationView === 'table'
  const description = props.cardDescription && kind === 'rich_text'
  const hideLabel = table || props.cardTitle || description || props.hideLabel
  const copyable = !description && kind !== 'checklist' && fieldVisible(field, 'copyable')
  const help = field.settings?.description
  const shared = {
    description: field.settings?.descriptionEnabled !== false && typeof help === 'string' && help.trim() ? help : undefined,
    copy: copyable ? undefined : false as const, label: label(name, field), fieldType: kind, issue, warning,
    hideLabel, widthUnits: hideLabel ? 'full' as const : undefined }
  const roles = kind === 'checklist' ? ['text', 'checked'] : kind === 'currency' ? ['value', 'currency'] :
    kind === 'contact' || kind === 'multi_contact' ? ['kind', 'value', 'label'] : ['value']
  const complete = roles.length === field.attributes.length && roles.every(role =>
    field.attributes.some(attr => attr.role === role && (mode !== 'saved' || Object.hasOwn(row.values, field.multiple ? name : attr.key))))
  const files = kind === 'attachments' || kind === 'image'
  const readableControl = description || kind === 'checklist'
  const tags = props.cardTags && kind === 'multi_enum'
  // Catalog commands need a real draft identity. The graph node's UUID
  // only becomes a record identity after the source card saves.
  const source = mode === 'createMember' && props.candidateSource
  const choices = source ? { ...props, mode: 'create' as const, revision: source.draftRevision, row: { ...row, id: source.id } } : props
  const catalogId = (kind === 'enum' || kind === 'multi_enum') && !tags && writableCatalog(choices)
  const relation = !!field.relation
  const hasIdentity = field.attributes.some(attr => attr.role === 'id') &&
    (!field.relation?.startsWith('parent') || field.attributes.some(attr => attr.role === 'type'))
  const itemSchema = kind === 'multi_contact' ? contactList : kind === 'checklist' ? checklist : undefined
  const validItems = !itemSchema || row.values[name] == null || itemSchema.safeParse(row.values[name]).success
  const document = row.values[field.attributes[0]?.key]
  const Editor = kind === 'rich_text' && (document == null || editableDocument(document)) ? RecordDocument :
    kind === 'contact' ? RecordContact : collectionTypes.has(kind) ? RecordCollection :
    scalarTypes.has(kind) ? RecordScalar : null
  const vertical = !admin && (files || collectionTypes.has(kind) || kind === 'long_text' || kind === 'rich_text' ||
    table || props.relationView === 'rows' && ['many', 'parents'].includes(field.relation ?? ''))
  function readOnly() {
    const values = displayValues(row, name)
    const text = display(field, values, name)
    if (description) return <div data-description-text="" data-scroll-member-y="" className="min-h-(--description-min) max-h-(--description-limit) overflow-y-auto">
      <CrmValue {...shared} value={text} />
    </div>
    if (kind === 'url') return <CrmValue {...shared} value={urlLink(text) ?? text} copyText={text} />
    const raw = values[name]
    const contact = kind === 'contact' && readContact(field, values)
    const items = contact ? [contact] : kind === 'multi_contact' ? contactList.safeParse(raw).data
      : kind === 'multi_url' && Array.isArray(raw) ? raw.flatMap(value =>
        typeof value === 'string' && displayUrl(value) ? [{ kind: 'url' as const, label: '', value }] : []) : undefined
    if (items?.some(item => item.kind === 'url')) {
      const entries = items.filter(item => displayContact(item, formatPhone))
      return <CrmValue {...shared} copyText={text} value={<span className="min-w-0 wrap-anywhere">
        {entries.map((item, index) => {
          const link = item.kind === 'url' && urlLink(item.value)
          return <Fragment key={index}>{index > 0 && ', '}
            {link ? <>{link}{item.label && ' · ' + item.label}</> : displayContact(item, formatPhone)}
          </Fragment>
        })}
      </span>} />
    }
    return <CrmValue {...shared} value={text} />
  }
  // A related projection carries display values only. In particular it
  // cannot open a file control bound to the source record's identity.
  if (name.includes('.')) return readOnly()
  if (kind === 'taskContext') {
    const source = props.taskContext
    return source && <Suspense fallback={null}>
      <TaskLinks caption={shared.label} dark={props.dark} csrfToken={props.csrfToken} query={source.query}
        pages={source.pages} row={{ ...row, version: source.version }} writable={!!props.writable}
        pending={props.disabled} onOpen={props.onOpen} />
    </Suspense>
  }
  if (props.cardSchema && name === 'stage' && field.targets?.[0] === 'TaskStage') {
    return <TaskCardStage schema={props.cardSchema} row={row} dark={props.dark} csrfToken={props.csrfToken}
      caption={shared.label} draft={mode === 'create' || mode === 'createMember'}
      writable={mode === 'create' || mode === 'createMember' || editable && !!props.canRelate}
      disabled={props.disabled} onChange={props.onChange} />
  }
  return <FieldSet {...vertical && { layout: 'tile' as const }} usage={admin ? 'admin' : 'card'}>
    {files || tags || relation || ((editable || readableControl) && complete && validItems && Editor)
      ? <CrmField {...shared} dark={props.dark} required={required} disabled={readableControl && !editable}>
          {control => tags ? <RecordTags {...choices} control={control} editable={editable && complete && props.allowAdd !== false} />
            : files ? <RecordFile {...props} control={control} editable={editable && complete} /> : relation
            ? <RecordRelation {...props} control={control} editable={editable && hasIdentity} />
            : catalogId ? <RecordInputOptions {...choices} control={control} catalogId={catalogId} />
            : Editor && <Editor {...props} control={control} />}
        </CrmField>
      : readOnly()}
  </FieldSet>
}
