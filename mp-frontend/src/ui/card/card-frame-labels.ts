import { setupI18n } from '@lingui/core'
import fieldsEn from '../../../resources/i18n/en/fields.json'
import fieldsRu from '../../../resources/i18n/ru/fields.json'
import en from '../../../resources/i18n/en/card-frame.json'
import ru from '../../../resources/i18n/ru/card-frame.json'
import type { InterfaceLocale } from '../InterfaceSettings'

export const frameMessages = {
  en: { ...fieldsEn, ...en },
  ru: { ...fieldsRu satisfies typeof fieldsEn, ...ru satisfies typeof en },
}
function labels(locale: InterfaceLocale) {
  const i18n = setupI18n({ locale, messages: frameMessages })
  return (key: keyof typeof frameMessages.en) => i18n._(key)
}

export const frameLabels = { en: labels('en'), ru: labels('ru') }
export type FrameLabels = ReturnType<typeof labels>
