import { PopoverContent } from '../../components/ui/popover'
import { Field } from '@base-ui/react/field'
import { Popover } from '@base-ui/react/popover'
import { IconCalendarEvent, IconPlus, IconRepeat, IconX } from '@tabler/icons-react'
import { useContext, useState } from 'react'
import { ButtonControl, InputControl, ToggleControl } from '../ActionControls'
import { CalendarControl } from '../CalendarControl'
import { SelectControl } from '../ChoiceControls'
import { CrmField } from '../CrmField'
import { FieldControlHelp } from '../FieldActions'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { CheckboxControl } from '../ValueControls'
import { calendarFormats, rangeSeparator } from '../calendar-values'
import { defaultAppearance, type ControlAppearance } from '../control-appearance'
import { ControlPortalContext } from '../control-portal'
import { FieldSet } from '../field-presentation'
import { cardMetrics } from './card-layout'
import { useScheduleLabels } from './card-schedule-messages'
import {
  changeDates, changeDuration, editSchedule, readSchedule, reminderIssue, reminderPresets, repeats, scheduleIssues, units,
  minutesBefore, offsetUnits, taskReminder, withInitialReminder, type TaskReminder, type Reminder, type ScheduleDraft, type ScheduleValue,
} from './schedule'

export { emptySchedule, type ScheduleValue } from './schedule'

export type ScheduleProps = {
  value: ScheduleValue
  onChange: (value: ScheduleValue) => void
  /** A saved card compares the submitted edit against its original projection. */
  bindEdit?: boolean
  locale: InterfaceLocale
  dark: boolean
  compact?: boolean
  triggerSize?: ControlAppearance['size']
  columnWidth?: number
  disabled?: boolean
  summary?: string
  available?: {
    recurrence?: { units: string[]; weekdays: string[]; every: boolean; nth: boolean; until: boolean; afterCompletion: boolean }
    reminder?: boolean
    multipleReminders?: boolean
    milestone?: boolean
    interval: boolean; deadline: boolean; allDay?: boolean; start?: boolean; end?: boolean; duration?: boolean }
}

type Labels = ReturnType<typeof useScheduleLabels>
type Label = Parameters<Labels>[0]
type EditorProps = {
  draft: ScheduleDraft
  issues: ReturnType<typeof scheduleIssues>
  update: (next: ScheduleDraft) => void
  locale: InterfaceLocale
  t: Labels
  appearance: ControlAppearance
  attempted: boolean
  available?: ScheduleProps['available']
}

export function scheduleSummary(value: ScheduleValue, locale: InterfaceLocale) {
  const [first, last] = value.range.split(rangeSeparator)
  const { display } = calendarFormats[locale]
  if (value.endpoints) {
    const { start, end } = value.endpoints
    if (start || end) return [start, end].flatMap(date => date ? [display(date)] : []).join(rangeSeparator)
  }
  if (!first) return value.deadline ? display(value.deadline) : undefined
  const span = display(first === last ? first : value.range)
  return value.allDay ? span : span + ', ' + value.from + '–' + value.to
}

// Calendar masks edit minutes. Keep the original sub-minute precision when
// the minute is reapplied or only the date changes.
function withPrecision(previous: string, value: string, size: number) {
  return value.length === size && value.slice(-5) === previous.slice(size - 5, size) ? value + previous.slice(size) : value
}

function ScheduleDates({ draft, update, issues, t, locale, appearance, attempted, available }: EditorProps) {
  const issue = (key?: Label) => key && attempted ? t(key) : undefined
  const { dark } = appearance
  const calendar = { t, locale, clearLabel: t('clear') }
  function setMilestone(milestone: boolean) {
    const day = draft.range.split(rangeSeparator)[0]
    const start = draft.endpoints?.start ?? (day && (draft.allDay ? day : day + ' ' + draft.from))
    update({ ...draft, duration: '', range: '', endpoints: milestone ? { start, milestone } : { start, milestone, end: '' } })
  }
  const setDuration = (text: string) => update(changeDuration(draft, text))
  return (
    <>
      {draft.endpoints ? (['start', 'end'] as const).map(key => {
        const value = draft.endpoints?.[key]
        if (value === undefined) return null
        const kind = draft.allDay ? 'date' : 'datetime'
        return <div key={key} className="col-span-4 @min-[26rem]:col-span-2">
          <CrmField standalone dark={dark} widthUnits="full" fieldType={kind} disabled={!available?.[key] && !available?.milestone}
            label={t(key === 'start' ? 'calendarFrom' : 'calendarTo')} issue={issue(issues.dates)}>
            {control => <CalendarControl {...control} {...calendar} kind={kind} value={value.slice(0, 16)}
              onValueChange={date => update({ ...draft, endpoints: { ...draft.endpoints, [key]: withPrecision(value, date, 16) } })} />}
          </CrmField>
        </div>
      }) : <div className={available && !available.allDay ? 'col-span-4' : 'col-span-4 @min-[26rem]:col-span-3'}>
        <CrmField standalone dark={dark} widthUnits="full" fieldType="dateRange" label={t('scheduleDate')} issue={issue(issues.dates)}>
          {control => <CalendarControl {...control} {...calendar} kind="dateRange" singleDay value={draft.range}
            onValueChange={range => update(changeDates(draft, { range }))} />}
        </CrmField>
      </div>}
      {(!available || available.allDay) && <div className="col-span-4 w-fit @min-[26rem]:col-span-1">
        <CheckboxControl appearance={{ ...appearance, variant: 'none' }} label={t('allDay')} checked={draft.allDay}
          onCheckedChange={allDay => update(changeDates(draft, { allDay }))} />
      </div>}
      {available?.milestone && <div className="col-span-4 w-fit">
        <CheckboxControl appearance={{ ...appearance, variant: 'none' }} label={t('milestone')} checked={!!draft.endpoints?.milestone}
          onCheckedChange={setMilestone} />
      </div>}
      {!draft.allDay && !draft.endpoints && <>
        <div className="col-span-2">
          <CrmField standalone dark={dark} widthUnits="full" fieldType="time" label={t('from')} issue={issue(issues.time)}>
            {control => <CalendarControl {...control} {...calendar} kind="time" value={draft.from.slice(0, 5)}
              onValueChange={from => update(changeDates(draft, { from: withPrecision(draft.from, from, 5) }))} />}
          </CrmField>
        </div>
        <div className="col-span-2">
          <CrmField standalone dark={dark} widthUnits="full" fieldType="time" label={t('to')} issue={issue(issues.time)}>
            {control => <CalendarControl {...control} {...calendar} kind="time" value={draft.to.slice(0, 5)}
              onValueChange={to => {
                // Reapplying an unchanged minute must preserve seconds from the duration control.
                if (to !== draft.to.slice(0, 5)) update(changeDates(draft, { to }))
              }} />}
          </CrmField>
        </div>
      </>}
      {(!draft.endpoints || available?.duration && !draft.endpoints.milestone) && <div className="col-span-4 @min-[22rem]:col-span-2">
        {draft.allDay ? (
          <CrmField standalone dark={dark} widthUnits="full" fieldType="integer" label={t('lengthDays')} issue={issue(issues.duration)}>
            {control => <InputControl {...control} inputMode="numeric" className="tabular-nums" value={draft.duration}
              clear={{ label: t('clear'), onClear: () => setDuration('') }} onValueChange={setDuration} />}
          </CrmField>
        ) : (
          <CrmField standalone dark={dark} widthUnits="full" fieldType="duration" label={t('duration')}
            description={t('taskDurationHelp')} issue={issue(issues.duration)}>
            {control => <CalendarControl {...control} {...calendar} kind="duration" durationPrecision="seconds"
              value={draft.duration} onValueChange={setDuration} />}
          </CrmField>
        )}
      </div>}
    </>
  )
}

function Choice<K extends Label>({ t, label, options, value, change, appearance, repeat = false }: {
  t: Labels
  label: Label
  options: readonly K[]
  value: K
  change: (value: K) => void
  appearance: ControlAppearance
  repeat?: boolean
}) {
  const labels = Object.fromEntries(options.map(key => [key, t(key === 'deadline' ? 'beforeDeadline' : key)]))
  return (
    <SelectControl items={options} label={t(label)} emptyLabel={t('empty')} itemLabels={labels}
      appearance={repeat ? { ...appearance, variant: 'ghost' } : appearance} value={value}
      triggerClassName={repeat ? 'w-fit! max-w-full' : undefined}
      renderValue={repeat ? key => <><IconRepeat aria-hidden className="me-1.5 size-icon-sm shrink-0" />
        <span className="truncate">{labels[key]}</span></> : undefined}
      onValueChange={key => {
        const selected = options.find(item => item === key)
        if (selected) change(selected)
      }} />
  )
}

const periods = { day: 'daily', week: 'weekly', month: 'monthly', year: 'yearly' } as const
const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']

function TaskTimers({ draft, update, issues, locale, t, appearance, attempted, available }: EditorProps) {
  const { dark } = appearance
  const rule = draft.recurrence
  const config = available?.recurrence
  const patch = (changes: Partial<NonNullable<typeof rule>>) => {
    if (rule) update({ ...draft, recurrence: { ...rule, ...changes } })
  }
  const issue = (key?: Label) => attempted && key ? t(key) : undefined
  const monthly = rule?.unit === 'month'
  const items = Object.keys(periods).filter(key => config?.units.includes(key))
  const labels = Object.fromEntries(Object.entries(periods).map(([key, label]) => [key, t(label)]))
  const input = (label: Label, value: string, change: (next: string) => void, error?: Label, hint?: Label) => {
    const text = label === 'repeatZone'
    return <div className="col-span-4 @min-[22rem]:col-span-2">
      <CrmField standalone dark={dark} widthUnits="full" fieldType={text ? 'short_text' : 'integer'}
        label={t(label)} description={hint && t(hint)} issue={issue(error)}>
        {control => <InputControl {...control} value={value} inputMode={text || label === 'repeatNth' ? 'text' : 'numeric'}
          clear={{ label: t('clear'), onClear: () => change('') }} onValueChange={change} />}
      </CrmField>
    </div>
  }
  return <>
    {config && rule && <>
      <div className="col-span-4 @min-[22rem]:col-span-2">
        <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={t('repeat')}
          issue={issue(rule.unit ? issues.timerDate : undefined)}>
          {control => <SelectControl appearance={control.appearance} label={t('repeat')} items={['none', ...items]}
            value={rule.unit || 'none'} emptyLabel={t('empty')} itemLabels={{ ...labels, none: t('none') }}
            onValueChange={unit => {
              if (unit && unit !== rule.unit) patch({ unit: unit === 'none' ? '' : unit, weekdays: [], nth: '' })
            }} />}
        </CrmField>
      </div>
      {rule.unit && <>
        {config.every && input('interval', rule.every, every => patch({ every }), issues.every)}
        {input('repeatZone', rule.zone, zone => patch({ zone }), issues.zone)}
        {config.until && <div className="col-span-4 @min-[22rem]:col-span-2">
          <CrmField standalone dark={dark} widthUnits="full" fieldType="date" label={t('until')} issue={issue(issues.seriesEnd)}>
            {control => <CalendarControl {...control} kind="date" locale={locale} t={t} value={rule.until}
              clearLabel={t('clear')} onValueChange={until => patch({ until })} />}
          </CrmField>
        </div>}
        {(rule.unit === 'week' || monthly && config.nth) && config.weekdays.length > 0 && <>
          {monthly && input('repeatNth', rule.nth, nth => patch({ nth }), issues.nth, 'invalidNth')}
          <div role="group" aria-label={t('weekDaysLabel')} className="col-span-4 flex flex-wrap gap-1">
            {weekdays.map((key, i) => {
              if (!config.weekdays.includes(key)) return null
              const day = new Date(2024, 0, i + 1)
              return <ToggleControl key={key} appearance={{ ...appearance, variant: 'soft' }}
                label={day.toLocaleDateString(locale, { weekday: 'short' })}
                aria-label={day.toLocaleDateString(locale, { weekday: 'long' })} pressed={rule.weekdays.includes(key)}
                onPressedChange={selected => patch({ weekdays: selected ? monthly ? [key] : [...rule.weekdays, key]
                  : rule.weekdays.filter(item => item !== key) })} />
            })}
          </div>
        </>}
        {config.afterCompletion && <div className="col-span-4">
          <CheckboxControl appearance={{ ...appearance, variant: 'none' }} label={t('afterCompletion')}
            checked={rule.afterCompletion} onCheckedChange={afterCompletion => patch({ afterCompletion })} />
        </div>}
      </>}
    </>}
  </>
}

function TaskReminders({ draft, update, issues, t, locale, appearance, attempted, available }: EditorProps) {
  const rows = draft.taskReminders ?? []
  const { dark } = appearance
  const modes = available?.multipleReminders ? ['0', 'start', 'onDay', 'at'] as const : ['0', 'start'] as const
  const setRows = (taskReminders: TaskReminder[]) => update({ ...draft, taskReminders })
  function add() {
    const used = new Set(rows.flatMap(row => 'kind' in row ? [] : [minutesBefore(row)]))
    let offset = [0, 15, 60, 1440, 10080].find(value => !used.has(value)) ?? 5
    while (used.has(offset)) offset += 5
    const id = Math.max(0, ...rows.map(row => row.id)) + 1
    setRows([...rows, taskReminder(offset, id)])
  }
  return <section className="col-span-4 grid min-w-0 gap-2" aria-label={t('reminders')}>
    {rows.map(row => {
      const replace = (next: TaskReminder) => setRows(rows.map(item => item === row ? next : item))
      const mode = 'kind' in row ? row.kind : row.amount === '0' ? '0' : 'start'
      const error = issues.reminder?.id === row.id ? issues.reminder.issue : !('kind' in row) && issues.timerDate
      const issue = attempted && error ? t(error) : undefined
      return <div key={row.id} className="flex min-w-0 items-end gap-1">
        <div className="grid min-w-0 flex-1 grid-cols-2 items-end gap-2 @min-[24rem]:grid-cols-4">
          <div className={mode === '0' ? 'col-span-full' : 'col-span-2'}>
            <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={t('reminder')}
              issue={mode === '0' ? issue : undefined}>
              {control => <Choice label="reminder" options={modes} t={t} appearance={control.appearance} value={mode}
                change={kind => {
                  if (kind === mode) return
                  replace(kind === 'at' || kind === 'onDay' ? { id: row.id, kind, date: '' } :
                    taskReminder(kind === '0' ? 0 : 15, row.id))
                }} />}
            </CrmField>
          </div>
          {'kind' in row ? <div className="col-span-2">
            <CrmField standalone dark={dark} widthUnits="full" fieldType={row.kind === 'at' ? 'datetime' : 'date'}
              label={t('scheduleDate')} issue={issue}>
              {control => <CalendarControl {...control} t={t} locale={locale} kind={row.kind === 'at' ? 'datetime' : 'date'}
                clearLabel={t('clear')} value={row.date} onValueChange={date => replace({ id: row.id, kind: row.kind, date })} />}
            </CrmField>
          </div> : mode === 'start' && <>
            <CrmField standalone dark={dark} widthUnits="full" fieldType="integer" label={t('offset')} issue={issue}>
              {control => <InputControl {...control} inputMode="numeric" className="tabular-nums" value={row.amount}
                onValueChange={amount => replace({ ...row, amount })} />}
            </CrmField>
            <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={t('offsetUnit')}>
              {control => <Choice label="offsetUnit" options={offsetUnits} t={t} appearance={control.appearance}
                value={row.unit} change={unit => replace({ ...row, unit })} />}
            </CrmField>
          </>}
        </div>
        <ButtonControl iconOnly label={t('removeReminder')} leading={<IconX />}
          appearance={{ ...appearance, variant: 'ghost', tone: 'content', size: 'sm' }}
          onClick={() => setRows(rows.filter(item => item !== row))} />
      </div>
    })}
    {(available?.multipleReminders || !rows.length) && <ButtonControl label={t('addReminder')} leading={<IconPlus />}
      className="justify-self-start" appearance={{ ...appearance, variant: 'ghost', tone: 'content', size: 'sm' }} onClick={add} />}
  </section>
}

function RepeatOptions({ draft, update, issues, locale, t, appearance, attempted }: EditorProps) {
  const { repeat } = draft
  const { dark } = appearance
  const patch = (change: Partial<typeof repeat>) => update({ ...draft, repeat: { ...repeat, ...change } })
  const { repeatInterval, until } = issues
  return (
    <>
      <Field.Root invalid={attempted && !!issues.repeatDate} className="col-span-4 flex min-w-0 items-center gap-1 @min-[22rem]:col-span-2">
        <Choice label="repeat" options={repeats} appearance={appearance} t={t} repeat
          value={repeat.preset} change={preset => patch({ preset })} />
        {attempted && issues.repeatDate && <FieldControlHelp issue={t(issues.repeatDate)} />}
      </Field.Root>
      {repeat.preset === 'custom' && <>
        <div className="col-span-2">
          <CrmField standalone dark={dark} widthUnits="full" fieldType="integer" label={t('interval')}
            issue={attempted && repeatInterval ? t(repeatInterval) : undefined}>
            {control => <InputControl {...control} value={repeat.interval} inputMode="numeric" className="tabular-nums"
              clear={{ label: t('clear'), onClear: () => patch({ interval: '' }) }} onValueChange={interval => patch({ interval })} />}
          </CrmField>
        </div>
        <div className="col-span-2">
          <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={t('unit')}>
            {control => <Choice label="unit" options={units} appearance={control.appearance} t={t} value={repeat.unit}
              change={unit => patch({ unit })} />}
          </CrmField>
        </div>
        {repeat.unit === 'week' && (
          <div role="group" aria-label={t('weekDaysLabel')} className="col-span-4 flex flex-wrap gap-1">
            {Array.from({ length: 7 }, (_, index) => {
              const day = new Date(2024, 0, index + 1)
              const pressed = repeat.weekdays.includes(index)
              return <ToggleControl key={index} appearance={{ ...appearance, variant: 'soft' }}
                label={day.toLocaleDateString(locale, { weekday: 'short' })}
                aria-label={day.toLocaleDateString(locale, { weekday: 'long' })} pressed={pressed}
                onPressedChange={selected => patch({ weekdays: selected
                  ? [...repeat.weekdays, index] : repeat.weekdays.filter(current => current !== index) })} />
            })}
          </div>
        )}
        <div className="col-span-4 @min-[22rem]:col-span-2">
          <CrmField standalone dark={dark} widthUnits="full" fieldType="date" label={t('until')}
            issue={attempted && until ? t(until) : undefined}>
            {control => <CalendarControl {...control} kind="date" locale={locale} t={t} value={repeat.until}
              clearLabel={t('clear')} onValueChange={until => patch({ until })} />}
          </CrmField>
        </div>
      </>}
    </>
  )
}

function Reminders({ draft, update, t, locale, appearance, attempted }: EditorProps) {
  const { reminders } = draft
  const { dark } = appearance
  const setRows = (reminders: Reminder[]) => update({ ...draft, reminders })
  function add() {
    const id = Math.max(0, ...reminders.map(row => row.id)) + 1
    setRows([...reminders, {
      id, preset: draft.range ? '15' : draft.deadline ? 'custom' : 'at',
      before: draft.range ? 'start' : 'deadline', amount: '15', unit: 'minutes', at: '',
    }])
  }

  return (
    <section className="col-span-4 grid grid-cols-subgrid gap-y-2" aria-label={t('reminders')}>
      <div className="col-span-4 flex items-center gap-1 text-sm">
        {t('reminders')}
        <ButtonControl label={t('addReminder')} iconOnly leading={<IconPlus />} disabled={reminders.length >= 10}
          appearance={{ ...appearance, variant: 'ghost', tone: 'accent', size: 'xs' }} onClick={add} />
      </div>
      {reminders.map(row => {
        const patch = (change: Partial<Reminder>) => setRows(reminders.map(item => item.id === row.id ? { ...item, ...change } : item))
        const issue = attempted && reminderIssue(row, draft)
        const options = reminderPresets.filter(preset => draft.range || preset === 'at' || (preset === 'custom' && draft.deadline) || row.preset === preset)
        return (
          <div key={row.id} className="col-span-4 grid grid-cols-subgrid gap-y-2">
            <div className="col-span-4 flex min-w-0 items-end gap-1">
              <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={t('reminder')}
                issue={issue && row.preset !== 'at' ? t(issue) : undefined}>
                {control => <Choice label="reminder" options={options} value={row.preset} appearance={control.appearance} t={t}
                  change={preset => patch({ preset })} />}
              </CrmField>
              <ButtonControl iconOnly label={t('removeReminder')} leading={<IconX />}
                appearance={{ ...appearance, variant: 'ghost', tone: 'danger' }}
                onClick={() => setRows(reminders.filter(item => item.id !== row.id))} />
            </div>
            {row.preset === 'custom' && <>
              <div className="col-span-2">
                <CrmField standalone dark={dark} widthUnits="full" fieldType="integer" label={t('offset')}>
                  {control => <InputControl {...control} inputMode="numeric" className="tabular-nums" value={row.amount}
                    clear={{ label: t('clear'), onClear: () => patch({ amount: '' }) }} onValueChange={amount => patch({ amount })} />}
                </CrmField>
              </div>
              <div className="col-span-2">
                <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={t('offsetUnit')}>
                  {control => <Choice label="offsetUnit" options={['minutes', 'hours', 'days'] as const} t={t}
                    appearance={control.appearance} value={row.unit} change={unit => patch({ unit })} />}
                </CrmField>
              </div>
              <div className="col-span-4">
                <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={t('before')}>
                  {control => <Choice label="before" options={['start', 'end', 'deadline'] as const} t={t}
                    appearance={control.appearance} value={row.before} change={before => patch({ before })} />}
                </CrmField>
              </div>
            </>}
            {row.preset === 'at' && (
              <div className="col-span-4 @min-[22rem]:col-span-3">
                <CrmField standalone dark={dark} widthUnits="full" fieldType="datetime" label={t('at')}
                  issue={issue ? t(issue) : undefined}>
                  {control => <CalendarControl {...control} t={t} locale={locale} kind="datetime"
                    value={row.at} clearLabel={t('clear')} onValueChange={at => patch({ at })} />}
                </CrmField>
              </div>
            )}
          </div>
        )
      })}
    </section>
  )
}

export function CardSchedule({ value, onChange, bindEdit, locale, dark, compact, triggerSize = 'sm', disabled, available, summary,
  columnWidth = cardMetrics.scheduleColumnWidth[0] }: ScheduleProps) {
  const t = useScheduleLabels(locale)
  const portal = useContext(ControlPortalContext)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<{ data: ScheduleDraft; source?: Pick<ScheduleProps, 'value' | 'onChange'> }>()
  const [attempted, setAttempted] = useState(false)
  const current = draft?.data ?? editSchedule(value)
  const appearance = { ...defaultAppearance, dark }
  const issues = scheduleIssues(current)
  function update(next: ScheduleDraft) {
    // The adapter computes a patch relative to the value it was built from.
    const source = draft?.source ?? (bindEdit ? { value, onChange } : undefined)
    setDraft({ data: withInitialReminder(source?.value ?? value, next), source })
  }
  const props = { draft: current, update, issues, locale, t, appearance, attempted, available }
  const label = summary || scheduleSummary(value, locale)
  function finish(cancel = false) {
    if (!cancel && !disabled && draft) {
      const result = readSchedule(draft.data)
      if (!result) {
        setAttempted(true)
        return false
      }
      const submit = draft.source?.onChange ?? onChange
      submit(result)
    }
    setOpen(false)
    setDraft(undefined)
    return true
  }
  return (
    <Popover.Root open={open && !disabled} onOpenChange={(next, details) => {
      if (next) {
        setDraft(undefined)
        setAttempted(false)
        setOpen(true)
      } else if (!finish(details.reason === 'escape-key')) details.cancel()
    }}>
      <Hint content={t('schedule')} trigger={
        <Popover.Trigger disabled={disabled} render={<ButtonControl label={label ?? t('schedule')} aria-label={t('schedule')}
          iconOnly={compact && !label} leading={<IconCalendarEvent />} data-card-schedule=""
          className="min-w-0 max-w-full overflow-hidden"
          appearance={{ ...appearance, size: triggerSize, fontSize: 'sm', variant: 'ghost', tone: 'content' }} />} />
      } />
      <Popover.Portal container={portal}>
        <Popover.Positioner align="start" sideOffset={4} collisionPadding={8} className="z-20">
          <PopoverContent aria-label={t('schedule')} style={{ width: columnWidth * 4 }} onBlur={() => setAttempted(true)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement) || event.nativeEvent.isComposing) return
              event.preventDefault()
              if (readSchedule(current)) finish()
              else setAttempted(true)
            }}
            className={`@container grid max-h-(--available-height) max-w-(--available-width) grid-cols-4 items-end gap-2.5 overflow-auto p-3`}>
            <FieldSet usage="admin" locale={locale} layout="tile">
              {(!available || available.interval) && <ScheduleDates {...props} />}
              {available && <TaskTimers {...props} />}
              {!available && <RepeatOptions {...props} />}
              {!available && <Reminders {...props} />}
              {(!available || available.deadline) && <div className="col-span-4 grid grid-cols-subgrid border-t border-divider pt-2">
                <div className="col-span-4 @min-[22rem]:col-span-3">
                  <CrmField standalone dark={dark} widthUnits="full" fieldType={current.deadlineDate ? 'date' : 'datetime'} label={t('deadline')}
                    issue={attempted && issues.deadline ? t(issues.deadline) : undefined}>
                    {control => <CalendarControl {...control} kind={current.deadlineDate ? 'date' : 'datetime'}
                      locale={locale} t={t} value={current.deadline.slice(0, 16)}
                      clearLabel={t('clear')} onValueChange={deadline => update({ ...current,
                        deadline: withPrecision(current.deadline, deadline, 16) })} />}
                  </CrmField>
                </div>
              </div>}
              {available?.reminder && <TaskReminders {...props} />}
            </FieldSet>
          </PopoverContent>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
