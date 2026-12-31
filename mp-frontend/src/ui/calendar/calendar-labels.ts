import type { InterfaceLocale } from '../InterfaceSettings'
import { useComponentLabels } from '../component-labels'
import type { CalendarPreviewProps } from './calendar-layouts'

export function useCalendarLabels(locale: InterfaceLocale): CalendarPreviewProps['text'] {
  return useComponentLabels(locale, 'fields', 'calendar')
}
