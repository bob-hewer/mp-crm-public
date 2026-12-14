import { IconPlus } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { TextareaControl } from '../ui/ValueControls'
import { aggregateChoices, calculationPaths } from './builder-calculation'
import type { FieldParameters } from './BuilderParameters'
import { Choice, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { objectValue, setting, withSetting, type Settings } from './builder-model'

export function BuilderCalculation(props: FieldParameters) {
  const { dark, type, field, settings, update } = props
  const { action, b } = useBuilderLabels(dark)
  const expression = type === 'expression'
  const calculation = objectValue(settings.calculation)
  const current = String(calculation.path ?? '')
  const [picked, pick] = useState('')
  const [path, follow] = useState(() => current.split('.').slice(0, -1).join('.'))
  const { kinds, paths, prefix, through } = calculationPaths(props, path)
  const aggregates = aggregateChoices(kinds.get(current))
  const aggregate = String(calculation.aggregate ?? 'count')
  const template = objectValue(settings.expressionTemplate)
  const source = typeof template.source === 'string' ? template.source : ''
  const tags = Array.isArray(template.tags) ? template.tags : []
  const serial = tags.findIndex(tag => objectValue(tag).kind === 'number')
  const number = objectValue(tags[serial])
  const mode = typeof calculation.mode === 'string' ? calculation.mode : 'sync'
  const capture = type === 'lookup' && mode !== 'sync'
  const setTemplate = (value: Settings) => update({ ...settings, expressionTemplate: value })
  const bind = (value: string) => update({ ...settings, calculation: {
    ...calculation, path: value, ...(type === 'rollup' && !calculation.aggregate && { aggregate: 'count' }),
  } })
  return <section className="grid gap-3">
    {setting(field, 'materialized')?.editable && !capture && <Toggle dark={dark} label={b('storeResult')}
      checked={settings.materialized === true} change={materialized => update({ ...settings, materialized })} />}
    {setting(field, expression ? 'expressionTemplate' : 'calculation')?.editable && <>
      {expression ? <CrmField dark={dark} standalone widthUnits="full" fieldType="long_text" label={b('expressionSource')} required>
        {control => <TextareaControl {...control} autoRows={5} value={source} placeholder={b('expressionExample')}
          onValueChange={source => setTemplate({ ...template, source })} />}
      </CrmField> : <TextEntry dark={dark} label={b('path')} value={current} change={value => {
        bind(value)
        follow(value.split('.').slice(0, -1).join('.'))
        pick('')
      }} description={b(type === 'rollup' ? 'collectionHint' : 'lookupHint')}
        issue={type === 'rollup' && !aggregates.includes(aggregate) ? b('mismatchedAggregate') : undefined} />}
      <div className="flex flex-wrap items-end gap-2">
        {through.length > 0 && <div className="min-w-40 flex-1">
          <Choice dark={dark} label={b('through')} value={prefix.slice(0, -1) || '$here'}
            items={['$here', ...through]} display={id => id === '$here' ? b('sameObject') : id}
            change={v => { follow(v === '$here' ? '' : v); pick('') }} />
        </div>}
        {paths.length > 0 && <div className="min-w-40 flex-1">
          <Choice dark={dark} label={b('availableField')} value={picked} items={paths} change={pick} />
        </div>}
        {paths.length > 0 && <ButtonControl label={b('insert')} appearance={action} leading={<IconPlus />} disabled={!picked}
          onClick={() => expression ? setTemplate({ ...template, source: source + '{' + picked + '}' }) : bind(picked)} />}
      </div>
      {type === 'lookup' && <Choice dark={dark} label={b('lookupMode')} items={['sync', 'copy_once', 'copy_on_relation_change']}
        value={mode} display={b} change={mode => update({ ...settings, ...(mode !== 'sync' && { materialized: true }),
          calculation: { ...calculation, mode } })} />}
      {type === 'rollup' && <Choice dark={dark} label={b('aggregate')} items={aggregates}
        value={aggregate} display={name => b('aggregate.' + name)}
        change={aggregate => update({ ...settings, calculation: { ...calculation, aggregate } })} />}
      {expression && <>
        <Toggle dark={dark} label={b('serial')} checked={serial >= 0} change={enabled => {
          if (enabled) setTemplate({ ...template, tags: [...tags, { kind: 'number', id: 'serial', digits: 6 }] })
          else setTemplate(withSetting({ ...template, tags: tags.filter((_, i) => i !== serial) }, 'start', undefined))
        }} />
        {serial >= 0 && <div className="grid gap-2 sm:grid-cols-3">
          <TextEntry dark={dark} label={b('tagKey')} value={String(number.id ?? '')}
            change={id => setTemplate({ ...template, tags: tags.map((tag, i) => i === serial ? { ...number, id } : tag) })} />
          <TextEntry dark={dark} label={b('digits')} value={String(number.digits ?? 6)} change={text => {
            const digits = /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : text
            setTemplate({ ...template, tags: tags.map((tag, i) => i === serial ? { ...number, digits } : tag) })
          }} />
          <TextEntry dark={dark} label={b('start')} value={String(template.start ?? 1)} change={text => {
            const start = /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : text
            setTemplate({ ...template, start })
          }} />
        </div>}
      </>}
    </>}
  </section>
}
