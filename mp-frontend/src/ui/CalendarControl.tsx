import { PopoverContent } from '../components/ui/popover'
import { Field } from '@base-ui/react/field'
import { Popover } from '@base-ui/react/popover'
import { IconCalendar, IconChevronLeft, IconChevronRight, IconClock } from '@tabler/icons-react'
import { format } from 'date-fns'
import { enUS, ru } from 'date-fns/locale'
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import DatePicker, { type ReactDatePickerCustomHeaderProps } from 'react-datepicker'
import { Temporal } from 'temporal-polyfill'
import { useIMask } from 'react-imask'
import { ButtonControl, clearAction, InputControl } from './ActionControls'
import { FieldGroup } from './ControlGroup'
import { FieldSet } from './field-presentation'
import { useCardField } from './field-edit'
import { FieldHelp } from './FieldActions'
import { SelectControl } from './ChoiceControls'
import { defaultAppearance, smallerSize, type ControlAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'
import { calendarDay, calendarFormats, dayString, rangeSeparator, temporalIssue, useCalendarLocale, type CalendarKind, type TemporalKind } from './calendar-values'

type Labels = (key: 'calendarPick' | 'calendarPickTime' | 'calendarPrevious' | 'calendarNext' | 'calendarMonth'
  | 'calendarDateMask' | 'calendarTimeMask' | 'calendarDurationMask' | 'calendarPreciseDurationMask'
  | 'calendarHours' | 'calendarMinutes' | 'calendarUnavailable' | 'calendarFrom' | 'calendarTo' | 'calendarRangeOrder' | 'time' | 'empty' | 'apply') => string
type PickerProps = {
  singleDay?: boolean
  kind: CalendarKind
  locale: 'ru' | 'en'
  t: Labels
  value: string
  dark: boolean
  apply: (text: string) => void
}

const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'))
const minutes = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'))

function maskHint(t: Labels, kind: TemporalKind, seconds: boolean) {
  if (kind === 'duration') return t(seconds ? 'calendarPreciseDurationMask' : 'calendarDurationMask')
  if (kind === 'time') return t('calendarTimeMask')
  const timed = kind === 'datetime' || kind === 'datetimeRange'
  const date = t('calendarDateMask') + (timed ? ', ' + t('calendarTimeMask') : '')
  return kind === 'dateRange' || kind === 'datetimeRange' ? date + rangeSeparator + date : date
}

function Clock({ label, value, change, dark, t }: Pick<PickerProps, 'dark' | 'value' | 't'> & {
  label: string
  change: (value: string) => void
}) {
  const [hour, minute] = value.split(':')
  const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
  const hourRef = useRef<HTMLButtonElement>(null)
  const minuteRef = useRef<HTMLButtonElement>(null)
  return (
    <div role="group" aria-label={label} className="flex items-center gap-1">
      <span className="me-auto text-sm text-muted">{label}</span>
      <Field.Root>
        <SelectControl appearance={appearance} label={t('calendarHours')} items={hours} emptyLabel={t('empty')}
          ref={hourRef} finalFocus={hourRef} value={hour} onValueChange={next => next && change(next + ':' + minute)} />
      </Field.Root>
      <span aria-hidden>:</span>
      <Field.Root>
        <SelectControl appearance={appearance} label={t('calendarMinutes')} items={minutes} emptyLabel={t('empty')}
          ref={minuteRef} finalFocus={minuteRef} value={minute} onValueChange={next => next && change(hour + ':' + next)} />
      </Field.Root>
    </div>
  )
}

// Only Apply promotes a range or time selection to the field draft. Dismissing
// the popup must not replace the input with a partial range.
function Picker({ singleDay, kind, t, locale, dark, value, apply }: PickerProps) {
  const { firstDay, timeZone } = useCalendarLocale()
  const range = kind === 'dateRange' || kind === 'datetimeRange'
  const timed = kind === 'datetime' || kind === 'datetimeRange'
  const [first, last = ''] = value.split(rangeSeparator)
  const [[start, end], setRange] = useState(() => [calendarDay(first.slice(0, 10)), calendarDay(last.slice(0, 10))])
  function initialTime(text: string) {
    const time = text.slice(-5)
    return time && !temporalIssue('time', time) ? time : '00:00'
  }
  const [from, setFrom] = useState(() => initialTime(first))
  const [to, setTo] = useState(() => initialTime(last))
  const actions = useRef<HTMLDivElement>(null)
  // Keep end unset in DatePicker so a second click can still extend the selection.
  const selectedEnd = end ?? (singleDay && kind === 'dateRange' ? start : null)
  const complete = kind === 'time' || (start && (!range || selectedEnd))
  const reversed = range && start && end && (start > end || (timed && start.getTime() === end.getTime() && from > to))
  function confirm() {
    if (kind === 'time') return apply(from)
    if (!start || !complete || reversed) return
    const a = dayString(start) + (timed ? ' ' + from : '')
    const b = range && selectedEnd ? rangeSeparator + dayString(selectedEnd) + (timed ? ' ' + to : '') : ''
    apply(a + b)
  }

  const language = locale === 'ru' ? ru : enUS
  const arrow = { ...defaultAppearance, dark, size: 'sm', variant: 'ghost', tone: 'content' } as const
  function header({ date, decreaseMonth, increaseMonth, prevMonthButtonDisabled, nextMonthButtonDisabled }: ReactDatePickerCustomHeaderProps) {
    return (
      <div className="mb-1 flex items-center justify-between">
        <ButtonControl label={t('calendarPrevious')} appearance={arrow} leading={<IconChevronLeft />} iconOnly
          onClick={decreaseMonth} disabled={prevMonthButtonDisabled} />
        <span className="font-semibold capitalize">{format(date, 'LLLL yyyy', { locale: language })}</span>
        <ButtonControl label={t('calendarNext')} appearance={arrow} leading={<IconChevronRight />} iconOnly
          onClick={increaseMonth} disabled={nextMonthButtonDisabled} />
      </div>
    )
  }
  const calendar = {
    inline: true, locale: language, selected: start, renderCustomHeader: header,
    calendarStartDay: firstDay,
    openToDate: !start && timeZone ? calendarDay(Temporal.Now.plainDateISO(timeZone).toString()) ?? undefined : undefined,
    monthAriaLabelPrefix: t('calendarMonth'), chooseDayAriaLabelPrefix: t('calendarPick'),
    disabledDayAriaLabelPrefix: t('calendarUnavailable'),
    minDate: calendarDay('0001-01-01')!, maxDate: calendarDay('9999-12-31')!,
    calendarClassName: `text-sm [&_[role=row]]:grid [&_[role=row]]:grid-cols-7 [&_[aria-live]]:sr-only [&_[class$=sr-only]]:sr-only
      [&_[class*=outside-month]]:text-muted/60 [&_[class*=in-selecting-range]]:bg-accent/10
      [&_[class*=day--selected]]:bg-accent! [&_[class*=day--selected]]:text-surface!
      [&_[class*=range-start]]:bg-accent! [&_[class*=range-start]]:text-surface!
      [&_[class*=range-end]]:bg-accent! [&_[class*=range-end]]:text-surface!`,
    weekDayClassName: () => 'grid h-control-sm place-items-center text-xs text-muted',
    dayClassName: () => `grid size-control-md cursor-pointer place-items-center rounded-md hover:bg-elevated
      aria-disabled:cursor-default aria-disabled:opacity-40 focus-visible:inset-ring focus-visible:inset-ring-accent focus-visible:outline-none
      [&[aria-current]]:font-bold [&[aria-current]]:text-accent aria-selected:bg-accent/15`,
  }
  return (
    <div className="grid gap-2 tabular-nums">
      {range ? (
        <DatePicker {...calendar} selectsRange startDate={start} endDate={end} swapRange onChange={setRange} />
      ) : kind !== 'time' && (
        <DatePicker {...calendar} onChange={(day: Date | null) => {
          if (day && kind === 'date') apply(dayString(day))
          else setRange([day, null])
        }} />
      )}
      {(timed || kind === 'time') && (
        <Clock t={t} dark={dark} label={t(range ? 'calendarFrom' : 'time')} value={from} change={setFrom} />
      )}
      {timed && range && <Clock t={t} dark={dark} label={t('calendarTo')} value={to} change={setTo} />}
      {kind !== 'date' && (
        <div ref={actions} className="flex items-center gap-1">
          <ButtonControl appearance={{ ...defaultAppearance, dark, variant: 'solid', size: 'sm', fontSize: 'sm' }}
            className="flex-1" label={t('apply')} onClick={confirm} disabled={!complete || !!reversed} />
          {reversed && <FieldHelp beside={actions} side="bottom" issue={t('calendarRangeOrder')} />}
        </div>
      )}
    </div>
  )
}

export function CalendarAction({ singleDay, kind, locale, t, value, label, appearance, disabled, onValueChange, input, trigger }:
  Pick<PickerProps, 'singleDay' | 'kind' | 'locale' | 't' | 'value'> & {
    label: string; appearance: ControlAppearance; disabled?: boolean; onValueChange: (text: string) => void
    input: React.RefObject<HTMLInputElement | null>; trigger?: React.RefObject<HTMLButtonElement | null>
  }) {
  const portal = useContext(ControlPortalContext)
  const [open, setOpen] = useState(false)
  const pick = t(kind === 'time' ? 'calendarPickTime' : 'calendarPick')
  return (
    <Popover.Root open={open && !disabled} onOpenChange={setOpen}>
      <Popover.Trigger disabled={disabled} render={
        <ButtonControl ref={trigger} label={pick} iconOnly leading={kind === 'time' ? <IconClock /> : <IconCalendar />}
          className="field-idle:opacity-0" appearance={{ ...appearance, variant: 'ghost', tone: 'content',
            size: smallerSize(appearance.size), border: { line: appearance.border.line } }} />
      } />
      <Popover.Portal container={portal}>
        <Popover.Positioner align="end" sideOffset={4} collisionPadding={8} className="z-20">
          <PopoverContent aria-label={label} finalFocus={input} className={`max-h-(--available-height) max-w-(--available-width) overflow-auto p-3`}>
            <FieldSet usage="admin">
              <Picker singleDay={singleDay} kind={kind} locale={locale} t={t} dark={appearance.dark} value={value}
                apply={text => { onValueChange(text); setOpen(false) }} />
            </FieldSet>
          </PopoverContent>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

export function CalendarControl({ singleDay, displayText, kind, locale, t, value, onValueChange, label, appearance, disabled, clearLabel, endContent, durationPrecision }: {
  singleDay?: boolean
  kind: TemporalKind
  locale: 'ru' | 'en'
  t: Labels
  value: string
  onValueChange: (value: string) => void
  label: string
  appearance: ControlAppearance
  disabled?: boolean
  clearLabel?: string
  endContent?: ReactNode
  displayText?: string
  durationPrecision?: 'minutes' | 'seconds'
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const calendar = calendarFormats[locale]
  const masks = calendar.masks
  const hasDate = kind !== 'duration' && kind !== 'time'
  const display = hasDate ? calendar.display(value) : value
  const seconds = durationPrecision === 'seconds'
  const options = kind === 'duration' && seconds ? masks.preciseDuration : masks[kind]
  const { ref, maskRef } = useIMask<HTMLInputElement, typeof masks[TemporalKind]>(options, {
    onAccept: (text, _, event) => { if (event) onValueChange(hasDate ? calendar.read(text) : text) },
  })
  // IMask owns the DOM while typing. Synchronize programmatic clear, picker
  // selection and Escape without staging another user edit.
  useEffect(() => {
    const mask = maskRef.current
    if (mask && mask.value !== display) mask.value = display
  }, [display, maskRef])
  const card = useCardField()
  const picker = kind !== 'duration' && <CalendarAction {...{ singleDay, kind, locale, t, value, onValueChange, label, appearance, disabled, trigger }} input={ref} />
  const entry = (
    <div className="relative min-w-0 w-full">
      <InputControl ref={ref} label={label} appearance={appearance} disabled={disabled} defaultValue={display}
        data-field-value={display ? '' : undefined} maskHint={maskHint(t, kind, seconds)}
        inputMode="numeric" className={displayText ? 'tabular-nums text-transparent' : 'tabular-nums'} onKeyDown={event => {
          if (event.altKey && event.key === 'ArrowDown' && trigger.current) {
            event.preventDefault()
            trigger.current.click()
          }
        }}
        endContent={card ? endContent : <>{picker}{endContent}</>}
        trailingAction={clearAction(clearLabel ? { label: clearLabel, onClear: () => onValueChange('') } : undefined, value)} />
      {displayText && <span aria-hidden className={`pointer-events-none absolute inset-x-inset-md top-1/2 -translate-y-1/2 truncate
        ${endContent ? 'me-[calc(var(--spacing-control-sm)+var(--spacing-gutter-md))]' : ''}`}>{displayText}</span>}
    </div>
  )
  return card && picker ? (
    <FieldGroup appearance={appearance} growIndex={0} disabled={disabled}>
      {entry}
      {picker}
    </FieldGroup>
  ) : entry
}
