import { useState } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { Choice } from './BuilderFields'
import { VisibleColumns } from './RecordListDialogs'
import { listGroupFields, listModel, type ListFields } from './list-model'
import { parentFields, type ViewSettings } from './record-view-settings'
import { useLabels } from './runtime'
import { label, type Schema } from './schema'

type Props = {
  dark: boolean
  schema: Schema
  settings: ViewSettings
  hierarchy?: boolean
  grouping?: boolean
  close: () => void
  apply: (patch: ViewSettings) => void
}

export function ListSettings({ dark, schema, settings, hierarchy, grouping, close, apply }: Props) {
  const { t, primary, i18n } = useLabels(dark)
  const { choices, top, bottom } = listModel(schema, settings.listFields)
  const [draft, setFields] = useState<ListFields>()
  const fields = draft ?? { top, bottom }
  const parents = hierarchy ? parentFields(schema) : []
  const [parent, changeParent] = useState(settings.parentField && parents.includes(settings.parentField) ? settings.parentField : '$none')
  const groups = grouping ? listGroupFields(schema) : []
  const [group, changeGroup] = useState(settings.listGroupBy && groups.includes(settings.listGroupBy) ? settings.listGroupBy : '$none')
  function row(name: keyof ListFields) {
    const title = t(name === 'top' ? 'listTop' : 'listBottom')
    const exclude = new Set(name === 'bottom' ? fields.top : settings.layout === 'singleLine' ? [] : fields.bottom)
    return <fieldset className="min-w-0">
      <legend className="mb-1 font-medium">{title}</legend>
      <VisibleColumns inMenu={false} keepOne={false} max={2} dark={dark} schema={schema}
        fields={fields[name]} available={choices.filter(key => !exclude.has(key))} exclude={exclude}
        change={selected => setFields(name === 'top'
          ? { top: selected, bottom: fields.bottom.filter(key => !selected.includes(key)) }
          : { ...fields, bottom: selected })} />
    </fieldset>
  }
  return <Modal open onClose={close} title={t('viewSettings')}>
    <FieldSet usage="admin">
      <div className="grid w-[min(26rem,90vw)] max-w-full gap-3 p-3">
        {row('top')}
        {settings.layout !== 'singleLine' && row('bottom')}
        {!!groups.length && <Choice dark={dark} label={i18n._('board.group')} items={['$none', ...groups]} value={group} change={changeGroup}
          display={key => key === '$none' ? t('noGrouping') : label(key, schema.fields[key])} />}
        {!!parents.length && <>
          <Choice dark={dark} label={t('hierarchy')} items={['$none', ...parents]} value={parent} change={changeParent}
            display={key => key === '$none' ? t('flatList') : label(key, schema.fields[key])} />
          {parent !== '$none' && <p className="text-sm text-muted">{t('hierarchyHint')}</p>}
        </>}
        <div className="flex justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
          <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} onClick={() => apply({
            listFields: fields,
            ...(grouping && (group !== '$none' || settings.listGroupBy) && { listGroupBy: group === '$none' ? null : group }),
            ...(parents.length && (parent !== '$none' || settings.parentField) && { parentField: parent === '$none' ? null : parent }),
          })} />
        </div>
      </div>
    </FieldSet>
  </Modal>
}
