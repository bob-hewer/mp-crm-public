import { IconFilter, IconTrash } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useContext, useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { currencyChoices } from '../ui/currencies'
import { ExpressionField } from '../ui/ExpressionField'
import { Alert } from '../ui/feedback/Feedback'
import { aggregateChoices, calculationPaths } from './builder-calculation'
import { declaredMembers, type FieldParameters } from './BuilderParameters'
import { Choice, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { computed, formulaSource, objectValue, setting, withSetting, type Settings } from './builder-model'
import { useExpressionCatalog } from './expression-catalog'
import { Filter, FilterTags } from './Filter'
import { useInputLabels } from './input-labels'
import { PreferencesContext } from './preferences'
import { schemaQuery, useSubject } from './runtime'

function RollupFilter(props: FieldParameters & { member: { object: string; maxHops: number } }) {
  const { dark, csrfToken, settings, update } = props
  const { action, b, i18n, problem, t } = useBuilderLabels(dark)
  const calculation = objectValue(settings.calculation)
  const { member } = props
  const [open, show] = useState(false)
  const query = useQuery(schemaQuery(useSubject(), member.object, i18n.locale))
  const schema = query.data && { ...query.data, maxHops: Math.min(query.data.maxHops, member.maxHops) }
  const value = calculation.filter ? objectValue(calculation.filter) : undefined
  function apply(filter?: object) {
    const next = filter && z.record(z.string(), z.json()).parse(filter)
    update({ ...settings, calculation: withSetting(calculation, 'filter', next) })
    show(false)
  }
  const label = b('rollupFilter')
  return <section className="grid min-w-0 gap-1">
    <div className="flex flex-wrap items-center gap-2">
      <ButtonControl label={label} appearance={action} leading={<IconFilter />} disabled={!schema} onClick={() => show(true)} />
      {value && <ButtonControl label={t('clear') + ' · ' + label} iconOnly appearance={action} leading={<IconTrash />}
        onClick={() => apply()} />}
    </div>
    {query.isError && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="warning" title={problem(query.error)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void query.refetch()} />
    </div>}
    {schema && value && <FilterTags dark={dark} schema={schema} active={[]} favorites={[]} value={value}
      edit={() => show(true)} change={({ filter }) => apply(filter)} />}
    {schema && open && <Filter dark={dark} csrfToken={csrfToken} schema={schema} title={label} deterministic
      value={value} onClose={() => show(false)} onApply={apply} />}
  </section>
}

export function BuilderCalculation(props: FieldParameters) {
  const { dark, type, field, settings, update } = props
  const { b, i18n, problem } = useBuilderLabels(dark)
  const { t } = useInputLabels(i18n.locale === 'en' ? 'en' : 'ru')
  const ordinary = !computed.has(type)
  const formula = objectValue(settings.formula)
  const expression = type === 'expression' || ordinary
  const editable = setting(field, ordinary ? 'formula' : expression ? 'expressionTemplate' : 'calculation')?.editable
  const active = !ordinary || formula.enabled === true
  const catalog = useExpressionCatalog(expression && active && !!editable, 'sql')
  const calculation = objectValue(settings.calculation)
  const current = String(calculation.path ?? '')
  const unavailable = b('calculationUnavailable')
  const template = objectValue(settings.expressionTemplate)
  const tagged = objectValue(formula.expression)
  const source = ordinary ? formulaSource(settings) : typeof template.source === 'string' ? template.source : ''
  const [expanded, expand] = useState<string[]>([])
  const referenced = expression ? Array.from(source.matchAll(/\{([^{}\r\n]+)\}/g), match => match[1].trim()) : []
  const follow = (key: string) => expand(previous => previous.includes(key) ? previous : [...previous, key])
  const { fields, kinds, through, labels, branches, branch, targets, member, memberFor } = calculationPaths({
    ...props, type: expression ? 'expression' : type, expanded: [...expanded, ...referenced],
    onExpand: follow, emptyLabel: unavailable,
  }, current, role => b('calculationPart.' + role), b('indexedMember'))
  const paths = branch ? branches.get(branch) ?? [] : []
  const available = paths.filter(key => key !== branch)
  const countMembers = branch && paths.includes(branch)
  const whole = countMembers && current === branch
  const aggregates = [...aggregateChoices(kinds.get(current))]
  if (countMembers && !whole) aggregates.push('countRecords')
  const aggregate = String(calculation.aggregate ?? 'count')
  const { availableCurrencies, defaultCurrency } = useContext(PreferencesContext)
  const needsCurrency = type === 'currency' && !settings.currency
  const blocked = !active && (
    settings.required === true && !setting(field, 'required')?.editable ||
    settings.defaultValue != null && !setting(field, 'defaultValue')?.editable ||
    needsCurrency && !setting(field, 'currency')?.editable)
  function changeFormula(enabled: boolean, source: string) {
    // Preserve the encoding supplied by the manager when editing imported programs.
    const expression = typeof tagged.version === 'number' ? { ...tagged, source } : source
    const next: Settings = { ...settings, formula: { ...formula, enabled, expression } }
    if (enabled && !active) {
      // Explicit false and null also override inherited factory settings.
      if (settings.required === true) next.required = false
      if (settings.defaultValue != null) next.defaultValue = null
      if (needsCurrency) {
        const choices = currencyChoices(availableCurrencies)
        const code = [objectValue(settings.defaultValue).currency, settings.defaultCurrency, defaultCurrency]
          .find((value): value is string => typeof value === 'string' && choices.includes(value))
        if (code) next.currency = code
        else if (choices.length === 1) next.currency = choices[0]
      }
    }
    update(next)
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
  function bind(path: string, operation = aggregate) {
    const next: Settings = { ...calculation, path }
    if (type === 'rollup') {
      next.aggregate = aggregateChoices(kinds.get(path)).includes(operation) ? operation : 'count'
      // The condition belongs to the collection, independently of the
      // attribute selected on it or a subsequent single-record relation.
      if (next.filter && (!member || memberFor(path)?.object !== member.object)) delete next.filter
    }
    update({ ...settings, calculation: next })
  }
  return <section className="grid gap-3">
    {setting(field, 'materialized')?.editable && !capture && <Toggle dark={dark} label={b('storeResult')}
      checked={settings.materialized === true} change={materialized => update({ ...settings, materialized })} />}
    {editable && ordinary && <Toggle dark={dark} label={b('automaticFormula')} checked={active} disabled={blocked}
      change={enabled => changeFormula(enabled, source)} />}
    {editable && active && <>
      {expression ? <>
        <ExpressionField dark={dark} widthUnits="full" fieldType="formulaEditor" label={b(ordinary ? 'formula' : 'expressionSource')} required
          clearLabel={t('clear')} fxLabel={t('formulaMode')} insertLabel={t('insertFormula')}
          fields={fields} formulas={catalog.formulas(t('formula'), undefined, ordinary || settings.materialized === true)}
          value={source} onValueChange={source => ordinary ? changeFormula(true, source) : setTemplate({ ...template, source })} />
        {!!catalog.error && <Alert tone="error" dark={dark} title={problem(catalog.error)} />}
      </> : <>
        <div className="grid min-w-0 gap-2.5 @min-[26rem]:grid-cols-2">
          <Choice dark={dark} label={b('through')} value={branch && paths.length ? branch : ''} items={[...branches.keys()]} disabled={!branches.size}
            display={key => key === '$here' ? b('sameObject') : targets.get(key)?.label ?? unavailable}
            change={key => {
              let first = branches.get(key)?.[0]
              if (!first) {
                // A deeper branch can lead through an object with no usable
                // field of its own. Reveal children without changing the draft.
                follow(key)
                first = calculationPaths(props, key).branches.get(key)?.[0]
              }
              if (first && (key !== branch || !labels.has(current))) bind(first)
            }} />
          <Choice dark={dark} label={b('availableField')} value={whole ? '' : current} items={available} disabled={!available.length}
            display={key => labels.get(key) ?? unavailable} change={bind} />
        </div>
        {current && !labels.has(current) && <Alert tone="warning" dark={dark} title={unavailable} />}
      </>}
      {type === 'lookup' && <Choice dark={dark} label={b('lookupMode')} items={['sync', 'copy_once', 'copy_on_relation_change']}
        value={mode} display={b} change={mode => update({ ...settings, ...(mode !== 'sync' && { materialized: true }),
          calculation: { ...calculation, mode } })} />}
      {type === 'rollup' && <Choice dark={dark} label={b('aggregate')} items={aggregates} disabled={!labels.has(current)}
        value={labels.has(current) ? aggregate : ''} display={name => b('aggregate.' + (whole && name === 'count' ? 'countRecords' : name))}
        change={operation => operation === 'countRecords' && branch ? bind(branch, 'count') : bind(current, operation)} />}
      {type === 'rollup' && member && Object.hasOwn(declaredMembers(field, 'calculation'), 'filter') &&
        <RollupFilter {...props} member={member} />}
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
