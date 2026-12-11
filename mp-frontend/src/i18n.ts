import { setupI18n } from '@lingui/core'
import en from '../resources/i18n/en/app.json'
import ru from '../resources/i18n/ru/app.json'

export function createI18n(languages: readonly string[]) {
  const available = { en, ru: ru satisfies typeof en }
  const locale = languages.map(tag => tag.toLowerCase().split('-')[0])
    .find(language => Object.hasOwn(available, language)) ?? 'en'
  return setupI18n({ locale, messages: available })
}
