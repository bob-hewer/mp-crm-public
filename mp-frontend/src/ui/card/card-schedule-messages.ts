import { useComponentLabels } from '../component-labels'
import type en from '../../../resources/i18n/en/card-schedule.json'
import type fieldsEn from '../../../resources/i18n/en/fields.json'
import type { InterfaceLocale } from '../InterfaceSettings'

type ScheduleKey = keyof typeof fieldsEn | keyof typeof en | 'empty' | 'clear'

export function useScheduleLabels(locale: InterfaceLocale) {
  return useComponentLabels<ScheduleKey>(locale, 'primitives', 'fields', 'card-schedule')
}
