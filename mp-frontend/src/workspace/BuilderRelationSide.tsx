import { CrmValue } from '../ui/CrmField'
import { BuilderFieldPreview } from './BuilderFieldPreview'
import { DraftRequired, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { PublishedProperties } from './BuilderOverview'
import { BuilderParameters, FieldBasics, type FieldParameters } from './BuilderParameters'
import { BuilderRelationTables } from './BuilderRelationTables'
import { BuilderRules } from './BuilderRules'
import { TaskFieldScope } from './TaskFieldScope'
import {
  captionTarget, multipleRelation, setting, taskScopeProblem, type DraftField, type FieldSummary,
  type Manager, type ObjectSummary,
} from './builder-model'

type Props = {
  dark: boolean
  csrfToken: string
  object: string
  objects: ObjectSummary[]
  fieldTypes: Manager['fieldTypes']
  catalogs: Manager['optionCatalogs']
  revision: string
  value: DraftField
  change: (patch: Partial<DraftField>) => void
  published?: FieldSummary
  editable: boolean
  cascade: boolean
  tables: boolean
  scope: boolean
  conditions: Map<string, string>
  issue?: string
  drafts?: DraftField[]
  local: string[]
}

export function BuilderRelationSide({ dark, csrfToken, object, objects, fieldTypes, catalogs, revision,
  value, change, published, editable, cascade, tables, scope, conditions, issue, drafts, local }: Props) {
  const { b, i18n } = useBuilderLabels(dark)
  const { key, label, type, settings } = value
  const item = objects.find(entry => entry.key === object)
  const descriptor = fieldTypes.find(entry => entry.key === type)
  const field = published ?? { key, open: true, properties: descriptor?.properties }
  const rename = editable && (!published || setting(field, 'label')?.editable &&
    captionTarget(item, i18n.locale, key, true) !== 'readonly')
  const keyIssue = issue && ['invalidField', 'duplicate', 'descriptionReserved', 'reservedField'].includes(issue) ? b(issue) : undefined
  const visible = !(settings.hidden ?? setting(field, 'hidden')?.value) && !(settings.archived ?? setting(field, 'archived')?.value)
  const targets = value.target ? [value.target] : value.targets
  const required = value.required || !!value.when
  const parameters: FieldParameters = {
    dark, csrfToken, type, field, settings, objects, fieldTypes, drafts, object, local, creating: !published, required,
    update: settings => change({ settings, ...scope && settings.hidden === true && { taskScope: published ? 'all' : undefined } }),
  }
  const draftRequired = !published && setting(field, 'required')?.editable !== false &&
    <DraftRequired dark={dark} field={value} conditions={conditions} update={change} />
  return <>
    <FieldBasics {...parameters} readOnly={!editable} draftRequired={draftRequired}>
      {published || !editable ? <CrmValue fieldType="text" widthUnits="full" label={b('fieldKey')} value={key} framed /> :
        <TextEntry dark={dark} label={b('fieldKey')} description={b('invalidField')} issue={keyIssue}
          value={key} change={key => change({ key })} />}
      {rename ? <TextEntry dark={dark} label={b('fieldName')} value={label} change={label => change({ label })}
        issue={issue === 'missingName' ? b(issue) : undefined} /> :
        <CrmValue fieldType="text" widthUnits="full" label={b('fieldName')} value={label} framed />}
    </FieldBasics>
    {editable && scope && visible && <TaskFieldScope dark={dark} csrfToken={csrfToken} value={value.taskScope}
      issue={taskScopeProblem(value.taskScope, settings, required)} change={taskScope => change({ taskScope })} />}
    {editable && <BuilderParameters {...parameters} />}
    {editable && cascade && <div className="grid gap-1">
      <Toggle dark={dark} label={b('cascade')} checked={value.cascade} change={cascade => change({ cascade })} />
      <p className="text-sm text-muted">{b('cascadeHint')}</p>
    </div>}
    {tables && visible && multipleRelation(type) && <BuilderRelationTables dark={dark}
      source={published && { object, name: key, revision }} value={value.cardTable} change={cardTable => change({ cardTable })} />}
    {!editable && published && <PublishedProperties dark={dark} item={published} catalogs={catalogs} />}
    {editable && published && <BuilderRules dark={dark} csrfToken={csrfToken} object={object} field={field}
      settings={settings} update={parameters.update} targets={targets} />}
    {editable && descriptor && <BuilderFieldPreview dark={dark} csrfToken={csrfToken} object={object} name={key}
      descriptor={descriptor} targets={targets} settings={{ ...settings, label, ...!published && { required } }} />}
  </>
}
