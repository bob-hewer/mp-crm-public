import { setupI18n } from '@lingui/core'
import en from '../resources/i18n/en/app.json'
import ru from '../resources/i18n/ru/app.json'

import enWorkspace from '../resources/i18n/en/workspace.json'
import ruWorkspace from '../resources/i18n/ru/workspace.json'
import enBuilder from '../resources/i18n/en/builder.json'
import ruBuilder from '../resources/i18n/ru/builder.json'

import enExchange from '../resources/i18n/en/exchange.json'
import ruExchange from '../resources/i18n/ru/exchange.json'

export function createI18n(languages: readonly string[]) {
  const english = { ...en, ...enWorkspace, ...enBuilder, ...enExchange }
  const available = { en: english, ru: { ...ru, ...ruWorkspace, ...ruBuilder, ...ruExchange } satisfies typeof english }
  const locale = languages.map(tag => tag.toLowerCase().split('-')[0])
    .find(language => Object.hasOwn(available, language)) ?? 'en'
  return setupI18n({ locale, messages: available })
}
