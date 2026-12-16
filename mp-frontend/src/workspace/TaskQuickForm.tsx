import { Popover } from '@base-ui/react/popover'
import { IconCalendarEvent, IconCalendarShare, IconDots, IconPlus, IconSun, IconSunrise, IconX } from '@tabler/icons-react'
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Temporal } from 'temporal-polyfill'
import type { RecordValues } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { CardPriority } from '../ui/card/CardPriority'
import { ControlPortalContext, popupSurface } from '../ui/control-portal'
import { Hint } from '../ui/Hint'
import { PreferencesContext } from './preferences'
import { useLabels } from './runtime'
import { options, type FieldInfo } from './schema'

export function QuickTaskButton({ dark, busy, title, open }: {
  dark: boolean; busy?: boolean; title?: string; open: () => void
}) {
  const { action, i18n } = useLabels(dark)
  return <ButtonControl label={title || i18n._('tasks.quick')} leading={<IconPlus />} disabled={busy}
    className="w-full justify-start! bg-elevated/50 text-muted" appearance={action}
    onFocus={event => { if (event.currentTarget.matches(':focus-visible')) open() }} onClick={open} />
}

type Props = {
  dark: boolean
  values: RecordValues
  busy: boolean
  disabled: boolean
  blocked: boolean
  available: (name: string) => boolean
  render: (name: string, compact?: boolean) => ReactNode
  change: (patch: RecordValues) => void
  submit: () => void
  cancel: () => void
  discard: () => void
  priority?: FieldInfo
  children: ReactNode
}

const shortcuts = [['today', IconSun], ['tomorrow', IconSunrise], ['nextWeek', IconCalendarShare]] as const

export function QuickTaskForm({ dark, values, busy, disabled, blocked, available, render, change,
  submit, cancel, discard, priority, children }: Props) {
  const { i18n, t, action, primary } = useLabels(dark)
  const text = (name: string) => i18n._('tasks.' + name)
  const { timeZone } = useContext(PreferencesContext)
  const [expanded, expand] = useState(true)
  const host = useRef<HTMLDivElement>(null)
  const portal = useRef<HTMLDivElement>(null)
  const title = String(values.name ?? '')
  useEffect(() => {
    if (!expanded || busy || blocked) return
    const leave = (event: Event) => {
      if (event.target instanceof Node && !host.current?.contains(event.target)) expand(false)
    }
    document.addEventListener('pointerdown', leave, true)
    document.addEventListener('focusin', leave, true)
    return () => {
      document.removeEventListener('pointerdown', leave, true)
      document.removeEventListener('focusin', leave, true)
    }
  }, [expanded, busy, blocked])
  if (!expanded) return <QuickTaskButton dark={dark} title={title} open={() => expand(true)} />
  const dates = ['start', 'end', 'allDay', 'duration', 'deadline', 'reminderMinutes'].filter(available)
  const more = ['board', 'parentTask', 'description'].filter(available)
  const date = values.start || values.deadline
  const summary = typeof date === 'string' ? new Intl.DateTimeFormat(i18n.locale, {
    timeZone, day: 'numeric', month: 'short', ...(!values.allDay && { hour: '2-digit', minute: '2-digit' }),
  }).format(new Date(date)) : undefined
  function schedule(day: string) {
    const today = Temporal.Now.plainDateISO(timeZone)
    const start = today.add({ days: day === 'today' ? 0 : day === 'tomorrow' ? 1 : 8 - today.dayOfWeek })
      .toZonedDateTime(timeZone)
    const end = start.add({ days: 1 })
    change({ start: start.toInstant().toString(), end: end.toInstant().toString(), allDay: true,
      ...(available('duration') && { duration: end.since(start).total('seconds') }) })
  }
  function popup(label: string, fields: string[], icon: ReactNode, caption?: string) {
    if (!fields.length) return null
    return <Popover.Root>
      <Hint content={label} trigger={<Popover.Trigger render={<ButtonControl label={caption || label}
        aria-label={label} iconOnly={!caption} leading={icon} appearance={action} />} />} />
      <Popover.Portal container={portal}>
        <Popover.Positioner align="start" sideOffset={4} collisionPadding={8} className="z-20">
          <Popover.Popup aria-label={label}
            className={`grid w-[30rem] max-h-(--available-height) max-w-(--available-width) gap-2 overflow-auto rounded-lg p-2.5 sm:grid-cols-2 ${popupSurface}`}>
            {fields.map(name => <div key={name} className={name === 'description' ? 'sm:col-span-2' : undefined}>{render(name)}</div>)}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  }
  return <div ref={host}>
    <div ref={portal} />
    <ControlPortalContext.Provider value={portal}>
      <form aria-label={text('quick')} className="grid min-w-0 gap-1 rounded-lg bg-elevated/50 p-2 inset-ring inset-ring-accent/60"
        onSubmit={event => { event.preventDefault(); if (!disabled) submit() }}>
        <fieldset disabled={busy} className="contents">
          <InputControl label={text('field.name')} value={title} autoFocus placeholder={text('quickPrompt')}
            appearance={{ ...action, variant: 'none' }} onValueChange={name => change({ name })}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || busy) return
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); discard() }
            }} />
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {popup(text('quickDates'), dates, <IconCalendarEvent />, summary)}
            {['start', 'end', 'allDay'].every(available) && shortcuts.map(([day, Icon]) =>
              <Hint key={day} content={text(day)} trigger={<ButtonControl label={text(day)} iconOnly appearance={action}
                leading={<Icon />} onClick={() => schedule(day)} />} />)}
            {priority && available('priority') && <CardPriority dark={dark} locale={i18n.locale === 'ru' ? 'ru' : 'en'}
              options={options(priority)} value={typeof values.priority === 'string' ? values.priority : null}
              disabled={busy} onChange={(priority: string) => change({ priority })} />}
            {['list', 'tags', 'taskType', 'assignee'].filter(available).map(key =>
              <div key={key} className={key === 'tags' ? 'min-w-0 max-w-full' : 'w-36 max-w-full'}>{render(key, true)}</div>)}
            {popup(text('quickMore'), more, <IconDots />)}
            <div className="ms-auto flex items-center gap-1">
              <ButtonControl label={t('cancel')} iconOnly appearance={action} leading={<IconX />} disabled={busy} onClick={cancel} />
              <ButtonControl label={text('quickAdd')} appearance={primary} type="submit" disabled={disabled} />
            </div>
          </div>
        </fieldset>
        {children}
      </form>
    </ControlPortalContext.Provider>
  </div>
}
