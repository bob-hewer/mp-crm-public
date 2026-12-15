import type { CalendarOptions } from '@fullcalendar/react'
import { setupI18n } from '@lingui/core'
import { useCallback, useMemo, useState } from 'react'
import en from '../../resources/i18n/en/planning.json'
import ru from '../../resources/i18n/ru/planning.json'
import { useShellLabels } from '../ui/shell/shell-labels'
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
