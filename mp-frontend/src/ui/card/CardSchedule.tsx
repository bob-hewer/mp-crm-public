import { Field } from '@base-ui/react/field'
import { Popover } from '@base-ui/react/popover'
import { IconCalendarEvent, IconPlus, IconRepeat, IconX } from '@tabler/icons-react'
import { useContext, useState } from 'react'
import { ButtonControl, InputControl, ToggleControl } from '../ActionControls'
import { CalendarControl } from '../CalendarControl'
import { SelectControl } from '../ChoiceControls'
import { ControlGroup } from '../ControlGroup'
import { CrmField } from '../CrmField'
import { FieldControlHelp } from '../FieldActions'
import { Hint } from '../Hint'
import type { InterfaceLocale } from '../InterfaceSettings'
import { CheckboxControl } from '../ValueControls'
import { calendarFormats, rangeSeparator } from '../calendar-values'
import { defaultAppearance, type ControlAppearance } from '../control-appearance'
import { ControlPortalContext, popupSurface } from '../control-portal'
import { FieldSet } from '../field-presentation'
import { useScheduleLabels } from './card-schedule-messages'
import {
  changeDates, changeDuration, editSchedule, readSchedule, reminderIssue, reminderPresets, repeats, scheduleIssues, units,
  type Reminder, type ScheduleDraft, type ScheduleValue,
} from './schedule'

export { emptySchedule, type ScheduleValue } from './schedule'

type Props = {
  value: ScheduleValue
  onChange: (value: ScheduleValue) => void
  locale: InterfaceLocale
  dark: boolean
  compact?: boolean
  width?: number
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
}

const small = { size: 'sm', fontSize: 'sm' } as const

function summary(value: ScheduleValue, locale: InterfaceLocale) {
  const [first, last] = value.range.split(rangeSeparator)
  const { display } = calendarFormats[locale]
  if (!first) return value.deadline ? display(value.deadline) : undefined
  const span = display(first === last ? first : value.range)
  return value.allDay ? span : span + ', ' + value.from + '–' + value.to
}

function ScheduleDates({ draft, update, issues, t, locale, appearance, attempted }: EditorProps) {
  const issue = (key?: Label) => key && attempted ? t(key) : undefined
  const { dark } = appearance
  return (
    <div className="grid min-w-0 items-end gap-x-3 gap-y-2 @min-[26rem]:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <CrmField standalone dark={dark} widthUnits="full" fieldType="dateRange" label={t('scheduleDate')} issue={issue(issues.dates)}>
        {control => <CalendarControl {...control} appearance={{ ...control.appearance, ...small }} t={t} locale={locale}
          kind="dateRange" value={draft.range} placeholder={t('scheduleRangeHint')}
          onValueChange={range => update(changeDates(draft, { range }))} />}
      </CrmField>
      <CrmField standalone dark={dark} widthUnits="full" fieldType="duration" label={t('length')} issue={issue(issues.duration)}>
        {control => {
          const style = { ...control.appearance, ...small }
          const days = (
            <Field.Root className="contents" invalid={!!issue(issues.duration)}>
              <InputControl label={t('lengthDays')} appearance={style} inputMode="numeric"
                value={draft.days} placeholder={t('daysHint')} className="tabular-nums"
                onValueChange={days => update(changeDuration(draft, { days }))} />
            </Field.Root>
          )
          return draft.allDay ? days : (
            <ControlGroup appearance={style} label={control.label} growIndex={1} segmentClasses={['w-1/3']}>
              {days}
              <CalendarControl {...control} appearance={style} t={t} locale={locale} kind="duration" durationFormat="clock"
                placeholder={t('clockHint')} value={draft.clock} onValueChange={clock => update(changeDuration(draft, { clock }))} />
            </ControlGroup>
          )
        }}
      </CrmField>
      <div className="w-fit">
        <CheckboxControl appearance={{ ...appearance, variant: 'none' }} label={t('allDay')} checked={draft.allDay}
          onCheckedChange={allDay => update(changeDates(draft, { allDay }))} />
      </div>
      {!draft.allDay && <CrmField standalone dark={dark} widthUnits="full" fieldType="time" label={t('time')} issue={issue(issues.time)}>
        {control => (
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1">
            <Field.Root className="min-w-0" invalid={!!issue(issues.time)}>
              <CalendarControl appearance={{ ...control.appearance, ...small }} t={t} locale={locale}
                kind="time" label={t('from')} value={draft.from} onValueChange={from => update(changeDates(draft, { from }))} />
            </Field.Root>
            <span className="text-muted" aria-hidden>–</span>
            <Field.Root className="min-w-0" invalid={!!issue(issues.time)}>
              <CalendarControl appearance={{ ...control.appearance, ...small }} t={t} locale={locale}
                kind="time" label={t('to')} value={draft.to.slice(0, 5)} onValueChange={to => {
                  // Reapplying an unchanged minute must preserve seconds from the duration control.
                  if (to !== draft.to.slice(0, 5)) update(changeDates(draft, { to }))
                }} />
            </Field.Root>
          </div>
        )}
      </CrmField>}
    </div>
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

function RepeatOptions({ draft, update, issues, locale, t, appearance, attempted }: EditorProps) {
  const { repeat } = draft
  const { dark } = appearance
  const patch = (change: Partial<typeof repeat>) => update({ ...draft, repeat: { ...repeat, ...change } })
  const { repeatInterval, until } = issues
  return (
    <div className="grid min-w-0 gap-2">
      <Field.Root invalid={attempted && !!issues.repeatDate} className="flex min-w-0 items-center gap-1">
        <Choice label="repeat" options={repeats} appearance={appearance} t={t} repeat
          value={repeat.preset} change={preset => patch({ preset })} />
        {attempted && issues.repeatDate && <FieldControlHelp issue={t(issues.repeatDate)} />}
      </Field.Root>
      {repeat.preset === 'custom' && <>
        <div className="grid grid-cols-2 items-end gap-2">
          <CrmField standalone dark={dark} widthUnits="full" fieldType="integer" label={t('interval')}
            issue={attempted && repeatInterval ? t(repeatInterval) : undefined}>
            {control => <InputControl {...control} appearance={{ ...control.appearance, ...small }}
              value={repeat.interval} inputMode="numeric" onValueChange={interval => patch({ interval })} />}
          </CrmField>
          <Choice label="unit" options={units} appearance={appearance} t={t} value={repeat.unit}
            change={unit => patch({ unit })} />
        </div>
        {repeat.unit === 'week' && (
          <div role="group" aria-label={t('weekDaysLabel')} className="flex flex-wrap gap-1">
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
        <CrmField standalone dark={dark} widthUnits="full" fieldType="date" label={t('until')}
          issue={attempted && until ? t(until) : undefined}>
          {control => <CalendarControl {...control} appearance={{ ...control.appearance, ...small }}
            kind="date" locale={locale} t={t} placeholder={t('dateHint')} value={repeat.until}
            clearLabel={t('clear')} onValueChange={until => patch({ until })} />}
        </CrmField>
      </>}
    </div>
  )
}

function Reminders({ draft, update, t, locale, appearance, attempted }: EditorProps) {
  const { reminders } = draft
  const setRows = (reminders: Reminder[]) => update({ ...draft, reminders })
  function add() {
    const id = Math.max(0, ...reminders.map(row => row.id)) + 1
    setRows([...reminders, {
      id, preset: draft.range ? '15' : draft.deadline ? 'custom' : 'at',
      before: draft.range ? 'start' : 'deadline', amount: '15', unit: 'minutes', at: '',
    }])
  }

  return (
    <section className="grid min-w-0 gap-2" aria-label={t('reminders')}>
      <div className="flex items-center gap-1 text-sm">
        {t('reminders')}
        <ButtonControl label={t('addReminder')} iconOnly leading={<IconPlus />} disabled={reminders.length >= 10}
          appearance={{ ...appearance, variant: 'ghost', tone: 'accent', size: 'xs' }} onClick={add} />
      </div>
      {reminders.map(row => {
        const patch = (change: Partial<Reminder>) => setRows(reminders.map(item => item.id === row.id ? { ...item, ...change } : item))
        const issue = attempted && reminderIssue(row, draft)
        const options = reminderPresets.filter(preset => draft.range || preset === 'at' || (preset === 'custom' && draft.deadline) || row.preset === preset)
        return (
          <div key={row.id} className="grid min-w-0 gap-1">
            <Field.Root invalid={!!issue} className="flex min-w-0 items-center gap-1">
              <Choice label="reminder" options={options} value={row.preset} appearance={appearance} t={t}
                change={preset => patch({ preset })} />
              {issue && <FieldControlHelp issue={t(issue)} />}
              <ButtonControl iconOnly label={t('removeReminder')} leading={<IconX />}
                appearance={{ ...appearance, variant: 'ghost', tone: 'content' }}
                onClick={() => setRows(reminders.filter(item => item.id !== row.id))} />
            </Field.Root>
            {row.preset === 'custom' && (
              <div className="grid min-w-0 grid-cols-2 gap-1 @min-[22rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,2fr)]">
                <InputControl inputMode="numeric" label={t('offset')} appearance={appearance} value={row.amount}
                  onValueChange={amount => patch({ amount })} />
                <Choice label="offsetUnit" options={['minutes', 'hours', 'days'] as const} t={t} appearance={appearance}
                  value={row.unit} change={unit => patch({ unit })} />
                <Choice label="before" options={['start', 'end', 'deadline'] as const} t={t} appearance={appearance}
                  value={row.before} change={before => patch({ before })} />
              </div>
            )}
            {row.preset === 'at' && <CalendarControl t={t} locale={locale} appearance={appearance} kind="datetime"
              value={row.at} label={t('at')} placeholder={t('datetimeHint')} onValueChange={at => patch({ at })} />}
          </div>
        )
      })}
    </section>
  )
}

export function CardSchedule({ value, onChange, locale, dark, compact, width = 480 }: Props) {
  const t = useScheduleLabels(locale)
  const portal = useContext(ControlPortalContext)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<ScheduleDraft>()
  const [attempted, setAttempted] = useState(false)
  const current = draft ?? editSchedule(value)
  const appearance = { ...defaultAppearance, dark, ...small }
  const issues = scheduleIssues(current)
  const props = { draft: current, update: setDraft, issues, locale, t, appearance, attempted }
  const label = summary(value, locale)
  function finish(cancel = false) {
    if (!cancel && draft) {
      const result = readSchedule(draft)
      if (result) onChange(result)
    }
    setOpen(false)
    setDraft(undefined)
  }
  return (
    <Popover.Root open={open} onOpenChange={(next, details) => {
      if (next) {
        setAttempted(false)
        setOpen(true)
      } else finish(details.reason === 'escape-key')
    }}>
      <Hint content={t('schedule')} trigger={
        <Popover.Trigger render={<ButtonControl label={label ?? t('schedule')} aria-label={t('schedule')}
          iconOnly={compact && !label} leading={<IconCalendarEvent />} data-card-schedule=""
          className="min-w-0 max-w-full overflow-hidden"
          appearance={{ ...appearance, variant: 'ghost', tone: 'content' }} />} />
      } />
      <Popover.Portal container={portal}>
        <Popover.Positioner align="start" sideOffset={4} collisionPadding={8} className="z-20">
          <Popover.Popup aria-label={t('schedule')} style={{ width }} onBlur={() => setAttempted(true)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement) || event.nativeEvent.isComposing) return
              event.preventDefault()
              if (readSchedule(current)) finish()
              else setAttempted(true)
            }}
            className={`@container grid max-h-(--available-height) max-w-(--available-width) gap-2 overflow-auto rounded-lg p-3 outline-none ${popupSurface}`}>
            <FieldSet usage="admin" locale={locale} layout="tile">
              <ScheduleDates {...props} />
              <RepeatOptions {...props} />
              <Reminders {...props} />
              <div className="border-t border-divider pt-2">
                <div className="w-[min(100%,max(15rem,58%))]">
                  <CrmField standalone dark={dark} widthUnits="full" fieldType="datetime" label={t('deadline')}
                    issue={attempted && issues.deadline ? t(issues.deadline) : undefined}>
                    {control => <CalendarControl {...control} appearance={{ ...control.appearance, ...small }}
                      kind="datetime" locale={locale} t={t} value={current.deadline} clearLabel={t('clear')}
                      placeholder={t('datetimeHint')} onValueChange={deadline => setDraft({ ...current, deadline })} />}
                  </CrmField>
                </div>
              </div>
            </FieldSet>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
