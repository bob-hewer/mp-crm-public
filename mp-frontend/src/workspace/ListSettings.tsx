import { useState, type ReactNode } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { Choice } from './BuilderFields'
import { listGroupFields, listSumFields } from './list-model'
import { parentFields, type ViewSettings } from './record-view-settings'
import { useLabels } from './runtime'
import { label, type Schema } from './schema'

type Props = {
  dark: boolean
  schema: Schema
  settings: ViewSettings
  viewFilter?: ReactNode
  hierarchy?: boolean
  grouping?: boolean
  close: () => void
  apply: (patch: ViewSettings) => void
}

export function ListSettings({ dark, schema, settings, viewFilter, hierarchy, grouping, close, apply }: Props) {
  const { t, primary, i18n } = useLabels(dark)
  const parents = hierarchy ? parentFields(schema) : []
  const [parent, changeParent] = useState(settings.parentField && parents.includes(settings.parentField) ? settings.parentField : '$none')
  const groups = grouping ? listGroupFields(schema) : []
  const [group, changeGroup] = useState(settings.listGroupBy && groups.includes(settings.listGroupBy) ? settings.listGroupBy : '$none')
  const sums = grouping ? listSumFields(schema) : []
  const [sum, changeSum] = useState(settings.listGroupSum && sums.includes(settings.listGroupSum) ? settings.listGroupSum : '$none')
  return <Modal open onClose={close} title={t('viewSettings')}>
    <FieldSet usage="admin">
      <div className="grid w-[min(26rem,90vw)] max-w-full gap-3 p-3">
        {viewFilter}
        {!!groups.length && <Choice dark={dark} label={i18n._('board.group')} items={['$none', ...groups]} value={group} change={changeGroup}
          display={key => key === '$none' ? t('noGrouping') : label(key, schema.fields[key])} />}
        {group !== '$none' && !!sums.length && <Choice dark={dark} label={t('listGroupSum')}
          items={['$none', ...sums]} value={sum} change={changeSum}
          display={key => key === '$none' ? t('total.none') : label(key, schema.fields[key])} />}
        {!!parents.length && <>
          <Choice dark={dark} label={t('hierarchy')} items={['$none', ...parents]} value={parent} change={changeParent}
            display={key => key === '$none' ? t('flatList') : label(key, schema.fields[key])} />
          {parent !== '$none' && <p className="text-sm text-muted">{t('hierarchyHint')}</p>}
        </>}
        <div className="flex justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
          <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} onClick={() => apply({
            ...(grouping && (group !== '$none' || settings.listGroupBy) && { listGroupBy: group === '$none' ? null : group }),
            ...(grouping && (sum !== '$none' || settings.listGroupSum) && { listGroupSum: group === '$none' || sum === '$none' ? null : sum }),
            ...(parents.length && (parent !== '$none' || settings.parentField) && { parentField: parent === '$none' ? null : parent }),
          })} />
        </div>
      </div>
    </FieldSet>
  </Modal>
}
