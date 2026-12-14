import { setupI18n } from '@lingui/core'
import { useMemo } from 'react'
import en from '../../../resources/i18n/en/card-schedule.json'
import ru from '../../../resources/i18n/ru/card-schedule.json'
import fieldsEn from '../../../resources/i18n/en/fields.json'
import fieldsRu from '../../../resources/i18n/ru/fields.json'
import primitivesEn from '../../../resources/i18n/en/primitives.json'
import primitivesRu from '../../../resources/i18n/ru/primitives.json'
import type { InterfaceLocale } from '../InterfaceSettings'

export const scheduleMessages = {
  en: { ...fieldsEn, empty: primitivesEn.empty, clear: primitivesEn.clear, ...en },
  ru: { ...fieldsRu, empty: primitivesRu.empty, clear: primitivesRu.clear, ...ru satisfies typeof en },
}

export function useScheduleLabels(locale: InterfaceLocale) {
  return useMemo(() => {
    const i18n = setupI18n({ locale, messages: scheduleMessages })
    return (key: keyof typeof scheduleMessages.en) => i18n._(key)
  }, [locale])
}
