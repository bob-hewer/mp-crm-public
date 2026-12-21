import { CrmValue } from '../ui/CrmField'
import { FieldHelp } from '../ui/FieldActions'
import { TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { BuilderRelationTables } from './BuilderRelationTables'
import {
  captionTarget, multipleRelation, setting, type DraftField, type FieldSummary, type ObjectSummary,
} from './builder-model'

type Props = {
  dark: boolean
  object: string
  objects: ObjectSummary[]
  revision: string
  value: DraftField
  change: (patch: Partial<DraftField>) => void
  published?: FieldSummary
  editable: boolean
  cascade: boolean
  tables: boolean
  issue?: string
}

export function BuilderRelationSide({ dark, object, objects, revision,
  value, change, published, editable, cascade, tables, issue }: Props) {
  const { b, i18n } = useBuilderLabels(dark)
  const { key, label, type, settings } = value
  const item = objects.find(entry => entry.key === object)
  const rename = editable && (!published || setting(published, 'label')?.editable &&
    captionTarget(item, i18n.locale, key, true) !== 'readonly')
  const keyIssue = issue && ['invalidField', 'duplicate', 'descriptionReserved', 'reservedField'].includes(issue) ? b(issue) : undefined
  const visible = !(settings.hidden ?? setting(published, 'hidden')?.value) && !(settings.archived ?? setting(published, 'archived')?.value)
  return <>
    <div className="grid min-w-0 gap-2.5">
      {published || !editable ? <CrmValue fieldType="text" widthUnits="full" label={b('fieldKey')} value={key} framed /> :
        <TextEntry dark={dark} label={b('fieldKey')} description={b('invalidField')} issue={keyIssue}
          value={key} change={key => change({ key })} />}
      {rename ? <TextEntry dark={dark} label={b('fieldName')} value={label} change={label => change({ label })}
        issue={issue === 'missingName' ? b(issue) : undefined} /> :
        <CrmValue fieldType="text" widthUnits="full" label={b('fieldName')} value={label} framed />}
    </div>
    {editable && cascade && <div className="flex w-fit max-w-full items-center gap-1">
      <Toggle dark={dark} label={b('cascade')} checked={value.cascade} change={cascade => change({ cascade })} />
      <FieldHelp description={b('cascadeHint')} focusable />
    </div>}
    {tables && visible && multipleRelation(type) && <BuilderRelationTables dark={dark}
      source={published && { object, name: key, revision }} value={value.cardTable} change={cardTable => change({ cardTable })} />}
  </>
}
