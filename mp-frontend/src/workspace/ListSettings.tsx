import { useState, type ReactNode } from 'react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { Choice } from './BuilderFields'
import { VisibleColumns } from './RecordListDialogs'
import { listGroupFields, listModel, listSumFields, type ListFields } from './list-model'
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
  imageAvailable?: boolean
  close: () => void
  apply: (patch: ViewSettings) => void
}

export function ListSettings({ dark, schema, settings, viewFilter, hierarchy, grouping, imageAvailable, close, apply }: Props) {
  const { t, primary, i18n } = useLabels(dark)
  const [draft, setFields] = useState<ListFields>()
  const model = listModel(schema, draft ?? settings.listFields)
  const fields = draft ?? { ...settings.listFields, top: model.top, bottom: model.bottom }
  const detail = fields.detail === settings.listFields?.detail ? model.detail : fields.detail
  const parents = hierarchy ? parentFields(schema) : []
  const [parent, changeParent] = useState(settings.parentField && parents.includes(settings.parentField) ? settings.parentField : '$none')
  const groups = grouping ? listGroupFields(schema) : []
  const [group, changeGroup] = useState(settings.listGroupBy && groups.includes(settings.listGroupBy) ? settings.listGroupBy : '$none')
  const sums = grouping ? listSumFields(schema) : []
  const [sum, changeSum] = useState(settings.listGroupSum && sums.includes(settings.listGroupSum) ? settings.listGroupSum : '$none')
  function row(name: 'top' | 'bottom' | 'detail') {
    const title = t(name === 'detail' ? 'listDetail' : name === 'top' ? 'listTop' : 'listBottom')
    const selected = name === 'detail' ? detail ? [detail] : [] : fields[name]
    const exclude = new Set([
      ...name === 'top' ? [] : fields.top,
      ...name === 'bottom' || settings.layout === 'singleLine' ? [] : fields.bottom,
      ...name !== 'detail' && detail && settings.layout !== 'singleLine' ? [detail] : [],
    ])
    const available = model.choices.filter(key => !exclude.has(key))
    if (name === 'detail' && model.tags) available.unshift(model.tags)
    const captions = selected.flatMap(key => schema.fields[key] ? [label(key, schema.fields[key])] : [])
    return <fieldset className="min-w-0">
      <legend className="mb-1 font-medium">{title}</legend>
      <VisibleColumns inMenu={false} keepOne={false} max={name === 'detail' ? 1 : 2} dark={dark} schema={schema}
        fields={selected} available={available} exclude={exclude} allowRelated={(source, key) => source.fields[key].type !== 'image'}
        change={next => {
          if (name === 'detail') setFields({ ...fields, detail: next[0] ?? null })
          else if (name === 'bottom') setFields({ ...fields, bottom: next })
          else setFields({ ...fields, top: next, bottom: fields.bottom.filter(key => !next.includes(key)),
            ...detail && next.includes(detail) && { detail: null } })
        }} />
      {!!captions.length && <div className="truncate px-1.5 text-xs text-muted">{captions.join(' · ')}</div>}
    </fieldset>
  }
  function badge(name: 'badge' | 'endBadge') {
    const value = name === 'badge' ? model.status : model.endBadge
    return <Choice dark={dark} label={t(name === 'badge' ? 'listBadge' : 'listEndBadge')}
      items={['$none', ...model.badges]} value={value || '$none'}
      change={key => setFields({ ...fields, [name]: key === '$none' ? null : key })}
      display={key => key === '$none' ? t('noBadge') : label(key, schema.fields[key])} />
  }
  return <Modal open onClose={close} title={t('viewSettings')}>
    <FieldSet usage="admin">
      <div className="grid w-[min(26rem,90vw)] max-w-full gap-3 p-3">
        {viewFilter}
        {settings.layout !== 'singleLine' && row('detail')}
        <div className="grid grid-cols-2 gap-3">
          {row('top')}
          {settings.layout !== 'singleLine' && row('bottom')}
        </div>
        {!!model.badges.length && <>{badge('badge')}{badge('endBadge')}</>}
        {imageAvailable && <Choice dark={dark} label={t('listImage')} value={fields.image ?? 'none'}
          items={['none', 'avatar', 'cover']} display={key => key === 'none' ? t('noImage') : i18n._('builder.' + key)}
          change={key => setFields({ ...fields, image: key === 'avatar' || key === 'cover' ? key : 'none' })} />}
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
            listFields: fields,
            ...(grouping && (group !== '$none' || settings.listGroupBy) && { listGroupBy: group === '$none' ? null : group }),
            ...(grouping && (sum !== '$none' || settings.listGroupSum) && { listGroupSum: group === '$none' || sum === '$none' ? null : sum }),
            ...(parents.length && (parent !== '$none' || settings.parentField) && { parentField: parent === '$none' ? null : parent }),
          })} />
        </div>
      </div>
    </FieldSet>
  </Modal>
}
