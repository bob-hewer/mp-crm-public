import type { CalendarOptions } from '@fullcalendar/react'
import { setupI18n } from '@lingui/core'
import { useCallback, useMemo, useState } from 'react'
import { z } from 'zod'
import en from '../../resources/i18n/en/planning.json'
import ru from '../../resources/i18n/ru/planning.json'
import { useShellLabels } from '../ui/shell/shell-labels'
import type { CalendarSetup } from '../ui/shell/ShellCalendar'
import { useWorkspaceState } from './workspace-state'
import type { Interval } from './calendar-model'
import { useLabels } from './runtime'

export function usePlanningLabels(dark: boolean) {
  const { i18n, input, primary, problem } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useMemo(() => setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } }), [locale])
  const t = (id: keyof typeof en) => labels._(id)
  const context = { t: useShellLabels(locale), locale, dark } as const
  return { t, context, problem, input, primary: { ...primary, size: 'md' as const, fontSize: 'md' as const } }
}

export function useCalendarDates() {
  const [today] = useState(() => new Date())
  const [range, setRange] = useState<Interval>()
  const datesSet = useCallback(({ start, end }: Interval) => setRange(old =>
    old && +old.start === +start && +old.end === +end ? old : { start, end }), [])
  const rangeOptions = useMemo<CalendarOptions>(() => ({ datesSet }), [datesSet])
  return { today, range, rangeOptions }
}

export const calendarAnchor = z.int().min(Date.parse('0001-01-01')).max(Date.parse('9999-12-31T23:59:59.999Z'))
const calendarPosition = z.strictObject({ initial: z.string(), view: z.string(), date: calendarAnchor }).nullable()

// Store the actual FullCalendar anchor, not the first visible cell. On a
// month grid that cell often belongs to the previous month.
export function useCalendarPosition(key: string, setup: Pick<CalendarSetup, 'initialView' | 'groups'>) {
  const { today, range, rangeOptions } = useCalendarDates()
  const [saved, remember] = useWorkspaceState('calendar.position.' + key, calendarPosition, null)
  const initial = setup.initialView
  // Follow the configured period when it changes. Only pass known layouts
  // to the selected plugin, even if a different plugin used to own this tab.
  const allowed = setup.groups(initial).flatMap(group => group.options).some(option =>
    option.value === saved?.view || setup.groups(option.value).some(group => group.options.some(item => item.value === saved?.view)))
  const initialView = saved && saved.initial === initial && allowed ? saved.view : initial
  const datesSet = useCallback<NonNullable<CalendarOptions['datesSet']>>(info => {
    rangeOptions.datesSet?.(info)
    const date = info.view.calendar.getDate().getTime()
    const view = info.view.type
    remember(previous => previous?.date === date && previous.initial === initial && previous.view === view
      ? previous : { initial, view, date })
  }, [initial, rangeOptions, remember])
  return { today: saved ? new Date(saved.date) : today, range, rangeOptions: { datesSet }, initialView }
}
