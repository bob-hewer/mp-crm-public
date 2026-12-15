import { IconPlus } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { ExpressionField } from '../ui/ExpressionField'
import { Alert } from '../ui/feedback/Feedback'
import { aggregateChoices, calculationPaths } from './builder-calculation'
import type { FieldParameters } from './BuilderParameters'
import { Choice, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { computed, formulaSource, objectValue, setting, withSetting, type Settings } from './builder-model'
import { useExpressionCatalog } from './expression-catalog'
import { useInputLabels } from './input-labels'

export function BuilderCalculation(props: FieldParameters) {
  const { dark, type, field, settings, update } = props
  const { action, b, i18n, problem } = useBuilderLabels(dark)
  const { t } = useInputLabels(i18n.locale === 'en' ? 'en' : 'ru')
  const ordinary = !computed.has(type)
  const formula = objectValue(settings.formula)
  const expression = type === 'expression' || ordinary
  const editable = setting(field, ordinary ? 'formula' : expression ? 'expressionTemplate' : 'calculation')?.editable
  const active = !ordinary || formula.enabled === true
  const catalog = useExpressionCatalog(expression && active && !!editable, 'sql')
  const calculation = objectValue(settings.calculation)
  const current = String(calculation.path ?? '')
  const [picked, pick] = useState('')
  const [path, follow] = useState(() => current.split('.').slice(0, -1).join('.'))
  const { fields, kinds, paths, prefix, through } = calculationPaths(props, path)
  const aggregates = aggregateChoices(kinds.get(current))
  const aggregate = String(calculation.aggregate ?? 'count')
  const template = objectValue(settings.expressionTemplate)
  const tagged = objectValue(formula.expression)
  const source = ordinary ? formulaSource(settings) : typeof template.source === 'string' ? template.source : ''
  const blocked = !active && (props.required || settings.required === true || settings.defaultValue != null ||
    type === 'currency' && !settings.currency)
  function changeFormula(enabled: boolean, source: string) {
    // Preserve the encoding supplied by the manager when editing imported programs.
    const expression = typeof tagged.version === 'number' ? { ...tagged, source } : source
    update({ ...settings, formula: { ...formula, enabled, expression } })
  }
  const tags = Array.isArray(template.tags) ? template.tags : []
  const serial = tags.findIndex(tag => objectValue(tag).kind === 'number')
  const number = objectValue(tags[serial])
  if (typeof number.id === 'string' && /^[a-z][A-Za-z0-9]{0,127}$/.test(number.id)
    && !kinds.has(number.id) && !through.includes(number.id) && field.key !== number.id) {
    fields.push({ kind: 'field', key: number.id, label: number.id, palette: 'sky' })
  }
  const mode = typeof calculation.mode === 'string' ? calculation.mode : 'sync'
  const capture = type === 'lookup' && mode !== 'sync'
  const setTemplate = (value: Settings) => update({ ...settings, expressionTemplate: value })
  const bind = (value: string) => update({ ...settings, calculation: {
    ...calculation, path: value, ...(type === 'rollup' && !calculation.aggregate && { aggregate: 'count' }),
  } })
  return <section className="grid gap-3">
    {setting(field, 'materialized')?.editable && !capture && <Toggle dark={dark} label={b('storeResult')}
      checked={settings.materialized === true} change={materialized => update({ ...settings, materialized })} />}
    {editable && ordinary && <>
      <Toggle dark={dark} label={b('automaticFormula')} checked={active} disabled={blocked}
        change={enabled => changeFormula(enabled, source)} />
      {blocked && <p className="text-sm text-muted">{b('automaticFormulaHint')}</p>}
    </>}
    {editable && active && <>
      {expression ? <>
        <ExpressionField dark={dark} widthUnits="full" fieldType="formulaEditor" label={b(ordinary ? 'formula' : 'expressionSource')} required
          clearLabel={t('clear')} fxLabel={t('formulaMode')} insertLabel={t('insertFormula')}
          fields={fields} formulas={catalog.formulas(t('formula'))}
          value={source} onValueChange={source => ordinary ? changeFormula(true, source) : setTemplate({ ...template, source })} />
        {!!catalog.error && <Alert tone="error" dark={dark} title={problem(catalog.error)} />}
      </> : <TextEntry dark={dark} label={b('path')} value={current} change={value => {
        bind(value)
        follow(value.split('.').slice(0, -1).join('.'))
        pick('')
      }} description={b(type === 'rollup' ? 'collectionHint' : 'lookupHint')}
        issue={type === 'rollup' && !aggregates.includes(aggregate) ? b('mismatchedAggregate') : undefined} />}
      {!expression && <div className="flex flex-wrap items-end gap-2">
        {through.length > 0 && <div className="min-w-40 flex-1">
          <Choice dark={dark} label={b('through')} value={prefix.slice(0, -1) || '$here'}
            items={['$here', ...through]} display={id => id === '$here' ? b('sameObject') : id}
            change={v => { follow(v === '$here' ? '' : v); pick('') }} />
        </div>}
        {paths.length > 0 && <div className="min-w-40 flex-1">
          <Choice dark={dark} label={b('availableField')} value={picked} items={paths} change={pick} />
        </div>}
        {paths.length > 0 && <ButtonControl label={b('insert')} appearance={action} leading={<IconPlus />} disabled={!picked}
          onClick={() => bind(picked)} />}
      </div>}
      {type === 'lookup' && <Choice dark={dark} label={b('lookupMode')} items={['sync', 'copy_once', 'copy_on_relation_change']}
        value={mode} display={b} change={mode => update({ ...settings, ...(mode !== 'sync' && { materialized: true }),
          calculation: { ...calculation, mode } })} />}
      {type === 'rollup' && <Choice dark={dark} label={b('aggregate')} items={aggregates}
        value={aggregate} display={name => b('aggregate.' + name)}
        change={aggregate => update({ ...settings, calculation: { ...calculation, aggregate } })} />}
      {expression && !ordinary && <>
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
