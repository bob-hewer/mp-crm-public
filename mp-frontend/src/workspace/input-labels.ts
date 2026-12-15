import { setupI18n } from '@lingui/core'
import en from '../../resources/i18n/en/fields.json'
import ru from '../../resources/i18n/ru/fields.json'
import primitivesEn from '../../resources/i18n/en/primitives.json'
import primitivesRu from '../../resources/i18n/ru/primitives.json'
import { feedbackLabels } from '../ui/feedback/messages'
import { useFieldPresentation } from '../ui/field-presentation'

const messages = { en: { ...primitivesEn, ...en }, ru: { ...primitivesRu, ...ru } }
function labels(locale: 'ru' | 'en') {
  const i18n = setupI18n({ locale, messages })
  return { locale, t: (key: keyof typeof messages.en) => i18n._(key), feedback: feedbackLabels(locale) }
}
const translations = { en: labels('en'), ru: labels('ru') }

export function useInputLabels(language?: 'en' | 'ru') {
  const { locale } = useFieldPresentation()
  return translations[language ?? (locale === 'en' ? 'en' : 'ru')]
}
