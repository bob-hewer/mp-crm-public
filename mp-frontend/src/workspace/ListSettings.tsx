import { useState } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { Choice } from './BuilderFields'
import { listModel, type ListFields } from './list-model'
import { parentFields, type ViewSettings } from './record-view-settings'
import { useLabels } from './runtime'
import { label, type Schema } from './schema'

type Props = {
  dark: boolean
  schema: Schema
  settings: ViewSettings
  hierarchy?: boolean
  close: () => void
  apply: (patch: ViewSettings) => void
}

export function ListSettings({ dark, schema, settings, hierarchy, close, apply }: Props) {
  const { t, primary } = useLabels(dark)
  const { choices, top, bottom } = listModel(schema, settings.listFields)
  const [fields, setFields] = useState({ top, bottom })
  const parents = hierarchy ? parentFields(schema) : []
  const [parent, changeParent] = useState(settings.parentField && parents.includes(settings.parentField) ? settings.parentField : '$none')
  function row(name: keyof ListFields) {
    const title = t(name === 'top' ? 'listTop' : 'listBottom')
    return <fieldset className="grid min-w-0 grid-cols-2 gap-2">
      <legend className="mb-1 font-medium">{title}</legend>
      {[1, 0].map(index => {
        const value = fields[name][index] ?? '$none'
        const items = choices.filter(key => key === value || !fields.top.includes(key) &&
          (settings.layout === 'singleLine' || !fields.bottom.includes(key)))
        return <Choice key={index} dark={dark} label={t(index ? 'listInner' : 'listEdge')} value={value}
          items={['$none', ...items]} display={key => key === '$none' ? t('listEmpty') : label(key, schema.fields[key])}
          change={key => {
            const next = [...fields[name]]
            next[index] = key
            const selected = next.filter(item => item !== '$none')
            if (name === 'top') setFields({ top: selected, bottom: fields.bottom.filter(item => item !== key) })
            else setFields({ ...fields, bottom: selected })
          }} />
      })}
    </fieldset>
  }
  return <Modal open onClose={close} title={t('viewSettings')}>
    <FieldSet usage="admin">
      <div className="grid w-[min(40rem,90vw)] max-w-full gap-3 p-3">
        {row('top')}
        {settings.layout !== 'singleLine' && row('bottom')}
        {!!parents.length && <>
          <Choice dark={dark} label={t('hierarchy')} items={['$none', ...parents]} value={parent} change={changeParent}
            display={key => key === '$none' ? t('flatList') : label(key, schema.fields[key])} />
          {parent !== '$none' && <p className="text-sm text-muted">{t('hierarchyHint')}</p>}
        </>}
        <div className="flex justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
          <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} onClick={() => apply({
            listFields: fields,
            ...(parents.length && (parent !== '$none' || settings.parentField) && { parentField: parent === '$none' ? null : parent }),
          })} />
        </div>
      </div>
    </FieldSet>
  </Modal>
}
