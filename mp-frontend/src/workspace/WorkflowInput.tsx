import { useContext, type Ref } from 'react'
import { Temporal } from 'temporal-polyfill'
import { z } from 'zod'
import { InputControl } from '../ui/ActionControls'
import { CalendarControl } from '../ui/CalendarControl'
import { temporalIssue } from '../ui/calendar-values'
import { SelectControl } from '../ui/ChoiceControls'
import { CollectionControl } from '../ui/CollectionControl'
import { CrmField, type FieldControl } from '../ui/CrmField'
import type { FeedbackLabels } from '../ui/feedback/messages'
import { checkInput } from '../ui/feedback/validation'
import { CheckboxControl, TextareaControl } from '../ui/ValueControls'
import { useInputLabels } from './input-labels'
import { PreferencesContext } from './preferences'
import { useLabels } from './runtime'

export type WorkflowValue = string | string[]

function parseItem(kind: string, value: string, timeZone: string): unknown {
  if (kind === 'boolean') return value === 'true' ? true : value === 'false' ? false : undefined
  if (kind === 'integer' || kind === 'decimal') {
    const checked = checkInput({ type: kind }, value)
    return checked.status === 'ok' ? checked.value : undefined
  }
  if (kind === 'date' || kind === 'datetime') {
    if (!value || temporalIssue(kind, value)) return
    if (kind === 'date') return value
    const local = Temporal.PlainDateTime.from(value)
    const instant = local.toZonedDateTime(timeZone)
    if (!local.equals(instant.toPlainDateTime())) return
    return new Date(instant.epochMilliseconds).toISOString()
  }
  if (kind === 'uuid') return z.guid().safeParse(value).data
  if (kind === 'text') return value
  if (kind === 'json') {
    try { return z.json().safeParse(JSON.parse(value)).data } catch { return }
  }
}

function countIssue(count: number, feedback: FeedbackLabels) {
  if (count > 200) return feedback('max_items', { maxItems: 200 })
}

export function readWorkflowValue(kind: string, draft: WorkflowValue, timeZone: string, feedback: FeedbackLabels) {
  if (!Array.isArray(draft)) {
    const value = parseItem(kind, draft, timeZone)
    return value == null ? { issue: feedback('invalid_value') } : { value }
  }
  const issue = countIssue(draft.length, feedback)
  if (issue) return { issue }
  const value = draft.map(item => parseItem(kind.slice(0, -2), item, timeZone))
  const index = value.findIndex(item => item == null)
  if (index >= 0) return { issue: feedback('rowMessage', { row: index + 1, message: feedback('invalid_value') }) }
  return { value }
}

type Props = {
  dark: boolean; label: string; kind: string; required?: boolean; issue?: string; disabled: boolean
  value: WorkflowValue; change: (value: WorkflowValue) => void
}

export function WorkflowInput({ kind, value, change, ...props }: Props) {
  const { t, i18n } = useLabels(props.dark)
  const { locale, t: calendar, feedback } = useInputLabels()
  const { timeZone } = useContext(PreferencesContext)
  const collection = kind.endsWith('[]')
  const item = collection ? kind.slice(0, -2) : kind
  function entry(control: FieldControl, value: string, update: (next: string) => void, ref?: Ref<HTMLInputElement>) {
    if (item === 'boolean') return <SelectControl {...control} items={['true', 'false']}
      itemLabels={{ true: i18n._('flow.yes'), false: i18n._('flow.no') }} value={value || null}
      emptyLabel={t('empty')} placeholder={i18n._('flow.choose')} onValueChange={value => update(value ?? '')} />
    const input = { ...control, value, onValueChange: update }
    if (item === 'date' || item === 'datetime') return <CalendarControl {...input} kind={item} locale={locale} t={calendar} />
    if (item === 'json') return <TextareaControl {...input} />
    return <InputControl {...input} ref={ref} inputMode={item === 'integer' ? 'numeric' : item === 'decimal' ? 'decimal' : 'text'} />
  }
  if (!collection) return <CrmField {...props} widthUnits="full" standalone fieldType={kind}
    description={item === 'json' ? i18n._('flow.json') : undefined}>
    {control => entry(control, typeof value === 'string' ? value : '', change)}
  </CrmField>

  // An absent optional parameter binds null. Sending [] is a separate choice
  // for both required and optional collections.
  const rows = Array.isArray(value) ? value : []
  const empty = Array.isArray(value) && !rows.length
  return <div className="grid gap-1">
    <CrmField {...props} widthUnits="full" disabled={props.disabled || empty} fieldType={kind}
      description={i18n._('flow.array')}>
      {control => <CollectionControl<string> {...control} blank="" initial={rows} filled={item => !!item}
        addLabel={i18n._('workflows.add') + ' · ' + props.label} removeLabel={i18n._('workflows.remove')}
        checkCount={count => countIssue(count, feedback)}
        prepareItem={(raw, index) => parseItem(item, raw, timeZone) == null
          ? { issue: feedback('rowMessage', { row: index + 1, message: feedback('invalid_value') }) } : { value: raw }}
        onValuesChange={values => change(values.length ? values : '')}>
        {row => entry({ ...control, label: row.label }, row.value, row.onValueChange, row.ref)}
      </CollectionControl>}
    </CrmField>
    {!rows.length && <CrmField standalone hideLabel widthUnits="full" dark={props.dark} fieldType="boolean"
      disabled={props.disabled} label={i18n._('workflows.sendEmpty') + ' · ' + props.label}>
      {control => <CheckboxControl {...control} checked={empty} onCheckedChange={next => change(next ? [] : '')}
        appearance={{ ...control.appearance, variant: 'none' }} />}
    </CrmField>}
  </div>
}
