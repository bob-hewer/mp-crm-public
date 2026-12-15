import { setupI18n } from '@lingui/core'
import en from '../../../resources/i18n/en/card-frame.json'
import ru from '../../../resources/i18n/ru/card-frame.json'
import type { InterfaceLocale } from '../InterfaceSettings'

export const frameMessages = { en, ru: ru satisfies typeof en }
function labels(locale: InterfaceLocale) {
  const i18n = setupI18n({ locale, messages: frameMessages })
  return (key: keyof typeof en) => i18n._(key)
}

export const frameLabels = { en: labels('en'), ru: labels('ru') }
export type FrameLabels = ReturnType<typeof labels>
