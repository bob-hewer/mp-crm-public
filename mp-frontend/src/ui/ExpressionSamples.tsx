import { useState } from 'react'
import { ExpressionField } from './ExpressionField'
import type { ExpressionItem } from './expression'
import type { FieldLabels } from './field-samples'
import type { Tone } from './order-theme'

function catalog(t: FieldLabels) {
  function field(key: string, label: string): ExpressionItem {
    return { kind: 'field', key, label, palette: 'sky' }
  }
  function group(key: string, label: string, items: ExpressionItem[]): ExpressionItem {
    return { kind: 'group', key, label, items }
  }
  function category(key: string, label: string, palette: Tone['palette'], names: string[], arity: number) {
    return group(key, label, names.map(key => ({ key, label: key, kind: 'function', palette, arity })))
  }
  return {
    fields: [
      field('price', t('currency')), field('discount', t('discount')), field('qty', t('integer')),
      field('name', t('short_text')), field('status', t('enum')),
      group('owner', t('relation'), [
        field('owner.name', t('fullName')), field('owner.email', t('email')),
        group('owner.company', t('company'), [
          field('owner.company.name', t('companyName')), field('owner.company.phone', t('phone')),
        ]),
      ]),
    ],
    formulas: group('formula', t('formula'), [
      category('aggregates', t('aggregates'), 'violet', ['SUM', 'AVG', 'MIN', 'MAX'], 2),
      group('math', t('math'), [
        { kind: 'function', key: 'ABS', label: 'ABS', palette: 'emerald', arity: 1 },
        { kind: 'function', key: 'ROUND', label: 'ROUND', palette: 'emerald', arity: 2 },
      ]),
      category('counting', t('counting'), 'orange', ['COUNT', 'COUNT_DISTINCT', 'COUNTBLANK'], 1),
    ]),
    fxLabel: t('formulaMode'),
  }
}

const examples = {
  formulaEditor: 'SUM({price},{discount})',
  dynamicFilter: '{owner.name}',
  wrappedExpression: 'ROUND({price}, 2) + SUM({qty},{discount})',
}

function Sample({ name, t, dark, disabled, showTypes }: {
  name: keyof typeof examples
  t: FieldLabels
  dark: boolean
  disabled: boolean
  showTypes: boolean
}) {
  const filter = name === 'dynamicFilter'
  const [fx, setFx] = useState(!filter)
  const [expression, setExpression] = useState(filter ? '' : examples[name])
  const [substitution, setSubstitution] = useState(examples.dynamicFilter)
  return (
    <ExpressionField fieldType={name} label={showTypes ? name : t(name)} dark={dark} disabled={disabled}
      {...catalog(t)} filter={filter ? { fx, onFxChange: setFx, emptyLabel: t('empty') } : undefined}
      clearLabel={t('clear')} insertLabel={t(fx ? 'insertFormula' : 'insertField')}
      value={fx ? expression : substitution} onValueChange={fx ? setExpression : setSubstitution} />
  )
}

export function ExpressionSamples(props: { t: FieldLabels; dark: boolean; disabled: boolean; showTypes: boolean }) {
  return (Object.keys(examples) as (keyof typeof examples)[]).map(name => (
    <Sample key={name} name={name} {...props} />
  ))
}
