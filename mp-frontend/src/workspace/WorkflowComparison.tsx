import { useState } from 'react'
import { Choice } from './BuilderFields'
import { BindingField, useWorkflowLabels } from './WorkflowFields'
import type { Binding, Step } from './workflow-model'

type Comparison = NonNullable<Step['condition']>
const operators: Comparison['operator'][] = ['eq', 'ne', 'exists', 'contains', 'gt', 'gte', 'lt', 'lte']

// The literal type must be explicit. A text identifier such as 0010 must
// survive a round trip, while a numeric operand is stored as a JSON number.
export function TypedBinding({ dark, label, value, change }: {
  dark: boolean; label: string; value?: Binding; change: (value: Binding) => void
}) {
  const { w } = useWorkflowLabels(dark)
  const literal = !value || 'literal' in value || 'json' in value
  const json = value && 'json' in value ? value.json : undefined
  const kind = json === undefined ? 'text' : /^(true|false)$/.test(json) ? 'boolean' :
    /^-?\d+(\.\d*)?$/.test(json) ? 'decimal' : 'json'
  const [selected, select] = useState<string>()
  return <>
    <BindingField dark={dark} label={label} kind={selected ?? kind} value={value} change={change} />
    {literal && <Choice dark={dark} label={w('typedValue') + ' · ' + label} items={['text', 'decimal', 'boolean', 'json']}
      display={w} value={selected ?? kind} change={key => {
        select(key)
        const text = value && 'literal' in value ? value.literal : json ?? ''
        if (key === 'text') change({ literal: text })
        else if (key === 'boolean') change({ json: text === 'true' ? 'true' : 'false' })
        else change({ json: text })
      }} />}
  </>
}

export function WorkflowComparison({ dark, node, edit }: {
  dark: boolean; node: Step; edit: (patch: Partial<Step>) => void
}) {
  const { w, t } = useWorkflowLabels(dark)
  const [comparison, remember] = useState<Comparison>()
  const [test, keep] = useState<Binding>()
  const [right, saveRight] = useState<Binding>()
  const current = node.condition ?? { operator: 'eq', left: { literal: '' } }
  const compare = (patch: Partial<Comparison>) => edit({ condition: { ...current, ...patch }, test: undefined })
  return <>
    <Choice dark={dark} label={w('compareMode')} items={['compare', 'test']} display={w} value={node.test ? 'test' : 'compare'}
      change={key => {
        if (key === 'test') {
          remember(node.condition)
          edit({ condition: undefined, test: test ?? { expression: '' } })
        } else {
          keep(node.test)
          edit({ test: undefined, condition: comparison ?? current })
        }
      }} />
    {node.test ? <div className="col-span-full!">
      <BindingField dark={dark} label={w('test')} kind="boolean" value={node.test} change={test => edit({ test })} />
    </div> : <>
      <Choice dark={dark} label={t('operator')} items={operators} display={key => key === 'exists' ? w('exists') : t(key)}
        value={current.operator} change={key => {
          const operator = operators.find(op => op === key)!
          if (operator === 'exists') saveRight(current.right)
          compare({ operator, right: operator === 'exists' ? undefined : current.right ?? right })
        }} />
      <TypedBinding dark={dark} label={w('compareLeft')} value={current.left} change={left => compare({ left })} />
      {current.operator !== 'exists' && <TypedBinding dark={dark} label={w('compareRight')} value={current.right}
        change={right => compare({ right })} />}
    </>}
  </>
}
