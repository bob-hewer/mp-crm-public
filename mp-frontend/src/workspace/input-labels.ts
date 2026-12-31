import type en from '../../resources/i18n/en/fields.json'
import type primitives from '../../resources/i18n/en/primitives.json'
import { componentI18n, useTranslationRevision } from '../i18n'
import { feedbackLabels } from '../ui/feedback/messages'
import { useFieldPresentation } from '../ui/field-presentation'

export function useInputLabels(language?: 'en' | 'ru') {
  useTranslationRevision()
  const presentation = useFieldPresentation()
  const locale = language ?? (presentation.locale === 'en' ? 'en' : 'ru')
  const i18n = componentI18n(locale, 'primitives', 'fields')
  return { locale, t: (key: keyof typeof en | keyof typeof primitives) => i18n._(key), feedback: feedbackLabels(locale) }
}
