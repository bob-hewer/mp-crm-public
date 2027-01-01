import { Popover, PopoverPanel, PopoverTrigger } from '../components/ui/popover'
import { IconArrowDown, IconCalendarShare, IconDots, IconPlus, IconSun, IconSunrise } from '@tabler/icons-react'
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Temporal } from 'temporal-polyfill'
import type { RecordValues } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { rangeSeparator, startOfCalendarWeek } from '../ui/calendar-values'
import { CardPriority } from '../ui/card/CardPriority'
import { CardSchedule, emptySchedule, type ScheduleValue } from '../ui/card/CardSchedule'
import { useCardChoiceLabels } from '../ui/card/card-choice-messages'
import { localInstant } from '../ui/card/schedule'
import { ControlPortalContext } from '../ui/control-portal'
import { Hint } from '../ui/Hint'
import { localDateTime } from './field-display'
import { PreferencesContext } from './preferences'
import { useLabels } from './runtime'
import { taskTimers, type ScheduleSource } from './card-schedule'
import { options, type FieldInfo } from './schema'
import { useTagCatalog } from './tag-catalog'

type Props = {
  schema: ScheduleSource['schema']
  ruleStates?: ScheduleSource['row']['ruleStates']
  dark: boolean
  values: RecordValues
  busy: boolean
  disabled: boolean
  compact?: boolean
  parentTitle?: string
  ready: boolean
  prepare: () => void
  available: (name: string) => boolean
  render: (name: string, compact?: boolean) => ReactNode
  change: (patch: RecordValues) => void
  submit: () => void
  reviewing?: boolean
  discard: () => void
  priority?: FieldInfo
  children: ReactNode
}

const shortcuts = [['today', IconSun], ['tomorrow', IconSunrise], ['nextWeek', IconCalendarShare]] as const

// Keep this frame mounted across draft resets so cancelling or saving also
// animates back to the single row. Only measure the unanimated inner content.
export function TaskEntryFrame({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const host = frame.current!
    const content = body.current!
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let height = content.getBoundingClientRect().height
    let resize: Animation | undefined
    let buttons: Animation[] = []
    let current: Element | null = null
    const stop = () => {
      resize?.cancel()
      for (const button of buttons) button.cancel()
      buttons = []
    }
    // Measure after a row mounts or wraps, before paint. Adjusting height in
    // a ResizeObserver would invalidate the adjacent virtual card viewport.
    const observer = new MutationObserver(() => {
      const next = content.getBoundingClientRect().height
      if (next === height) return
      const previous = resize?.playState === 'running' ? host.getBoundingClientRect().height : height
      const row = content.querySelector('[data-task-actions]')
      const opening = row && row !== current
      current = row
      height = next
      stop()
      if (reduced.matches || !previous || !next) return
      resize = host.animate([{ height: previous + 'px' }, { height: next + 'px' }],
        { duration: 150, easing: 'cubic-bezier(.22,.75,.25,1)' })
      if (!opening) return
      const bounds = row.getBoundingClientRect()
      const center = bounds.left + bounds.width / 2
      // Measure the final positions even when the schedule wraps. Fade via
      // filter so the disabled submit button retains its own opacity throughout.
      for (const button of row.querySelectorAll('button')) {
        const rect = button.getBoundingClientRect()
        const offset = center - rect.left - rect.width / 2
        buttons.push(button.animate([
          { transform: 'translateX(' + offset + 'px) scale(.2)', filter: 'opacity(0)' },
          { transform: 'translateX(0) scale(1)', filter: 'opacity(1)' },
        ], { duration: 205, delay: 150, easing: 'cubic-bezier(.2,.85,.25,1.08)', fill: 'backwards' }))
      }
    })
    observer.observe(content, { childList: true, subtree: true })
    reduced.addEventListener('change', stop)
    return () => {
      observer.disconnect()
      reduced.removeEventListener('change', stop)
      stop()
    }
  }, [])
  return <div ref={frame} data-quick-entry="" className="min-w-0 overflow-clip rounded-b-lg"><div ref={body}>{children}</div></div>
}

// Card ranges include the last day. A task stores an exclusive end instant
// and real elapsed seconds, even across a daylight-saving transition.
function taskDates(values: RecordValues, timeZone: string): ScheduleValue {
  const value = { ...emptySchedule, timeZone, allDay: values.allDay === true,
    duration: typeof values.duration === 'number' ? values.duration : null,
    deadline: typeof values.deadline === 'string' ? localDateTime(values.deadline, timeZone) : '' }
  if (typeof values.start !== 'string' || typeof values.end !== 'string') return value
  const start = Temporal.Instant.from(values.start).toZonedDateTimeISO(timeZone)
  const end = Temporal.Instant.from(values.end).toZonedDateTimeISO(timeZone)
  const first = start.toPlainDate()
  const last = value.allDay ? end.toPlainDate().subtract({ days: 1 }) : end.toPlainDate()
  value.range = first.toString() + rangeSeparator + last.toString()
  if (value.allDay) value.duration = (first.until(last).days + 1) * 86400
  else {
    value.from = start.toPlainTime().toString({ smallestUnit: 'minute' })
    value.to = end.toPlainTime().toString({ smallestUnit: end.second ? 'second' : 'minute' })
    value.duration = end.since(start).total('seconds')
  }
  return value
}

export function QuickTaskForm({ dark, schema, ruleStates, values, busy, disabled, compact, parentTitle, ready, prepare, available, render, change,
  submit, discard, reviewing, priority, children }: Props) {
  const { i18n, action, primary } = useLabels(dark)
  const text = (name: string) => i18n._('tasks.' + name)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const card = useCardChoiceLabels(locale)
  const { timeZone, firstDayOfWeek } = useContext(PreferencesContext)
  const [expanded, expand] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const prompt = text(values.parentTaskId ? 'subtask' : 'quick')
  useEffect(() => {
    if (!parentTitle) return
    // Let the action menu return focus to its trigger first.
    const frame = requestAnimationFrame(() => input.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [parentTitle])
  const portal = useRef<HTMLDivElement>(null)
  const outer = useContext(ControlPortalContext)
  const tags = useRef<HTMLDivElement>(null)
  const [addingTag, addTag] = useState(false)
  const showTags = !compact && available('tags')
  const catalog = useTagCatalog(expanded && showTags && addingTag)
  useEffect(() => {
    if (!addingTag || !ready || !catalog.isSuccess) return
    tags.current?.querySelector('button')?.click()
    addTag(false)
  }, [addingTag, ready, catalog.isSuccess])
  function cancel() {
    if (busy) return
    expand(false)
    discard()
  }
  useEffect(() => {
    if (!expanded || busy || reviewing) return
    const leave = (event: Event) => {
      if (event.target instanceof Node && !host.current?.contains(event.target) && !portal.current?.contains(event.target)) cancel()
    }
    document.addEventListener('pointerdown', leave, true)
    document.addEventListener('focusin', leave, true)
    return () => {
      document.removeEventListener('pointerdown', leave, true)
      document.removeEventListener('focusin', leave, true)
    }
  }, [expanded, busy, discard, reviewing])
  const interval = available('start') && available('end')
  const deadline = available('deadline')
  const allDay = interval && available('allDay')
  const more = ['list', 'assignee', 'taskType', 'board', 'parentTask', 'description'].filter(available)
  const dates = taskDates(values, timeZone)
  const timers = taskTimers({ schema, row: { values, ruleStates }, draft: true, grants: [] }, dates, timeZone)
  function applyDates(next: ScheduleValue) {
    const patch = timers.changes(next)
    if (deadline && dates.deadline !== next.deadline) {
      patch.deadline = next.deadline ? localInstant(next.deadline.slice(0, 10), next.deadline.slice(11), timeZone).toInstant().toString() : null
    }
    if (interval && (dates.range !== next.range || dates.allDay !== next.allDay ||
      dates.from !== next.from || dates.to !== next.to || dates.duration !== next.duration)) {
      const [first, last] = next.range.split(rangeSeparator)
      if (allDay) patch.allDay = next.allDay
      if (first && last) {
        const start = next.allDay ? Temporal.PlainDate.from(first).toZonedDateTime(timeZone) : localInstant(first, next.from, timeZone)
        const end = next.allDay ? Temporal.PlainDate.from(last).add({ days: 1 }).toZonedDateTime(timeZone) : localInstant(last, next.to, timeZone)
        patch.start = start.toInstant().toString()
        patch.end = end.toInstant().toString()
        if (available('duration')) patch.duration = end.since(start).total('seconds')
      } else {
        if (dates.range) { patch.start = null; patch.end = null }
        if (available('duration')) patch.duration = next.duration
      }
    }
    if (Object.keys(patch).length) change(patch)
  }
  function schedule(day: string) {
    const today = Temporal.Now.plainDateISO(timeZone)
    const date = (day === 'nextWeek' ? startOfCalendarWeek(today, firstDayOfWeek).add({ weeks: 1 }) :
      today.add({ days: day === 'today' ? 0 : 1 })).toString()
    applyDates({ ...dates, allDay: true, range: date + rangeSeparator + date })
  }
  const surface = compact ? `rounded-b-lg motion-safe:transition-colors motion-safe:duration-150 ${expanded ? 'bg-surface' : 'bg-elevated'}`
    : 'rounded-lg bg-elevated/50 focus-within:inset-ring focus-within:inset-ring-accent/60'
  const priorityChoice = expanded && priority && available('priority') && <CardPriority dark={dark} locale={locale}
    options={options(priority)} value={typeof values.priority === 'string' ? values.priority : null}
    disabled={busy} onChange={(priority: string) => change({ priority })} />
  return <div ref={host} className="min-w-0">
    {/* Keep menus outside the animated frame but inside this editor's dismissal boundary. */}
    {outer?.current ? createPortal(<div ref={portal} />, outer.current) : <div ref={portal} />}
    <ControlPortalContext.Provider value={portal}>
      <form className={`flex min-w-0 flex-col gap-1 px-2 py-1 ${surface}`}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing ||
            portal.current?.contains(event.target as Node)) return
          event.preventDefault()
          event.stopPropagation()
          cancel()
        }}
        onSubmit={event => { event.preventDefault(); if (!disabled) submit() }}>
        {parentTitle && <div className="truncate px-1 text-xs text-neutral-ink">{parentTitle}</div>}
        <div className="flex min-w-0 items-center gap-1">
          <div className="min-w-0 flex-1">
            <InputControl ref={input} label={prompt} leading={<IconPlus />} placeholder={prompt} disabled={busy}
              value={String(values.name ?? '')} onFocus={() => expand(true)} onClick={() => expand(true)}
              appearance={{ ...action, variant: 'none' }} onValueChange={name => change({ name })} />
          </div>
          {!compact && priorityChoice}
        </div>
        {expanded && !compact && available('stage') && render('stage')}
        {expanded && <div data-task-actions="" className="flex min-w-0 flex-wrap items-center gap-1" inert={busy}>
          {(interval || deadline) && <CardSchedule dark={dark} locale={locale} compact value={dates} onChange={applyDates}
            available={{ interval, deadline, allDay, reminder: timers.reminder, multipleReminders: timers.multipleReminders, recurrence: timers.recurrence }} />}
          {allDay && shortcuts.map(([day, Icon]) =>
            <Hint key={day} content={text(day)} trigger={<ButtonControl label={text(day)} iconOnly appearance={action}
              leading={<Icon />} onClick={() => schedule(day)} />} />)}
          {showTags && <div ref={tags} className="min-w-0 max-w-full">{ready ? render('tags', true) : !values.name &&
            <ButtonControl label={card('addTag')} leading={<IconPlus />} appearance={action} iconOnly
              onClick={() => { addTag(true); prepare() }} />}</div>}
          <div className={`ms-auto flex max-w-full items-center justify-end gap-1 ${compact && priorityChoice ? 'min-w-18 flex-1' : 'min-w-0'}`}>
            {compact && priorityChoice}
            {!compact && !!more.length && <Popover onOpenChange={open => { if (open) prepare() }}>
              <Hint content={text('quickMore')} trigger={<PopoverTrigger render={<ButtonControl label={text('quickMore')}
                iconOnly leading={<IconDots />} appearance={action} />} />} />
              <PopoverPanel container={portal} align="end" aria-label={text('quickMore')}
                className="grid w-[30rem] sm:grid-cols-2">
                {more.map(name => <div key={name} className={name === 'description' ? 'sm:col-span-2' : undefined}>{render(name)}</div>)}
              </PopoverPanel>
            </Popover>}
            <ButtonControl label={text('quickAdd')} appearance={{ ...primary, variant: 'soft' }} type="submit" disabled={disabled}
              className="rounded-full!" iconOnly leading={<IconArrowDown />} />
          </div>
        </div>}
        {children}
      </form>
    </ControlPortalContext.Provider>
  </div>
}
