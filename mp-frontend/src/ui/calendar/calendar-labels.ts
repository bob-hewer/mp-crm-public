import { setupI18n } from '@lingui/core'
import { compileMessage } from '@lingui/message-utils/compileMessage'
import { useMemo } from 'react'
import en from '../../../resources/i18n/en/calendar.json'
import ru from '../../../resources/i18n/ru/calendar.json'
import type { InterfaceLocale } from '../InterfaceSettings'
import type { CalendarPreviewProps } from './calendar-layouts'

const messages = { en, ru: ru satisfies typeof en }

export function useCalendarLabels(locale: InterfaceLocale, extra?: Record<string, string>) {
  return useMemo<CalendarPreviewProps['text']>(() => {
    // Compile ICU parameters once per locale for both static and live calendars.
    const labels = { ...extra, ...messages[locale] }
    const catalog = Object.fromEntries(Object.entries(labels).map(([key, value]) => [key, compileMessage(value)]))
    const i18n = setupI18n({ locale, messages: { [locale]: catalog } })
    return (key, params) => i18n._(key, params)
  }, [locale, extra])
}
