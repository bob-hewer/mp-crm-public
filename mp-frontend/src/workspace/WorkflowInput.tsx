import { lazy, Suspense, useContext, type Ref } from 'react'
import { Temporal } from 'temporal-polyfill'
import { z } from 'zod'
import { InputControl } from '../ui/ActionControls'
import { CalendarControl } from '../ui/CalendarControl'
import { durationSeconds, temporalIssue } from '../ui/calendar-values'
import { SelectControl } from '../ui/ChoiceControls'
import { CollectionControl } from '../ui/CollectionControl'
import { CrmField, type FieldControl } from '../ui/CrmField'
import { ExpressionField } from '../ui/ExpressionField'
import { Alert } from '../ui/feedback/Feedback'
import { useExpressionCatalog } from './expression-catalog'
import type { FeedbackLabels } from '../ui/feedback/messages'
import { checkInput } from '../ui/feedback/validation'
import { CheckboxControl, TextareaControl } from '../ui/ValueControls'
import { currencyChoices, currencyCodes } from '../ui/currencies'
import { CurrencyControl } from '../ui/CurrencyControl'
import { PhoneControl } from '../ui/PhoneControl'
import { UrlControl } from '../ui/UrlControl'
import { editableDocument } from './RecordDocument'
import { useBoardResources } from './useBoardResources'
import { WorkflowTargets } from './WorkflowTargets'
import { parameterTitle, workflowFeedback } from './workflow-labels'
import { taskBoardFilter, type Parameters } from './workflow-model'
import { useInputLabels } from './input-labels'
import { PreferencesContext } from './preferences'
import { useLabels } from './runtime'

const RichTextControl = lazy(async () => ({ default: (await import('../ui/RichTextControl')).RichTextControl }))
const amount = z.object({ value: z.string(), currency: z.string() })

type Row = Record<string, string>
type Parameter = Parameters[string]
export type WorkflowValue = string | string[] | { rows: Row[] }

export function compatibleInput(before?: Parameter, after?: Parameter) {
  return !!before && !!after && before.kind === after.kind && before.component === after.component &&
    before.target === after.target && !!before.columns === !!after.columns
}

export function projectInput(before: Parameter, after: Parameter, value: WorkflowValue): WorkflowValue | undefined {
  if (!compatibleInput(before, after)) return
  const allowed = (field: Parameter, item: string) => !field.options?.length || field.options.includes(item)
  if (typeof value === 'string') return allowed(after, value) ? value : undefined
  // Explicit [] is distinct from an omitted collection. Never invent it when all items disappeared.
  if (Array.isArray(value)) {
    const items = value.filter(item => allowed(after, item))
    return items.length || !value.length ? items : undefined
  }
  const rows = value.rows.map(row => Object.fromEntries(Object.entries(row).filter(([key, item]) => {
    const column = after.columns?.[key]
    return column && compatibleInput(before.columns?.[key], column) && allowed(column, item)
  }))).filter(row => Object.values(row).some(Boolean))
  return rows.length ? { rows } : undefined
}

function parseItem(kind: string, value: string, timeZone: string, component?: string): unknown {
  if (component === 'duration') return durationSeconds(value, 'seconds')
  if (component === 'currency') {
    let row
    try { row = amount.safeParse(JSON.parse(value)).data } catch { return }
    if (!row?.value || !currencyCodes.includes(row.currency)) return
    const checked = checkInput({ type: 'decimal' }, row.value)
    return checked.status === 'ok' ? { ...row, value: checked.value } : undefined
  }
  if (component && kind === 'text') {
    const type = component === 'string_array' ? 'short_text' : component.replace(/^multi_/, '')
    const checked = checkInput({ type }, value)
    return checked.status === 'ok' ? checked.value : checked.status === 'unresolved' ? value : undefined
  }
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

function invalidItem(field: Parameter, feedback: FeedbackLabels) {
  switch (field.component?.replace(/^multi_/, '') ?? field.kind.replace(/\[\]$/, '')) {
    case 'email': return feedback('invalid_email')
    case 'phone': return feedback('invalid_phone')
    case 'url': return feedback('invalid_url')
    case 'duration': return feedback('duration_range')
    case 'currency': return feedback('invalid_money')
    case 'rich_text': return feedback('invalid_rich_text')
    case 'date': return feedback('invalid_date')
    case 'datetime': return feedback('invalid_datetime')
    case 'integer': return feedback('invalid_integer')
    case 'decimal': return feedback('invalid_decimal')
    case 'boolean': return feedback('invalid_boolean')
    case 'uuid': return feedback('invalid_uuid')
    case 'json': return feedback('invalid_json')
    default: return feedback('invalid_text')
  }
}

export function readWorkflowValue(field: Parameter, draft: WorkflowValue, timeZone: string,
  feedback: FeedbackLabels, w: (key: string) => string,
  bindCell?: (row: Row, key: string, line: string) => void) {
  const { kind } = field
  if (typeof draft === 'string') {
    const value = parseItem(kind, draft, timeZone, field.component)
    return value == null ? { issue: invalidItem(field, feedback) } : { value }
  }
  const issue = countIssue(Array.isArray(draft) ? draft.length : draft.rows.length, feedback)
  if (issue) return { issue }
  const issues: string[] = []
  if (!Array.isArray(draft)) {
    const value: Record<string, unknown>[] = []
    for (const [index, row] of draft.rows.entries()) {
      const result: Record<string, unknown> = {}
      for (const [key, column] of Object.entries(field.columns ?? {})) {
        const input = row[key] ?? ''
        if (!input && !column.required) continue
        const cell = input ? parseItem(column.kind, input, timeZone, column.component) : undefined
        if (cell == null) {
          const reason = input ? invalidItem(column, feedback) : feedback('required')
          const line = feedback('rowMessage', { row: index + 1, message: parameterTitle(key, column, w) + ' · ' + reason })
          issues.push(line)
          bindCell?.(row, key, line)
        } else result[key] = cell
      }
      value.push(result)
    }
    return issues.length ? { issue: issues.join('\n') } : { value }
  }
  const value = draft.map((item, index) => {
    const parsed = parseItem(kind.slice(0, -2), item, timeZone, field.component)
    if (parsed == null) issues.push(feedback('rowMessage', { row: index + 1, message: invalidItem(field, feedback) }))
    return parsed
  })
  return issues.length ? { issue: issues.join('\n') } : { value }
}

type Props = {
  dark: boolean; csrfToken: string; label: string; field: Parameter; required?: boolean; issue?: string; disabled: boolean
  rejected?: { error: unknown; name: string }
  literalControl?: FieldControl
  taskTypeBoard?: string | null
  bookingBoard?: string | null
  value: WorkflowValue; change: (value: WorkflowValue) => void
}

export function LaunchFormula({ dark, label, scope, value, disabled, change, issue }: {
  dark: boolean; label: string; scope: string; value: string; disabled: boolean; issue?: string
  change: (active: boolean, source?: string) => void
}) {
  const { t } = useInputLabels()
  const { i18n, problem } = useLabels(dark)
  const catalog = useExpressionCatalog(true, 'go')
  const keys = ['context.actor']
  if (scope === 'record') keys.push('context.id', 'context.version')
  if (scope === 'selection') keys.push('context.ids')
  return <div className="grid gap-1">
    <ExpressionField dark={dark} disabled={disabled} label={label} fieldType="dynamicFilter" widthUnits="full"
      fields={keys.map(key => ({ key, label: i18n._('workflows.' + key), kind: 'field', palette: 'sky' }))}
      formulas={catalog.formulas(t('formula'))} clearLabel={t('clear')} fxLabel={t('formulaMode')} insertLabel={t('insertFormula')}
      filter={{ fx: true, emptyLabel: t('empty'), onFxChange: () => change(false) }}
      value={value} onValueChange={source => change(true, source)} />
    {(issue || catalog.error) && <Alert tone="error" dark={dark} title={issue || problem(catalog.error)} />}
  </div>
}

export function WorkflowInput({ field, csrfToken, value, change, taskTypeBoard, bookingBoard, literalControl, rejected, ...props }: Props) {
  const { kind } = field
  const board = useBoardResources(bookingBoard ?? undefined, csrfToken)
  const { t, i18n } = useLabels(props.dark)
  const { locale, t: calendar, feedback } = useInputLabels()
  const { timeZone, defaultCountry, availableCountries, availableCurrencies, defaultCurrency } = useContext(PreferencesContext)
  const collection = kind.endsWith('[]')
  const item = collection ? kind.slice(0, -2) : kind
  function entry(control: FieldControl, value: string, update: (next: string) => void, column: Parameter, ref?: Ref<HTMLInputElement>) {
    const item = column.kind.replace(/\[\]$/, '')
    if (item === 'uuid' && column.target) {
      const bookPerson = bookingBoard !== undefined && column.target === 'PlanningResource'
      const filter = column.target === 'TaskType' ? taskBoardFilter(taskTypeBoard)
        : column.target === 'TaskStage' && taskTypeBoard ? { field: 'board', op: 'has', value: taskTypeBoard }
        : bookPerson ? { field: 'kind', op: 'eq', value: 'person' } : undefined
      return <WorkflowTargets control={control} object={column.target} filter={filter} candidateIds={bookPerson ? board.ids : undefined}
        dark={props.dark} csrfToken={csrfToken} value={value || undefined} multiple={false} disabled={props.disabled}
        change={ids => update(ids[0] ?? '')} />
    }
    if (item === 'text' && column.options?.length) return <SelectControl {...control} items={column.options}
      value={value || null} emptyLabel={t('empty')} placeholder={i18n._('flow.choose')} onValueChange={value => update(value ?? '')} />
    if (item === 'boolean') return <SelectControl {...control} items={['true', 'false']}
      itemLabels={{ true: i18n._('flow.yes'), false: i18n._('flow.no') }} value={value || null}
      emptyLabel={t('empty')} placeholder={i18n._('flow.choose')} onValueChange={value => update(value ?? '')} />
    const input = { ...control, value, onValueChange: update }
    const component = column.component?.replace(/^multi_/, '')
    if (component === 'phone') return <PhoneControl {...input} locale={locale} defaultCountry={defaultCountry} availableCountries={availableCountries}
      clearLabel={calendar('clear')} countryLabel={calendar('country')} />
    if (component === 'url') return <UrlControl {...input} clearLabel={calendar('clear')} />
    if (component === 'email') return <InputControl {...input} ref={ref} inputMode="email" />
    if (component === 'long_text') return <TextareaControl {...input} />
    if (component === 'duration') return <CalendarControl {...input} kind="duration" durationPrecision="seconds" locale={locale} t={calendar} />
    if (component === 'currency') {
      const current = value ? amount.parse(JSON.parse(value)) : { value: '', currency: defaultCurrency ?? '' }
      return <CurrencyControl {...control} locale={locale} unitLabel={calendar('unit')} emptyLabel={calendar('empty')}
        value={{ amount: current.value, unit: current.currency }} units={currencyChoices(availableCurrencies)}
        onValueChange={({ amount, unit }) => {
          // A unit may be chosen first. Clearing an amount also clears the optional parameter.
          if (!amount && current.value) update('')
          else update(JSON.stringify({ value: amount, currency: unit }))
        }} />
    }
    if (component === 'rich_text') {
      const document: unknown = value && JSON.parse(value)
      return <Suspense fallback={<span>{t('loading')}</span>}><RichTextControl {...control} t={calendar}
        value={editableDocument(document) ? document : { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph' }] } }}
        onValueChange={document => update(JSON.stringify(document))} /></Suspense>
    }
    if (item === 'date' || item === 'datetime') return <CalendarControl {...input} kind={item} locale={locale} t={calendar} />
    if (item === 'json') return <TextareaControl {...input} />
    return <InputControl {...input} ref={ref} inputMode={item === 'integer' ? 'numeric' : item === 'decimal' ? 'decimal' : 'text'} />
  }
  if (!collection && literalControl) return entry(literalControl, typeof value === 'string' ? value : '', change, field)
  if (!collection) return <CrmField {...props} widthUnits="full" standalone fieldType={field.component ?? kind}
    description={item === 'json' && !field.component ? i18n._('flow.json') : undefined}>
    {control => entry(control, typeof value === 'string' ? value : '', change, field)}
  </CrmField>

  // An absent optional parameter binds null. Sending [] is a separate choice
  // for both required and optional collections.
  const rows = Array.isArray(value) ? value : []
  const records = typeof value === 'object' && !Array.isArray(value) ? value.rows : []
  const empty = Array.isArray(value) && !rows.length
  const columns = Object.entries(field.columns ?? {})
  // Bind to the submitted row objects, never to the visual slot. Changes
  // replace row objects, and deleting a row cannot transfer its explanation.
  const cells = new Map<Row, Map<string, string>>()
  function bind(row: Row, key: string, line: string) {
    const reasons = cells.get(row) ?? new Map<string, string>()
    const previous = reasons.get(key)
    reasons.set(key, previous ? previous + '\n' + line : line)
    cells.set(row, reasons)
  }
  let collectionIssue = props.issue
  if (records.length && columns.length) {
    const w = (key: string) => i18n._('workflows.' + key)
    if (rejected?.error && props.issue) {
      const issues = workflowFeedback(rejected.error, { [rejected.name]: field }, feedback, w, (_, index, key, line) => {
        if (!records[index]) return false
        bind(records[index], key, line)
        return true
      })
      if (cells.size) collectionIssue = issues[rejected.name]
    } else if (props.issue !== undefined) {
      // Recheck siblings after correction, including a pending, partially filled row.
      readWorkflowValue(field, value, timeZone, feedback, w, bind)
      if (cells.size) collectionIssue = undefined
    }
  }
  const collectionControl = (control: FieldControl) => columns.length ?
    <CollectionControl<Row> {...control} blank={{}} initial={records}
      filled={row => Object.values(row).some(Boolean)} checkCount={count => countIssue(count, feedback)}
      addLabel={i18n._('workflows.add') + ' · ' + props.label} removeLabel={i18n._('workflows.remove')}
      onValuesChange={rows => change(rows.length ? { rows } : '')}>
      {row => <div className="grid min-w-0 flex-1 grid-cols-2 gap-1">
        {columns.map(([key, column]) => <CrmField key={key} dark={props.dark} standalone issue={cells.get(row.value)?.get(key)}
          label={parameterTitle(key, column, key => i18n._('workflows.' + key))}
          widthUnits="full" required={column.required} disabled={control.disabled} fieldType={column.kind}>
          {cell => entry(cell, row.value[key] ?? '', next => row.onValueChange({ ...row.value, [key]: next }), column)}
        </CrmField>)}
      </div>}
    </CollectionControl> :
    <CollectionControl<string> {...control} blank="" initial={rows} filled={item => !!item}
      addLabel={i18n._('workflows.add') + ' · ' + props.label} removeLabel={i18n._('workflows.remove')}
      checkCount={count => countIssue(count, feedback)}
      prepareItem={(raw, index) => parseItem(item, raw, timeZone, field.component) == null
        ? { issue: feedback('rowMessage', { row: index + 1, message: invalidItem(field, feedback) }) } : { value: raw }}
      onValuesChange={values => change(values.length ? values : '')}>
      {row => entry({ ...control, label: row.label }, row.value, row.onValueChange, field, row.ref)}
    </CollectionControl>
  return <div className="grid min-w-0 flex-1 gap-1">
    {/* CollectionControl commits a pending item through its own field session.
        In the step editor the expression field already provides the label. */}
    <CrmField {...props} issue={collectionIssue} widthUnits="full" disabled={props.disabled || empty} fieldType={kind}
      hideLabel={!!literalControl} description={literalControl ? undefined : i18n._('flow.array')}>
      {collectionControl}
    </CrmField>
    {!records.length && !rows.length && <CrmField standalone hideLabel widthUnits="full" dark={props.dark} fieldType="boolean"
      disabled={props.disabled} label={i18n._('workflows.sendEmpty') + ' · ' + props.label}>
      {control => <CheckboxControl {...control} checked={empty} onCheckedChange={next => change(next ? [] : '')}
        appearance={{ ...control.appearance, variant: 'none' }} />}
    </CrmField>}
  </div>
}
